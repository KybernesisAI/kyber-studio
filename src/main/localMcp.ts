import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { killGroup, killTree, mcpServerInvocation } from "./platformShell";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { app, safeStorage } from "electron";
import { writeAtomic } from "./atomicWrite";
import { isCredentialStoreAvailable, selectedStorageBackend } from "./credentialStorage";
import { credentialStoreWording, type CredentialStoreWording } from "./credentialStoreWording";
import { looksSealed, sealEnv, unsealEnv } from "./mcpSecrets";
import type { UnreadableServer } from "../shared/ipc";

/**
 * MCP servers running on the user's own machine, reachable by a remote agent.
 *
 * This is the thing a desktop chat app cannot do and a cloud agent cannot do,
 * and it falls out of having both: the agent runs in the cloud, the server runs
 * next to the data, and the relay already carries work between them. A Postgres
 * inside a company network, a private repository, an internal tool with no
 * ingress at all — none of them need a tunnel, a VPN seat, or a public endpoint,
 * because nothing ever connects INTO this machine.
 *
 * The transport is JSON-RPC over the same request/response channel local
 * execution uses. MCP's stdio framing is line-delimited JSON, which survives
 * store-and-forward intact as long as one thing holds: requests for a server go
 * to the same process, in order. That is why servers are long-lived here rather
 * than spawned per call — a server that loses its session between calls has no
 * memory of what it just told the agent.
 */

export interface LocalMcpServer {
  /** Stable id, used by the agent to address it. */
  id: string;
  name: string;
  /** The command to run, e.g. `npx`. */
  command: string;
  args: string[];
  /** Extra environment for the server process. Never logged. */
  env?: Record<string, string>;
  /** Working directory; defaults to the user's home. */
  cwd?: string;
  enabled: boolean;
}

interface Running {
  child: ChildProcessWithoutNullStreams;
  buffer: string;
  /** Recent stderr, which is where MCP servers say what is wrong. */
  log: string[];
  /** stderr after its last newline, not yet a line. */
  partial: string;
  /**
   * The line the shell prints on stderr after the user's profile (KYB-708),
   * until it arrives; `undefined` once it has, or when none is expected.
   */
  marker?: string;
  /**
   * Whether the child was spawned `detached`, leading its own process group,
   * which is what lets `stopChild` signal the group (KYB-712). Recorded at the
   * spawn because only a child spawned that way may be sent a group signal.
   */
  ownGroup: boolean;
  /** In-flight JSON-RPC calls, by id. */
  pending: Map<number, { resolve(value: unknown): void; reject(error: Error): void }>;
  nextId: number;
  startedAt: number;
  /** Resolves once the MCP handshake has completed for this process. */
  ready?: Promise<void>;
}

const running = new Map<string, Running>();

/**
 * The most of one stderr line that is kept, in characters.
 *
 * A line is held until its newline arrives, and a server that never sends one
 * (progress written with `\r`, or a stuck loop) would otherwise grow it without
 * limit. Before KYB-709 each entry was one pipe read, and a read is at most
 * 64 KiB, so this keeps the bound the log already had. The head is kept, not
 * the tail, because the start of a line is what usually says what went wrong.
 */
const STDERR_LINE_LIMIT = 64 * 1024;

/**
 * `held + more`, cut to its first STDERR_LINE_LIMIT characters.
 *
 * Once `held` is full nothing more is joined to it, so a line that never ends
 * costs no more per read than the read itself, however long it has run.
 */
function lineHead(held: string, more: string): string {
  if (held.length >= STDERR_LINE_LIMIT) return held;
  const line = held + more;
  return line.length > STDERR_LINE_LIMIT ? line.slice(0, STDERR_LINE_LIMIT) : line;
}

function configPath(): string {
  const dir = app.getPath("userData");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return join(dir, "local-mcp.json");
}

/**
 * Values the user typed that could not be sealed, kept for this session only.
 *
 * Same protocol as the session token: if the OS will not encrypt, we do not
 * write the secret in the clear, but we do not throw the user's work away
 * either. A server with NO sealed value on disk runs with what was typed until
 * Studio restarts, and the add and edit forms say so.
 *
 * A server with any sealed value on disk gets nothing here (KYB-695). It cannot
 * start while the store is unavailable, because `ensure` cannot open what is
 * stored, so a typed value would be held and never used, and the form would be
 * agreeing to a change that does nothing. The edit form does not offer one, and
 * `saveServers` refuses it if the form is bypassed.
 *
 * Only the NAMES of what is held leave the main process, through
 * {@link heldKeyNames}, so the panel can say which keys last until a restart.
 *
 * Only a save that types a new value, or removes the server, changes what is
 * held here. Every other save re-sends the list as stored, which never carries
 * these values, and must not be read as the user taking them back (KYB-691).
 */
const unpersistedEnv = new Map<string, Record<string, string>>();

/**
 * The `SafeStorageLike` this module hands to `mcpSecrets`.
 *
 * Availability is asked through `isCredentialStoreAvailable`, which memoises
 * it for the life of the process. That cache used to live here, which made it
 * the MCP layer's cache: `controlPlane.ts` asked the OS raw on both the
 * session read and the session write, so a signed-in user with an MCP server
 * could be prompted more than once for an answer the OS had already latched.
 * It now sits in `credentialStorage.ts`, which both layers may depend on, and
 * the reasoning is written down there.
 */
const credentialStore = {
  isEncryptionAvailable: (): boolean => isCredentialStoreAvailable(safeStorage),
  getSelectedStorageBackend: () => safeStorage.getSelectedStorageBackend(),
  encryptString: (plain: string) => safeStorage.encryptString(plain),
  decryptString: (buf: Buffer) => safeStorage.decryptString(buf),
};

/**
 * Per-server credential failures. `needs-re-entry` ONLY, and the type says so.
 *
 * `store-unavailable` deliberately does not live here, and the distinction is
 * not pedantry. Availability is latched for the life of the process — measured:
 * a run that starts with the keyring locked stays broken after an unlock — so
 * it is one fact about the app, not N facts about N servers. Keying it by
 * server id stored N copies of that one fact and let them drift: a server added
 * after the failure, or one the user never started, had no entry at all and so
 * reported healthy on a machine where nothing could possibly decrypt. And
 * because only `ensure()` ever wrote to this map, a user who never started a
 * server would never be told the store was shut.
 *
 * So `store-unavailable` is DERIVED, in `serverStatus`, from the one cached
 * answer. `needs-re-entry` genuinely is per server — it names the values on
 * that server that would not open — and stays.
 */
const credentialFailure = new Map<string, { reason: "needs-re-entry"; keys: string[] }>();

/**
 * Which servers have a per-server credential failure recorded.
 *
 * Exported so the invariant above is checkable rather than merely stated: a
 * `store-unavailable` machine must record NOTHING here, however many servers
 * fail to start, because that condition is app-level.
 */
export function credentialFailureIds(): string[] {
  return [...credentialFailure.keys()].sort();
}

/**
 * The config file is present but we cannot tell what it says.
 *
 * A distinct type because the caller's response is distinct. Every other
 * failure out of `listServers` is a bug or a disk fault; this one is a state a
 * user can be in and can be walked out of, and KYB-594 renders it.
 *
 * Two things this carries, and one it deliberately does not:
 *
 * `code` is here so a handler can copy it onto a value. An earlier comment
 * claimed it was here so the error "survives structured clone across IPC, where
 * `instanceof` does not". That was FALSE and is worth recording, because it
 * made an unreachable recovery path look wired: Electron answers a rejected
 * `ipcMain.handle` with the error's `toString()` — a string — and the renderer
 * throws a fresh plain `Error` built from it. `instanceof` is gone AND so is
 * `code`, and so is `path`; `name` is `"Error"`. Nothing of this class reaches
 * web content by being thrown. It reaches it by being turned into a
 * `McpServersResult` in `ipc.ts`, which is why that function exists.
 *
 * `path` is a PROPERTY and not part of the message, which is the other half of
 * the same point. `listServers` is on the relay path — a `servers/list` request
 * against a damaged config throws through `executeLocalAction`, and
 * `localExec.ts` posts `e.message` to the control plane. Interpolating the
 * config path into the message therefore sent the user's `userData` directory,
 * and with it their home directory and their username, to a remote agent that
 * asked only which servers exist. The main process may read `path`; the wire
 * gets the message, and the message names no file.
 *
 * `server` is a PROPERTY for the panel, set when one server's environment
 * (KYB-700) or one of its fields (KYB-704) is why the file was refused. It
 * names the server and the field, so the person can find the entry to fix,
 * and never a key or a stored value. The message may name
 * the server's position and id, which `servers/list` already gives an agent,
 * and nothing more.
 */
export class ConfigUnreadableError extends Error {
  readonly code = "MCP_CONFIG_UNREADABLE";
  readonly path: string;
  readonly server?: UnreadableServer;

  constructor(path: string, detail: string, options?: { cause?: unknown; server?: UnreadableServer }) {
    const { server, ...errorOptions } = options ?? {};
    super(`the MCP server list could not be read: ${detail}`, errorOptions);
    this.name = "ConfigUnreadableError";
    this.path = path;
    if (server) this.server = server;
  }
}

/**
 * The text each number had in the file, by the object holding it and its key
 * (KYB-700).
 *
 * `JSON.parse` turns a number into a double, and a double keeps no text:
 * `12345678901234567890` comes back as `12345678901234567000`, `1.0` as `1`,
 * `-0` as `0` and `1e21` as `1e+21`. For an env value that is the person's
 * value changed without a word, and the next save would seal the changed one.
 * The reviver's third argument carries the source text, measured on Electron
 * 34.5.8 and Node 24, so the text is kept here as the file is parsed.
 *
 * Numbers only. For a string the source text includes its quotes (`"str"`
 * arrives as `"\"str\""`), so using it would put quotes round every string
 * value, the bug KYB-699 removed. Objects are the keys, so nothing about the
 * parsed tree changes and nothing outlives the read.
 */
function parseKeepingNumberText(raw: string): { parsed: unknown; numberText: WeakMap<object, Map<string, string>> } {
  const numberText = new WeakMap<object, Map<string, string>>();
  const parsed: unknown = JSON.parse(
    raw,
    function (this: object, key: string, value: unknown, context?: { source?: unknown }) {
      if (typeof value === "number" && typeof context?.source === "string") {
        let texts = numberText.get(this);
        if (!texts) numberText.set(this, (texts = new Map()));
        texts.set(key, context.source);
      }
      return value;
    },
  );
  return { parsed, numberText };
}

/**
 * One stored env value as text, or `undefined` when it has no honest text
 * (KYB-700).
 *
 * A person editing `local-mcp.json` by hand can write `"PORT": 8080` or
 * `"DEBUG": true`. Read as they are, they reached the renderer as a number or a
 * boolean, which the pair codec refuses, so the panel lost every server for
 * one value and could not be used to fix the file. The process receives text
 * anyway, so they are read as the text that was written: `"8080"` and
 * `"true"`. The value is editable, and the next save with the store available
 * seals it.
 *
 * A number is read as its text in the file (`numberText`), never as
 * `String()` of the double, which can differ (see `parseKeepingNumberText`).
 * With no text for it, which only a runtime without the reviver's source text
 * would give, it throws: a quiet fall back to `String()` is a lossy path
 * taken without a word.
 *
 * An object, an array and `null` get nothing: `String()` would make
 * `[object Object]` or a joined list, which loses the value without a word.
 * The caller refuses the file for them.
 */
function envValueText(value: unknown, numberText: string | undefined): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number") {
    if (numberText === undefined) {
      throw new Error(
        "the MCP server list could not be read: this runtime gives no source text for a number in it, so its value cannot be read exactly",
      );
    }
    return numberText;
  }
  if (typeof value === "boolean") return String(value);
  return undefined;
}

/**
 * One server's stored `env` with every value as text, or which way it cannot
 * be (KYB-700).
 *
 * Absent and `null` are both no env, and are returned as they are: `null` has
 * held no value since before KYB-700, and `serversToWire` sends it as absent.
 * Anything else that is not a plain object is refused, a string included:
 * `"env": "hello"` would otherwise read as five one-character keys.
 *
 * Built with no prototype and returned as an ordinary copy, as the pair codec
 * does, so a hand-edited `__proto__` key stays an own entry.
 */
function settledEnv(
  env: unknown,
  numberText: WeakMap<object, Map<string, string>>,
): { env: unknown } | { refused: "env" | "env-value" } {
  if (env === undefined || env === null) return { env };
  if (typeof env !== "object" || Array.isArray(env)) return { refused: "env" };
  const texts = numberText.get(env);
  const settled: Record<string, string> = Object.create(null);
  for (const [key, value] of Object.entries(env)) {
    const text = envValueText(value, texts?.get(key));
    if (text === undefined) return { refused: "env-value" };
    settled[key] = text;
  }
  return { env: { ...settled } };
}

/**
 * The stored environment for a server could not be opened.
 *
 * A distinct class for the same reason `ConfigUnreadableError` is one, and with
 * the same discipline about what goes in the message.
 *
 * **`keys` is a PROPERTY and is never interpolated into `message`.** `ensure`
 * is on the relay path: `callServer` runs from `executeLocalAction`, and the
 * catch in `localExec.ts` posts `e.message` to `/api/local-exec/responses`. A
 * message that named the values that would not open therefore told a remote
 * agent the SCHEMA of the user's secrets — `DATABASE_URL`,
 * `ACME_INTERNAL_TOKEN` — and with it which vendors and internal systems this
 * machine talks to, in answer to a request to call a tool. That is the same
 * species as the two path leaks closed in 4163f64, on the same wire, in the
 * same file, and we introduced it in this branch: before it, nothing of this
 * kind reached the relay at all.
 *
 * The names are not thrown away, only kept off the wire: they are the `keys`
 * property on this error, and `ensure` writes them to the main process log.
 *
 * **What they are NOT, at this head — a KNOWN GAP, stated as one rather than as
 * coverage.** Nothing shows them to the user. `serverStatus` would return them
 * under `credentials.keys`, but nothing asks it across the boundary: `grep -rn
 * "serverStatus" src/` finds only this file, whose in-`src` callers are
 * `testServer` and `authenticate` and neither reads `.credentials`; `ipc.ts`
 * registers no handler for it; and `grep -rn "credentials" src/renderer
 * src/preload src/shared src/main/ipc.ts` finds no code that reads it — one
 * hit, a prose comment at `src/preload/index.ts:7`. What a person
 * actually sees is the panel row that `testServer` fills, and `said` is empty
 * there because `ensure` throws before any child spawns — so the row falls back
 * to this error's message and reads "…stored credentials could not be
 * decrypted. Remove the server and add it again", with no indication of WHICH
 * value. In a packaged build the log line above goes somewhere nobody opens.
 *
 * So redaction costs the user the name of the value they have to retype, and
 * that cost is real and currently unpaid. Surfacing it in the panel is KYB-594
 * and is deliberately not done in this change. An earlier version of this
 * comment asserted that the renderer already had the names, which was false and
 * made the redaction look free; it was not.
 *
 * **The store-unavailable message is deliberately NOT redacted.** It says the
 * OS credential store is shut and names the remedy, and it names no key, no
 * path and no value: it is a fact about the machine's state, not about the
 * user's data. Stripping it would cost the one diagnosable thing a remote agent
 * could report back — "your keyring is locked" — and buy nothing, because the
 * message discloses nothing the request itself did not already imply.
 */
export class ServerCredentialsError extends Error {
  readonly code = "MCP_CREDENTIALS_UNAVAILABLE";
  readonly reason: "store-unavailable" | "needs-re-entry";
  /** Names of the values that would not open. Empty for `store-unavailable`. */
  readonly keys: string[];

  constructor(
    reason: "store-unavailable" | "needs-re-entry",
    serverName: string,
    keys: string[] = [],
    // Explicit so a test can pin it. Three tests in this repo asserted
    // platform-dependent behaviour without declaring a platform, inherited the
    // host's, and failed the first time the suite ran on a Mac. A seam is
    // cheaper than that lesson twice.
    platform: string = process.platform,
    // Which Linux backend, because `basic_text` has no keyring to unlock
    // (KYB-696). Read only for `store-unavailable`, and free to read.
    backend: string | null = reason === "store-unavailable"
      ? selectedStorageBackend(safeStorage, { platform })
      : null,
  ) {
    // Two messages because the remedies are two: one is the environment, the
    // other is the value. Neither says "retry", because neither is retryable. The
    // store-unavailable one says nothing of its own about the store: its
    // description and remedy are the shared wording's (KYB-696).
    super(
      reason === "store-unavailable"
        ? storeUnavailableMessage(serverName, credentialStoreWording(platform, backend))
        : `${serverName}'s stored credentials could not be decrypted. Remove the server and add it again.`,
    );
    this.name = "ServerCredentialsError";
    this.reason = reason;
    this.keys = keys;
  }
}

/**
 * A server did not start, or exited before it answered (KYB-703, KYB-702).
 *
 * **`detail` is a PROPERTY and is never interpolated into `message`**, for the
 * reason `ServerCredentialsError.keys` is one. `ensure` is on the relay path:
 * `callServer` runs from `executeLocalAction`, and `relayErrorPayload` in
 * `localExec.ts` posts `e.message` to `/api/local-exec/responses`, which a
 * remote agent reads. The message is therefore a sentence that names the server
 * and what went wrong, and nothing the server or the machine said.
 *
 * `detail` holds what the person needs in the panel to fix it:
 * - when the server exited, its own last lines of stderr. Those routinely carry
 *   connection strings, and through the login shell they also carry whatever
 *   the user's profile prints (home folder, username, hostname);
 * - when it could not start, Node's own message, which names the shell by its
 *   full path (`spawn /bin/bash ENOENT`).
 *
 * It is empty when the message already says everything, as the working-folder
 * sentences do. `startErrorText` is how the panel reads it, and the panel is the
 * only reader: `testServer` and `authenticate`, neither on the relay path.
 *
 * Own and enumerable on purpose, as `keys` is: a change that serialised the
 * whole error onto the wire would then carry it, and a test would see it.
 */
export class ServerStartError extends Error {
  /** For the panel only. Never put on the wire. May be empty. */
  readonly detail: string;

  constructor(message: string, detail = "") {
    super(message);
    this.name = "ServerStartError";
    this.detail = detail;
  }
}

/**
 * What the panel shows for a failed call: a start error's `detail` when it has
 * one, and the message otherwise. Not for the relay, which reads `.message`.
 */
export function startErrorText(error: unknown, fallback: string): string {
  if (error instanceof ServerStartError && error.detail) return error.detail;
  return error instanceof Error ? error.message : fallback;
}

/**
 * Why a server could not start, as a `ServerStartError` that is safe to relay.
 *
 * The working folder is looked at only here, after a failure, so a healthy
 * start costs nothing extra (KYB-702). It is consulted only for the two codes
 * a missing folder or a file in its place produces, and only when a folder is
 * set: `ENOENT` with a good folder means the shell itself is missing, and must
 * not be called a folder problem. A folder that exists but cannot be entered
 * (`EACCES`) is not one of them: it gets the general sentence, and the panel
 * shows Node's message, which names the shell, as it did before. Asynchronous
 * because the folder may be on a drive that has gone away, and a synchronous
 * look at one can hold the main process.
 *
 * No sentence here names the folder, the shell or the command. A `cwd` usually
 * sits under the home folder, and the message travels to a remote agent; the
 * person can see the folder by opening **Edit** on the server.
 */
async function startFailure(server: LocalMcpServer, error: unknown): Promise<ServerStartError> {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if ((code === "ENOENT" || code === "ENOTDIR") && server.cwd) {
    const folder = await folderState(server.cwd);
    if (folder === "missing") {
      return new ServerStartError(`${server.name} could not start: its working folder does not exist.`);
    }
    if (folder === "not-a-folder") {
      return new ServerStartError(`${server.name} could not start: its working folder is not a folder.`);
    }
  }
  return new ServerStartError(
    `${server.name} could not start.`,
    error instanceof Error ? error.message : String(error),
  );
}

async function folderState(path: string): Promise<"folder" | "missing" | "not-a-folder" | "unknown"> {
  try {
    return (await stat(path)).isDirectory() ? "folder" : "not-a-folder";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // ENOTDIR here is a path through a file, `/a/file/b`: nothing is there.
    // Anything else says nothing about the folder, so claim nothing.
    return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unknown";
  }
}

/**
 * A `spawn` that threw rather than emitting `error`, carried from `ensure` to
 * `callServer`, which replaces it with a `startFailure` before anyone sees it.
 * The message is a fixed sentence all the same, in case it ever escapes: the
 * original names a path as often as not.
 */
class SpawnThrew extends Error {
  readonly original: unknown;

  constructor(original: unknown) {
    super("The server could not be started.");
    this.name = "SpawnThrew";
    this.original = original;
  }
}

function storeUnavailableMessage(serverName: string, wording: CredentialStoreWording): string {
  return `${serverName}'s credentials could not be read. ${wording.description} ${wording.remedy}`;
}

/**
 * The shared wording for this machine, for the main process's own messages
 * about an unavailable store. Only ever called once the store has been found
 * unavailable, so it asks nothing the availability answer did not.
 */
function currentStoreWording(): CredentialStoreWording {
  return credentialStoreWording(process.platform, selectedStorageBackend(safeStorage));
}

/**
 * The servers, each under an id of its own (KYB-692).
 *
 * Before KYB-591, adding "Foo" twice stored two entries with the id `foo`, and
 * every lookup by id then found whichever entry it happened to reach first or
 * last. So the second and later entries sharing an id are read under the next
 * free suffix, `foo-2`, `foo-3`, in stored order, and the first keeps its id.
 * See {@link renumberDuplicates} for what "free" means.
 *
 * Nothing is written here. The next save writes the ids as read, after which
 * the file holds no duplicate and nothing is renumbered.
 */
export function listServers(): LocalMcpServer[] {
  return readServerList().servers;
}

/** A read of the stored list: the servers as {@link listServers} answers, and which ids it made up. */
export interface ServerListRead {
  servers: LocalMcpServer[];
  /**
   * The ids this read gave to entries stored under another one. Held in memory
   * for the one read and never written: the save handler counts them as new,
   * so a grant already stored under one is cleared by the save that first
   * writes it, as for any id that arrives new (KYB-591).
   *
   * That clearing happens at that first save and not before. `serverPermission`
   * reads `mcp:<id>` directly, so until then a grant already stored under a
   * renumbered id applies to the renumbered server. A known gap,
   * recorded in KYB-692 (KYB-692-security-review.md) and pinned by the AC9
   * test in `test/mcp-duplicate-ids.test.mjs`.
   */
  renumbered: ReadonlySet<string>;
}

/** {@link listServers}, with the ids it renumbered. Throws as it does. */
export function readServerList(): ServerListRead {
  return renumberDuplicates(readStoredServers());
}

/**
 * Give the second and later entries sharing an id the next free suffix, in
 * stored order. A suffix is free when no stored entry uses it, including one
 * stored later in the list, so `foo, foo, foo-2` reads as `foo, foo-3, foo-2`,
 * and no earlier entry in this read was given it.
 *
 * Judged from the stored list alone, never from the grant store: an id that
 * depended on the grants would move whenever one was given.
 */
function renumberDuplicates(stored: readonly LocalMcpServer[]): ServerListRead {
  const taken = new Set(stored.map((s) => s.id));
  const kept = new Set<string>();
  const renumbered = new Set<string>();
  const servers = stored.map((server) => {
    if (!kept.has(server.id)) {
      kept.add(server.id);
      return server;
    }
    let n = 2;
    while (taken.has(`${server.id}-${n}`)) n += 1;
    const id = `${server.id}-${n}`;
    taken.add(id);
    renumbered.add(id);
    return { ...server, id };
  });
  return { servers, renumbered };
}

/** The stored list, checked, with every id as stored. */
function readStoredServers(): LocalMcpServer[] {
  const path = configPath();
  // Absent is a first run, and `[]` is the honest answer to it.
  if (!existsSync(path)) return [];
  // Present-but-unreadable is NOT a first run, and answering `[]` is what let a
  // damaged file become an empty one: the renderer holds that `[]` and the next
  // toggle writes it back over the user's servers. Let it throw. KYB-590.
  //
  // Note this deliberately does NOT decrypt. `listServers` runs on every agent
  // request, and asking the OS about the keyring is what raises the unlock
  // prompt — see `ensure`, which opens the values at the one point that needs
  // them.
  //
  // "Unreadable" includes PARSES-BUT-MEANINGLESS. `return parsed.servers ?? []`
  // answered `{}`, `{"servers": null}` and a top-level `[]` with an empty list,
  // which is the same dishonest empty one level up: the renderer holds that
  // `[]` and the next save makes it true. A file that does not carry a
  // well-formed `servers` array tells us nothing about the user's servers, and
  // the honest answer to "I cannot tell" is not "there are none".
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    throw new ConfigUnreadableError(path, "the file could not be read", { cause: error });
  }

  let parsed: unknown;
  let numberText: WeakMap<object, Map<string, string>>;
  try {
    ({ parsed, numberText } = parseKeepingNumberText(raw));
  } catch (error) {
    // A fixed detail, not the SyntaxError's message, for the same reason the
    // path is not in the message: this travels to a remote agent. V8 quotes the
    // offending source back at you — `Unexpected token ']', ..."project"},]}"
    // is not valid JSON` — and the source here is the user's config, which
    // carries `cwd` and so carries their home directory. The real error is kept
    // as `cause` for whoever is reading the main-process console.
    throw new ConfigUnreadableError(path, "it is not valid JSON", { cause: error });
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ConfigUnreadableError(path, "the top level is not a JSON object");
  }
  const servers = (parsed as { servers?: unknown }).servers;
  if (!Array.isArray(servers)) {
    throw new ConfigUnreadableError(path, "there is no `servers` array");
  }
  // A server with no id cannot be addressed, saved over, or deleted — it is not
  // a server, and treating the file as intact would lose whatever it was.
  const bad = servers.findIndex(
    (s) => typeof s !== "object" || s === null || typeof (s as { id?: unknown }).id !== "string",
  );
  if (bad !== -1) {
    throw new ConfigUnreadableError(path, `servers[${bad}] has no string \`id\``);
  }

  // Each env settled to text, and a server whose env cannot be is a reason to
  // refuse the WHOLE file (KYB-700). Never to answer without that server: the
  // renderer holds the answer and the next save writes it back, which would
  // delete the hand-edited server, the KYB-590 trap again one level down.
  // Refused, every save but "Move it aside" is refused too, so nothing is lost
  // while the person fixes the file. The panel names the server for that; the
  // message names its position and id, never a key or a value.
  //
  // The other fields are refused the same way, for the same reason (KYB-704).
  // `LocalMcpServer` is a claim about data a person may have edited by hand,
  // and TypeScript checks nothing at runtime: a `name` of 42 or an `args` of 42
  // crashed the panel before it could offer "Move it aside", and a `command`
  // of 42 or an `args` of [1, 2] reached the shell as text nobody wrote.
  // Never repaired in memory: the panel saves the whole list it holds, so a
  // repair would be written over the hand-edit by the next unrelated save.
  //
  // Servers are checked in order. Within each one env is checked first, so a
  // server KYB-700 refused is refused with the same message as before, and
  // then the fields, in a fixed order. The first problem found is the one
  // named, so a file KYB-700 refused for a later server may now be refused
  // for an earlier server's field instead. A server passes through as the
  // object parsed.
  const read: LocalMcpServer[] = [];
  for (let index = 0; index < servers.length; index += 1) {
    const server = servers[index] as LocalMcpServer & { env?: unknown; name?: unknown };
    const settled = settledEnv(server.env, numberText);
    if ("refused" in settled) {
      const what =
        settled.refused === "env"
          ? "an env that is not a map of names to values"
          : "an env value that is not text, a number or true/false";
      const name = typeof server.name === "string" && server.name !== "" ? server.name : server.id;
      throw new ConfigUnreadableError(path, `servers[${index}] (id ${JSON.stringify(server.id)}) has ${what}`, {
        server: { index, id: server.id, name, problem: settled.refused },
      });
    }
    const mistyped = mistypedField(server);
    if (mistyped) {
      const name = typeof server.name === "string" && server.name !== "" ? server.name : server.id;
      throw new ConfigUnreadableError(
        path,
        `servers[${index}] (id ${JSON.stringify(server.id)}) has ${mistyped.what}`,
        { server: { index, id: server.id, name, problem: mistyped.problem } },
      );
    }
    read.push(settled.env === server.env ? server : ({ ...server, env: settled.env } as LocalMcpServer));
  }
  return read;
}

/**
 * The first field of a stored server whose type is wrong, in a fixed order,
 * or `undefined` when every field is as Studio writes it (KYB-704).
 *
 * `what` completes "servers[i] (id "...") has ...". It names the field and
 * what is wrong with its type, and never the value: the message is relayed to
 * a remote agent, and `args` routinely carries a token.
 *
 * `name`, `command` and `args` are required, as every version of the form has
 * written them. `cwd` and `enabled` may be absent, as they are when the form
 * has no folder and in files written by hand; absent `enabled` is off, as it
 * always has been. A `null` in either counts as absent, because every reader
 * already treats it so: `cwd` is `server.cwd ?? home` at start and `enabled`
 * is read for truth, so `null` is the home folder and off. Refusing it would
 * take away the whole list over a value the code handles, and `env: null` is
 * allowed too (KYB-700). An empty `cwd` is still refused: Node's `spawn`
 * runs it in Studio's own folder, not the home folder.
 */
function mistypedField(server: {
  name?: unknown;
  command?: unknown;
  args?: unknown;
  cwd?: unknown;
  enabled?: unknown;
}): { problem: "name" | "command" | "args" | "cwd" | "enabled"; what: string } | undefined {
  if (server.name === undefined) return { problem: "name", what: "no name" };
  if (typeof server.name !== "string") return { problem: "name", what: "a name that is not text" };

  if (server.command === undefined) return { problem: "command", what: "no command" };
  if (typeof server.command !== "string") return { problem: "command", what: "a command that is not text" };
  if (server.command.trim() === "") return { problem: "command", what: "a command that is blank" };

  if (server.args === undefined) return { problem: "args", what: "no args" };
  if (!Array.isArray(server.args)) return { problem: "args", what: "args that are not a list" };
  if (!server.args.every((arg) => typeof arg === "string")) {
    return { problem: "args", what: "args that are not all text" };
  }

  if (server.cwd !== undefined && server.cwd !== null) {
    if (typeof server.cwd !== "string") return { problem: "cwd", what: "a cwd that is not text" };
    if (server.cwd === "") return { problem: "cwd", what: "a cwd that is empty" };
  }

  if (server.enabled !== undefined && server.enabled !== null && typeof server.enabled !== "boolean") {
    return { problem: "enabled", what: "an enabled setting that is not true or false" };
  }
  return undefined;
}

/**
 * Move a damaged config aside so a write can proceed without destroying it.
 *
 * Renamed, never deleted: the bytes are the only copy of whatever the user had,
 * and a hand-edit that lost a brace is recoverable by a person reading the
 * file. Returns where it went, so a caller can say.
 *
 * The timestamp has its colons flattened — `:` is legal in a filename on the
 * two platforms this app is developed on and illegal on the third.
 */
function quarantineConfig(path: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  let aside = `${path}.corrupt-${stamp}`;
  // Two damaged writes inside one millisecond is unlikely and not impossible,
  // and the one thing this function must never do is overwrite the first copy.
  for (let n = 2; existsSync(aside); n += 1) aside = `${path}.corrupt-${stamp}-${n}`;
  renameSync(path, aside);
  console.warn(`[mcp] ${path} was unreadable; moved to ${aside} and started a new one.`);
  return aside;
}

/** How a save should behave when the config already on disk cannot be read. */
export interface SaveServersOptions {
  /**
   * `refuse` (the default) throws {@link ConfigUnreadableError} and writes
   * nothing. `quarantine` renames the damaged file aside and writes the new
   * config — the explicit, user-initiated way out, which KYB-594 wires to a
   * button. It is opt-in precisely because the default must keep refusing:
   * silently writing over a file we could not read is how a damaged config
   * became an empty one in the first place.
   */
  onUnreadableConfig?: "refuse" | "quarantine";
}

export function saveServers(
  servers: LocalMcpServer[],
  options: SaveServersOptions = {},
): void {
  // Atomic, and 0600, and both halves matter here — see ./atomicWrite. A torn
  // write of this file loses the user's configured servers including `env`,
  // and `listServers` USED to answer a torn file with `[]`, which the next save
  // then made permanent. KYB-582. It now refuses to answer at all, which is the
  // belt to atomicWrite's braces rather than a replacement for it.
  // Read what is stored BEFORE writing. A value we cannot seal is left exactly
  // as it was rather than replaced by a plaintext copy of itself — and if this
  // read throws, the file is damaged and we must not write over it.
  //
  // This read is also why a damaged config used to block EVERY write — add,
  // remove, toggle — leaving the user unable to delete the broken server from
  // inside the app. Refusing is still right by default, but there is now a way
  // out that does not destroy the bytes.
  let previousServers: LocalMcpServer[];
  try {
    previousServers = listServers();
  } catch (error) {
    if (!(error instanceof ConfigUnreadableError) || options.onUnreadableConfig !== "quarantine") {
      throw error;
    }
    quarantineConfig(error.path);
    previousServers = [];
  }
  const stored = new Map(previousServers.map((s) => [s.id, s] as const));

  const next = servers.map((server) => {
    const previous = stored.get(server.id)?.env;

    // The store is shut: stored secrets are untouchable, in BOTH directions.
    // Not merely "we cannot write a new one" — we must not destroy one either,
    // and clearing the env box is a destruction. Review found the asymmetry:
    // an empty env used to be written through before this check ran, so on a
    // machine that provably cannot re-seal, a stored value could be deleted
    // and never recreated. Whatever is on disk stays on disk until the user is
    // somewhere the OS will encrypt.
    if (!credentialStore.isEncryptionAvailable()) {
      const typed = Object.fromEntries(
        // `looksSealed`, not `isSealed`: the prefix alone is a claim about the
        // shape of the string, and a user may legitimately type a key that
        // starts with `kyb:v1:`. Filtering on the prefix classified that as
        // ciphertext, dropped it from the write, and — the filtered set being
        // empty — skipped the warning too, so the value vanished in silence.
        // Every other decision in mcpSecrets.ts uses the round-trip test; so
        // does this one now.
        //
        // And only values that differ from what is stored (KYB-691). The
        // renderer saves the whole list, sending each server's env as stored,
        // so a value stored in plain text comes back on every save. Counting
        // it as typed replaced the held map with the disk's values, and the
        // key typed this session was lost on a rename or a Turn off.
        Object.entries(server.env ?? {}).filter(
          ([key, value]) => !looksSealed(value) && previous?.[key] !== value,
        ),
      );
      // A save that carries nothing new KEEPS what this session holds: it is
      // the renderer re-sending the stored list, which can never include held
      // values, not the user taking them back (KYB-691). A newly typed value
      // replaces its own key and leaves the others. Held values go when
      // Studio restarts, or when the server is removed (the loop over `live`
      // below), which is the promise on `unpersistedEnv`.
      //
      // Held values carry over only for a server that is on disk under this
      // id. One that is not is new to this save, so anything held under its
      // id belonged to another server: one in a config that was quarantined
      // as unreadable, say, where `stored` is empty. It must not inherit that.
      // The same rule drops a key typed for A if A itself arrives in such a
      // save, which cannot be told apart. Losing a value that only ever lived
      // in memory is the safer of the two.
      //
      // A value retyped to exactly what is stored in plain text cannot be
      // told apart from the stored list being re-sent, so it does not replace
      // a value held for that key. The held value lasts until Studio restarts.
      //
      // A server with any sealed value on disk holds nothing (KYB-695). It
      // cannot start until the store is available, so a typed value would sit
      // here unused, and the panel would name it as a key in use. Judged with
      // `looksSealed` over what is STORED, never over what was sent: the
      // renderer decides the same way, from the same stored values.
      const sealedOnDisk = Object.values(previous ?? {}).some((value) => looksSealed(value));
      const carried = stored.has(server.id) ? (unpersistedEnv.get(server.id) ?? {}) : {};
      const held = sealedOnDisk ? {} : { ...carried, ...typed };
      if (Object.keys(held).length > 0) unpersistedEnv.set(server.id, held);
      else unpersistedEnv.delete(server.id);
      if (Object.keys(typed).length > 0) {
        // The description and remedy are the shared wording's, and only the
        // consequence is this line's own (KYB-696). It used to open with
        // "OS encryption unavailable:", a fourth description of the state.
        const { description, remedy } = currentStoreWording();
        console.warn(
          sealedOnDisk
            ? `[mcp] ${server.id} has sealed values, so its environment was not changed. ${description} ${remedy}`
            : `[mcp] ${server.id}'s environment is kept in memory only. ${description} ${remedy}`,
        );
      }
      return previous ? { ...server, env: previous } : { ...server, env: {} };
    }

    if (!server.env || Object.keys(server.env).length === 0) {
      unpersistedEnv.delete(server.id);
      return server;
    }

    const sealed = sealEnv(credentialStore, server.env);
    if (sealed.ok) {
      unpersistedEnv.delete(server.id);
      return { ...server, env: sealed.env };
    }

    // store-unavailable. controlPlane.ts makes the same call for the session
    // token: if the OS refuses encryption we do not silently fall back to
    // plaintext. Keep the values usable for this session, persist nothing new,
    // and leave anything already stored untouched.
    // Unreachable: availability was checked above. Kept as a total function
    // rather than a cast, so a future change to sealEnv cannot silently fall
    // through into writing plaintext.
    unpersistedEnv.set(server.id, server.env);
    return { ...server, env: previous ?? {} };
  });

  // A deleted server's key must not outlive the delete. Plugins.tsx removes by
  // saving the list without it, so neither delete above ever runs for it.
  const live = new Set(servers.map((s) => s.id));
  for (const id of unpersistedEnv.keys()) if (!live.has(id)) unpersistedEnv.delete(id);

  writeAtomic(configPath(), JSON.stringify({ servers: next }, null, 2), { mode: 0o600 });

  // A running server does not read its config again: `ensure` hands back the
  // live process. So a save that changed a server, removed it or turned it off
  // stops it here, and the next use starts it with what was just saved
  // (KYB-591). Without this an edited key went on being used until Studio quit,
  // and a removed server went on running with nothing able to call it.
  //
  // Compared as SENT, not as written: on a machine whose store is shut, a
  // retyped value is kept in memory rather than on disk, so the written entry
  // does not change, and the server must still restart to pick it up. Nothing
  // starts here. Servers start when they are used, as they always have.
  const incoming = new Map(servers.map((s) => [s.id, s] as const));
  for (const id of [...running.keys()]) {
    const now = incoming.get(id);
    if (!now || !now.enabled || !sameEntry(now, stored.get(id))) stopServer(id);
  }
}

/**
 * The NAMES of the env keys held in memory, by server id (KYB-695).
 *
 * Names only, never values: this goes to the renderer, so the panel can show on
 * each row which keys last until Studio restarts. A server with nothing held
 * has no entry. It reads memory and nothing else, so listing the servers never
 * asks the OS credential store anything, and so never raises an unlock prompt.
 */
export function heldKeyNames(): Record<string, string[]> {
  // Built with no prototype, so a hand-edited server id of `__proto__` is an
  // entry like any other. On a plain `{}` that assignment took the array as
  // the object's prototype and the entry was gone (KYB-700). Returned as an
  // ordinary copy, which keeps the entry as an own property.
  const names: Record<string, string[]> = Object.create(null);
  for (const [id, env] of unpersistedEnv) {
    const keys = Object.keys(env).sort();
    if (keys.length > 0) names[id] = keys;
  }
  return { ...names };
}

/** Two entries say the same thing, whatever order their keys were written in. */
function sameEntry(a: LocalMcpServer, b: LocalMcpServer | undefined): boolean {
  if (!b) return false;
  const canonical = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(canonical)
      : value && typeof value === "object"
        ? Object.fromEntries(
            Object.entries(value as Record<string, unknown>)
              .filter(([, v]) => v !== undefined)
              .sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))
              .map(([k, v]) => [k, canonical(v)]),
          )
        : value;
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

/**
 * Stop one running server's process. A server spawned leading its own group
 * (POSIX) is stopped by signalling the group, so the server goes even when the
 * pid held is the login shell rather than the server (KYB-712); otherwise
 * (Windows) `killTree` walks the tree from `cmd.exe`. SIGTERM on POSIX;
 * Windows has no graceful signal, so there `taskkill /F` ends it forcefully.
 */
function stopChild(state: Running): void {
  if (state.ownGroup) killGroup(state.child);
  else killTree(state.child);
}

/**
 * Stop one running server. Taken out of `running` first: on Windows the handle
 * is `cmd.exe`, `killTree` signals nothing through it, and `child.killed` stays
 * false, so `ensure` would otherwise go on handing back the stopped process.
 * A group signal (POSIX) leaves `child.killed` false too, for the same reason.
 */
function stopServer(id: string): void {
  const state = running.get(id);
  if (!state) return;
  running.delete(id);
  stopChild(state);
}

/**
 * Open ONE stored environment value, for the edit form's eye (KYB-591).
 *
 * Only the key asked for is unsealed: the others are never handed to the
 * store, so pressing one eye cannot put every secret into the renderer, and a
 * key that will not open does not stop a different one from opening. A value
 * stored unsealed (written before KYB-590, or by hand) is returned as it is,
 * without asking the store anything, as `ensure` does.
 */
export function revealEnvValue(
  id: string,
  key: string,
):
  | { ok: true; value: string }
  | { ok: false; reason: "store-unavailable" | "needs-re-entry" | "not-found" } {
  const server = listServers().find((s) => s.id === id);
  const env = server?.env ?? {};
  if (!Object.prototype.hasOwnProperty.call(env, key)) return { ok: false, reason: "not-found" };
  const opened = unsealEnv(credentialStore, { [key]: env[key]! });
  if (!opened.ok) return { ok: false, reason: opened.reason };
  return { ok: true, value: opened.env[key]! };
}

/**
 * Start a server, or return the one already running.
 *
 * Deliberately lazy: a server that nothing has asked for should not be holding
 * a database connection open on someone's laptop all day.
 *
 * **Synchronous on purpose, and it must stay so.** Node reports a spawn that
 * fails with `ENOENT` (a missing shell, or a missing working folder) by
 * emitting `error` on the next tick. `callServer` registers the handshake's
 * pending call straight after this returns, in the same tick, so the `error`
 * handler finds it and rejects it. An `async ensure` awaited by `callServer`
 * moves that registration into a microtask; entered from a macrotask, as
 * `ipcMain.handle` enters `testServer` and `authenticate`, the next-tick queue
 * drains first, the handler finds nothing pending, and the call waits out its
 * 180-second handshake timeout instead of failing at once. Measured on this
 * branch before it was fixed; test/local-mcp-start-errors.test.mjs pins it.
 *
 * A `spawn` that throws instead is rethrown as a `SpawnThrew`, for
 * `callServer` to explain: explaining it needs a look at the folder, which is
 * asynchronous, and nothing may be awaited here.
 */
function ensure(server: LocalMcpServer): Running {
  const live = running.get(server.id);
  if (live && !live.child.killed) return live;

  // Through a login shell, for the same reason local commands are: an Electron
  // app inherits a minimal PATH, and `npx` installed by nvm or Homebrew is not
  // on it. Spawning directly fails with ENOENT for a command that works
  // perfectly in the user's terminal.
  // Open the stored credentials HERE, at the one point in the codebase that
  // needs the plaintext — not at list time, which is hot and would prompt.
  const opened = unsealEnv(credentialStore, server.env ?? {});
  const pending = unpersistedEnv.get(server.id);
  let env: Record<string, string>;
  if (opened.ok) {
    credentialFailure.delete(server.id);
    // Session-typed values layer OVER the opened ones. Both halves are
    // plaintext here: `pending` is filtered to unsealed values at save time.
    env = { ...opened.env, ...(pending ?? {}) };
  } else {
    // Review found the hole this closes. The previous code fell back to
    // `pending` whenever it existed — but `pending` came from the renderer,
    // and the renderer holds SEALED strings for every value the user did not
    // personally retype. That handed the child process `kyb:v1:...` as its
    // DATABASE_URL, and cleared the failure marker on the way past, so the
    // server reported healthy while its connection string was base64.
    //
    // If the stored values will not open we cannot build a correct
    // environment, whatever the user typed this session. Refuse and say so.
    //
    // Only `needs-re-entry` is recorded per server. `store-unavailable` is a
    // fact about the process, derived in `serverStatus` from the one cached
    // availability answer — see the comment on `credentialFailure`.
    // Refuse loudly rather than starting a server that cannot authenticate and
    // failing later in a way nobody can read. Which values would not open is
    // carried as a property and logged here, NOT put in the message: the
    // message goes to a remote agent over the relay. See ServerCredentialsError.
    if (opened.reason === "needs-re-entry") {
      credentialFailure.set(server.id, { reason: "needs-re-entry", keys: opened.keys });
      console.warn(
        `[mcp] ${server.name}: stored values that would not open: ${opened.keys.join(", ")}`,
      );
      throw new ServerCredentialsError("needs-re-entry", server.name, opened.keys);
    }
    throw new ServerCredentialsError("store-unavailable", server.name);
  }

  // Joined into one line because a shell is what resolves `npx` to the user's
  // own install. The join is lossy for an argument containing a space, which no
  // config the UI can produce has: Plugins.tsx splits a single text box on
  // whitespace, so every token is whitespace-free by construction. Hand-editing
  // local-mcp.json can defeat that; see the ticket linked from Lane A.
  const line = [server.command, ...server.args].join(" ");
  // A new marker for every start, random rather than a timestamp, so nothing
  // a profile or an earlier process printed can be taken for it (KYB-708).
  // Hex, because `mcpServerInvocation` puts it into shell text unquoted.
  const invocation = mcpServerInvocation(line, `KYB-SHELL-READY-${randomBytes(16).toString("hex")}`);
  // On POSIX the server leads its own process group, so a stop reaches it
  // whether or not the login shell handed its pid over (KYB-712). Not on
  // Windows, where `detached` would open a console window, and where
  // `taskkill /T` already walks the tree. `detached` also starts a new session,
  // so the server has no controlling terminal even when Studio runs from one
  // (`npm run dev`): a profile or server that prompts on `/dev/tty` cannot.
  const ownGroup = process.platform !== "win32";
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(invocation.file, invocation.args, {
      cwd: server.cwd ?? app.getPath("home"),
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      detached: ownGroup,
    }) as ChildProcessWithoutNullStreams;
  } catch (error) {
    // Some failures throw here rather than emitting `error`: a working folder
    // that is a file (`spawn ENOTDIR`), but also a shell path through a file,
    // which throws the same code. So `callServer` looks at the folder before
    // anything is said about it. Nothing has been registered in `running` for
    // this start and no call is pending on it, so there is nothing to clean
    // up; an entry still there belongs to an earlier, killed process, and its
    // own `exit` handler removes it.
    throw new SpawnThrew(error);
  }

  const state: Running = {
    child,
    buffer: "",
    log: [],
    partial: "",
    marker: invocation.marker,
    ownGroup,
    pending: new Map(),
    nextId: 1,
    startedAt: Date.now(),
  };

  // A write to a server that has already exited fails with EPIPE, and a stream
  // `error` with no listener is thrown in the main process (KYB-707). Attached
  // here, before the first write. Swallowed, not logged: the exit handler
  // below rejects every pending call with KYB-703's sentence, and a line
  // pushed into `state.log` would displace one of the server's own last two.
  // A child that stays alive after a failed write is bounded by `send`'s timeouts.
  child.stdin.on("error", () => {});

  // One decoder per pipe per child, because a pipe delivers bytes, not
  // characters. Decoding each chunk on its own turns a multibyte character
  // that falls on a chunk boundary into two replacement characters, and on
  // stdout that is still valid JSON: the tool's result is silently changed
  // rather than rejected (KYB-709). A decoder holds the partial bytes back
  // until the rest arrives.
  const stdoutText = new StringDecoder("utf8");
  const stderrText = new StringDecoder("utf8");

  child.stdout.on("data", (chunk: Buffer) => {
    state.buffer += stdoutText.write(chunk);
    let newline = state.buffer.indexOf("\n");
    while (newline !== -1) {
      const line = state.buffer.slice(0, newline).trim();
      state.buffer = state.buffer.slice(newline + 1);
      newline = state.buffer.indexOf("\n");
      if (!line) continue;
      try {
        const message = JSON.parse(line) as { id?: number; result?: unknown; error?: unknown };
        if (typeof message.id !== "number") continue;
        const waiting = state.pending.get(message.id);
        if (!waiting) continue;
        state.pending.delete(message.id);
        if (message.error) {
          const detail = (message.error as { message?: string }).message ?? "the server failed";
          waiting.reject(new Error(detail));
        } else {
          waiting.resolve(message.result);
        }
      } catch {
        // A server writing non-JSON to stdout is a server logging where it
        // should not. Ignore the line rather than kill the session over it.
      }
    }
  });

  // stderr is where an MCP server says what is wrong — and, for a server that
  // wants OAuth, where it prints the URL to visit. Swallowing it meant a server
  // asking to be signed in looked identical to one that was simply broken.
  //
  // Kept in memory only, and never sent to the agent: these lines routinely
  // contain connection strings.
  //
  // Line-buffered, as stdout is. A pipe splits a long line, or one written in
  // two parts, across several reads; splitting each read on its own made one
  // line into several entries, and since the person is shown only the last
  // two, a 200 KB line lost its start and showed two fragments of padding
  // (KYB-709). Whatever follows the last newline waits in `state.partial` for
  // the rest, where `serverStatus` can still see it: a server that prints a
  // sign-in link with no newline and then waits for the person is the case
  // that matters most.
  //
  // Only the new text is searched for newlines. Searching the held line again
  // on every read made a long line with no newline cost time in proportion to
  // its length on each read, on the main process.
  //
  // The login shell runs the user's profile first, on this same pipe, and
  // nothing in a line says whether the profile or the server wrote it. So the
  // shell prints a marker line between the two (KYB-708), and when it arrives
  // everything before it is the profile's and is dropped, the marker included.
  // Until then nothing is dropped: a profile that exits early never prints
  // the marker, and what it said is then the only explanation there is.
  const keepLine = (line: string): void => {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (state.marker !== undefined && trimmed === state.marker) {
      state.marker = undefined;
      state.log.length = 0;
      state.partial = "";
      return;
    }
    state.log.push(trimmed);
    if (state.log.length > 40) state.log.shift();
  };
  child.stderr.on("data", (chunk: Buffer) => {
    const text = stderrText.write(chunk);
    let start = 0;
    let newline = text.indexOf("\n");
    while (newline !== -1) {
      keepLine(lineHead(state.partial, text.slice(start, newline)));
      state.partial = "";
      start = newline + 1;
      newline = text.indexOf("\n", start);
    }
    state.partial = lineHead(state.partial, text.slice(start));
  });

  // A command that cannot start at all — ENOENT, no permission — emits this and
  // nothing else. Without it every pending call simply waited out its timeout,
  // so a typo in a command looked identical to a server thinking hard.
  //
  // Node's own error is NOT what the callers get: its message names the shell
  // by its full path, and the message is relayed to the agent (KYB-703). It is
  // kept as `detail` for the panel. The waiting calls are taken out now, before
  // the folder is looked at, so that an `exit` arriving meanwhile cannot answer
  // them with a different sentence.
  child.on("error", (error) => {
    state.log.push(`could not start: ${error.message}`);
    const waiting = [...state.pending.values()];
    state.pending.clear();
    state.ready = undefined;
    if (running.get(server.id) === state) running.delete(server.id);
    void startFailure(server, error).then((failure) => {
      for (const call of waiting) call.reject(failure);
    });
  });

  child.on("exit", (code) => {
    // Flushed first, before anything reads the log. A server may write its
    // last words with no trailing newline and exit, and with a buffer that
    // text would otherwise never become a line. The decoder may also still
    // hold the start of a character that never completed.
    keepLine(lineHead(state.partial, stderrText.end()));
    state.partial = "";
    state.ready = undefined;
    // A server that exits during startup has usually said why on stderr — and
    // has certainly not answered the call that started it.
    //
    // What it said goes in `detail`, for the panel, and never in the message,
    // which is relayed to the agent (KYB-703). The stderr handler above keeps
    // these lines in memory only because they routinely carry connection
    // strings, and, when the shell printed no marker, whatever the user's
    // profile printed through the login shell.
    if (state.pending.size) {
      const said = state.log.slice(-2).join(" · ");
      const failure = new ServerStartError(
        `${server.name} exited (${code ?? "no code"}) before answering.`,
        said,
      );
      for (const waiting of state.pending.values()) waiting.reject(failure);
      state.pending.clear();
    }
    // Only if it is still this process. A save stops a server and the next
    // call starts its replacement under the same id, often before the old
    // one has exited; deleting by id here dropped the new one (KYB-591).
    if (running.get(server.id) === state) running.delete(server.id);
  });

  running.set(server.id, state);
  return state;
}

/** Write one JSON-RPC message and wait for its answer. */
function send(
  state: Running,
  name: string,
  method: string,
  params: Record<string, unknown> | undefined,
  timeoutMs: number,
  notify = false,
): Promise<unknown> {
  if (notify) {
    state.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params: params ?? {} })}\n`);
    return Promise.resolve(undefined);
  }
  const id = state.nextId++;
  const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params: params ?? {} });

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      state.pending.delete(id);
      reject(new Error(`${name} did not answer in time.`));
    }, timeoutMs);

    state.pending.set(id, {
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      },
    });
    state.child.stdin.write(`${payload}\n`);
  });
}

/**
 * The MCP handshake, once per process.
 *
 * Missing this was why a perfectly good server timed out: an MCP server ignores
 * everything until it has been initialized, so tools/list went into a process
 * that was never going to answer it, and the only symptom was silence. The
 * first call also has to allow for npx fetching the package, which on a cold
 * cache is minutes rather than seconds.
 */
function handshake(state: Running, name: string): Promise<void> {
  if (!state.ready) {
    state.ready = (async () => {
      await send(
        state,
        name,
        "initialize",
        {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "kyber-studio", version: "1.0.0" },
        },
        180_000,
      );
      await send(state, name, "notifications/initialized", undefined, 5_000, true);
    })();
    // A rejected handshake must not be cached. The process can outlive a failed
    // initialize (a cold npx, a server waiting on an OAuth prompt), and a stuck
    // promise made every later call — including the user pressing Test — fail
    // instantly with "did not answer in time" until Studio was restarted.
    state.ready = state.ready.catch((error: unknown) => {
      if (state.ready) state.ready = undefined;
      throw error;
    });
  }
  return state.ready;
}

/** One JSON-RPC call to a local server. */
export async function callServer(input: {
  serverId: string;
  method: string;
  params?: Record<string, unknown>;
  timeoutMs?: number;
}): Promise<unknown> {
  const server = listServers().find((s) => s.id === input.serverId && s.enabled);
  if (!server) throw new Error(`No local MCP server called ${input.serverId} is set up here.`);

  // `ensure` stays synchronous so that the handshake below registers its
  // pending call in the same tick as the spawn; see the comment on `ensure`.
  // Only a `spawn` that threw is explained here, and it reaches the caller as
  // a rejection because this function is async.
  let state: Running;
  try {
    state = ensure(server);
  } catch (error) {
    if (error instanceof SpawnThrew) throw await startFailure(server, error.original);
    throw error;
  }
  await handshake(state, server.name);
  return await send(state, server.name, input.method, input.params, input.timeoutMs ?? 60_000);
}

/**
 * What a server is doing, for a person looking at it.
 *
 * A sign-in URL counts as status: several MCP servers authorize by printing a
 * link on first run, and without surfacing it the only symptom is a tool that
 * never works.
 */
export function serverStatus(id: string): {
  running: boolean;
  log: string[];
  signInUrl?: string;
  credentials?: { reason: "store-unavailable" | "needs-re-entry"; keys: string[] };
} {
  // Derived, not stored. If the OS will not encrypt then no server's stored
  // credentials can be opened, including servers that have never been started
  // and servers added after the last failure — so this answer does not depend
  // on anything having gone wrong first. It costs at most one ask per process,
  // and not one per call: `isCredentialStoreAvailable` memoises.
  const credentials: { reason: "store-unavailable" | "needs-re-entry"; keys: string[] } | undefined =
    !credentialStore.isEncryptionAvailable()
      ? { reason: "store-unavailable", keys: [] }
      : credentialFailure.get(id);

  const state = running.get(id);
  if (!state) return { running: false, log: [], ...(credentials ? { credentials } : {}) };
  // The line still waiting for its newline is shown as the last entry, but
  // not stored as one, because the next read may extend it. A server that
  // prints its sign-in link with no newline and then waits would otherwise
  // show nothing, and Connect would say it offers no sign-in step.
  //
  // Except a held line that could still become the marker (KYB-708). The
  // marker is written in one `printf`, but a pipe may hand it over in two
  // reads, and its first half is neither the server's words nor worth showing.
  // Anything held before the marker arrives is the profile's in any case.
  const held = state.partial.trim();
  const partial = held && state.marker?.startsWith(held) ? "" : held;
  const log = partial ? [...state.log, partial] : state.log;
  const joined = log.join(" ");
  const url = /https?:\/\/[^\s"']+/.exec(joined)?.[0];
  return {
    running: !state.child.killed,
    log: log.slice(-12),
    ...(url ? { signInUrl: url } : {}),
    ...(credentials ? { credentials } : {}),
  };
}

/**
 * Start a server and ask what it can do.
 *
 * The honest answer to "how do I know this works": try it. It also triggers
 * whatever first-run authorization the server wants, so any sign-in prompt
 * appears now rather than the first time someone asks the agent for something.
 */
export async function testServer(id: string): Promise<{
  ok: boolean;
  tools?: string[];
  error?: string;
  signInUrl?: string;
}> {
  try {
    const result = (await callServer({ serverId: id, method: "tools/list", timeoutMs: 180_000 })) as {
      tools?: { name: string }[];
    };
    return { ok: true, tools: (result?.tools ?? []).map((t) => t.name) };
  } catch (error) {
    const status = serverStatus(id);
    // The server's own last words are far more useful than our timeout: they
    // say "missing API key" or "sign in at …" where we can only say it went
    // quiet. `serverStatus` has them only while the process is still running,
    // which is the timeout case. A server that exited or never started has
    // already left `running`, so its log here is empty, and its last words (or
    // Node's reason it could not start) arrive as the error's `detail`.
    const said = status.log.filter((l) => !/^\s*$/.test(l)).slice(-2).join(" · ");
    return {
      ok: false,
      error: said || startErrorText(error, String(error)),
      ...(status.signInUrl ? { signInUrl: status.signInUrl } : {}),
    };
  }
}

/** Stop everything. Called when the app quits, so no server outlives the window. */
export function stopAll(): void {
  // Through stopChild, never a bare kill. On POSIX it signals the server's
  // process group, not the pid held, which may be a login shell that kept its
  // pid and would otherwise leave the server running (KYB-712); the signal is
  // SIGTERM, a server's only chance to flush state or drop a lockfile. On
  // Windows the pid is `cmd.exe`, and `killTree` walks the tree from it so the
  // server does not survive the app closing.
  for (const [, state] of running) stopChild(state);
  running.clear();
}

/**
 * Sign in to a local MCP server, the way a person expects to.
 *
 * There is no single way MCP servers ask for authorization, so this tries the
 * two that exist in practice. Most expose a tool called login (or authenticate,
 * or connect) which either completes on the spot or hands back a URL. Others
 * print a URL to stderr on first run and wait. Either way the user's part is a
 * button and, at most, a browser tab.
 *
 * The alternative — telling people to ask the agent to log in — is folklore
 * dressed as a feature. It works, and nobody outside this company would ever
 * discover it.
 */
export async function authenticate(id: string): Promise<{
  ok: boolean;
  message: string;
  signInUrl?: string;
}> {
  const server = listServers().find((s) => s.id === id);
  if (!server) return { ok: false, message: "That server is not set up here." };

  let loginTool: string | undefined;
  try {
    const listed = (await callServer({ serverId: id, method: "tools/list", timeoutMs: 180_000 })) as {
      tools?: { name: string }[];
    };
    loginTool = (listed?.tools ?? [])
      .map((t) => t.name)
      .find((name) => /^(login|log_in|sign_in|signin|authenticate|connect|authorize)$/i.test(name));
  } catch (error) {
    // The panel's text, so a server that exited shows its own last words.
    return { ok: false, message: startErrorText(error, "That server did not answer.") };
  }

  if (loginTool) {
    try {
      const result = (await callServer({
        serverId: id,
        method: "tools/call",
        params: { name: loginTool, arguments: {} },
        timeoutMs: 180_000,
      })) as { content?: { text?: string }[]; isError?: boolean };

      const text = (result?.content ?? []).map((c) => c.text ?? "").join(" ").trim();
      // Some servers answer with a URL to visit rather than completing inline.
      const url = /https?:\/\/[^\s"']+/.exec(text)?.[0] ?? serverStatus(id).signInUrl;
      if (url) return { ok: true, message: "Finish signing in in your browser.", signInUrl: url };
      if (result?.isError) return { ok: false, message: text || "Sign-in failed." };
      return { ok: true, message: text || `Signed in to ${server.name}.` };
    } catch (error) {
      return { ok: false, message: startErrorText(error, "Sign-in failed.") };
    }
  }

  // No login tool: the server may have printed a link while starting.
  const url = serverStatus(id).signInUrl;
  if (url) return { ok: true, message: "Finish signing in in your browser.", signInUrl: url };

  return {
    ok: false,
    message: `${server.name} offers no sign-in step — it either needs no account or expects credentials in its command.`,
  };
}
