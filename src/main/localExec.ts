import { callServer, listServers } from "./localMcp";
import { writeAtomic } from "./atomicWrite";
import { spawn } from "node:child_process";
import { killTree, shellInvocation } from "./platformShell";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { hostname, platform } from "node:os";
import { dirname, join, resolve } from "node:path";
import * as electron from "electron";
import { app, type WebContents } from "electron";
import { activeSession, authHeaders, deviceId, issuer } from "./controlPlane";

/**
 * Local execution: the desktop half.
 *
 * A cloud agent cannot open a connection into this machine, so Studio connects
 * out — it heartbeats, long-polls the control plane for work, runs what the user
 * allows, and posts results back. Nothing listens on a port here.
 *
 * Permission is enforced on THIS side, per effect rather than per tool. Two
 * different tools that both read a file out both request `read-file`, so an
 * agent cannot reach an approved effect through an unapproved name.
 *
 * Known deviation from the reference design: exec runs in this process rather
 * than a separate supervised daemon. Commands are still spawned as children, so
 * a runaway command cannot take the window down, but a bug in this file can.
 * Splitting it out is the next hardening step, not something already done.
 */

export const LOCAL_ACTIONS = [
  "run-command",
  "read-file",
  "write-file",
  "list-directory",
  // An MCP server on this machine, called by the remote agent. Its own effect,
  // not run-command: the user approved a named server with a known job, which
  // is a narrower thing than approving arbitrary commands, and folding it into
  // one would take the wider permission for the narrower ask.
  "local-mcp",
] as const;
export type LocalAction = (typeof LOCAL_ACTIONS)[number];

export type LocalPermission = "always" | "ask" | "never";

/** Ask by default. A fresh install must never hand an agent this machine silently. */
const DEFAULT_PERMISSION: LocalPermission = "ask";

export function actionLabel(action: LocalAction): string {
  switch (action) {
    case "run-command":
      return "Run a command on this computer?";
    case "read-file":
      return "Read a file from this computer?";
    case "write-file":
      return "Write a file on this computer?";
    case "list-directory":
      return "List a folder on this computer?";
    case "local-mcp":
      return "Use a service running on this computer?";
  }
}

// ── permission store ────────────────────────────────────────────────────────

function permsPath(): string {
  return join(app.getPath("userData"), "local-permissions.json");
}

export function readPermissions(): Record<LocalAction, LocalPermission> {
  const base = Object.fromEntries(LOCAL_ACTIONS.map((a) => [a, DEFAULT_PERMISSION])) as Record<
    LocalAction,
    LocalPermission
  >;
  try {
    const raw = JSON.parse(readFileSync(permsPath(), "utf8")) as Record<string, string>;
    for (const a of LOCAL_ACTIONS) {
      const v = raw[a];
      if (v === "always" || v === "ask" || v === "never") base[a] = v;
    }
  } catch {
    /* defaults */
  }
  return base;
}

export function isLocalPermission(value: unknown): value is LocalPermission {
  return value === "always" || value === "ask" || value === "never";
}

export function isLocalAction(value: unknown): value is LocalAction {
  return typeof value === "string" && (LOCAL_ACTIONS as readonly string[]).includes(value);
}

/**
 * Whether the `local-mcp` row refuses this request outright (KYB-710).
 *
 * The row is the setting for the whole category, as every other row is, and
 * the instance it asks about is the server. Never means no local service is
 * used, whatever a server's own grant says, and that includes being told which
 * services exist. Checked before discovery and before any server grant, so a
 * server added later is refused too. Never itself leaves the grants as they
 * are; the row leaves Never only for Ask or Always, and each of those sets
 * every stored server to its own value (`setLocalServicesPermission`).
 */
export function refusedByLocalServicesRow(action: LocalAction): boolean {
  return action === "local-mcp" && readPermissions()["local-mcp"] === "never";
}

export function setPermission(action: LocalAction, value: LocalPermission): void {
  const next = { ...readPermissions(), [action]: value };
  // Atomic: this is a read-modify-write over readRaw(), which answers a torn
  // file with {} — so a non-atomic write here does not merely lose a decision,
  // the NEXT save rewrites the file from defaults and makes the loss
  // permanent. A discarded `never` becomes a question. KYB-582.
  writeAtomic(permsPath(), JSON.stringify({ ...readRaw(), ...next }, null, 2), { mode: 0o600 });
}

/**
 * Consent for one named MCP server, rather than for MCP as a category.
 *
 * "Use a service running on this computer" was a single effect, so approving
 * Plaud also approved a Postgres server added next week — the precise thing
 * per-effect consent exists to prevent. A person approves the server they were
 * asked about, and a new one asks again.
 *
 * Kept in the same file under an "mcp:" prefix so there is one place a user's
 * decisions live, and one file to delete to start over.
 */
function readRaw(): Record<string, string> {
  try {
    return JSON.parse(readFileSync(permsPath(), "utf8")) as Record<string, string>;
  } catch {
    return {};
  }
}

export function serverPermission(serverId: string): LocalPermission {
  const value = readRaw()[`mcp:${serverId}`];
  return value === "always" || value === "never" ? value : DEFAULT_PERMISSION;
}

export function setServerPermission(serverId: string, value: LocalPermission): void {
  writeAtomic(
    permsPath(),
    JSON.stringify({ ...readRaw(), [`mcp:${serverId}`]: value }, null, 2),
    { mode: 0o600 },
  );
}

/**
 * Set the `local-mcp` row, and with it every stored server (KYB-710).
 *
 * Always and Ask act on the servers that exist when they are chosen: each
 * `mcp:<id>` in `serverIds` is set to the same value. The row's own Always is
 * never read at request time, so a server added afterwards starts at Ask (the
 * save that adds it clears any grant for a new id, KYB-591). Never writes the
 * row only, because it is enforced at request time.
 *
 * One atomic write of the row and the servers together, so the file never holds
 * the row without its servers or the other way round. Keys for servers not in
 * `serverIds` are left exactly as they were.
 */
export function setLocalServicesPermission(value: LocalPermission, serverIds: readonly string[]): void {
  const servers: Record<string, LocalPermission> = {};
  if (value !== "never") for (const id of serverIds) servers[`mcp:${id}`] = value;
  writeAtomic(
    permsPath(),
    JSON.stringify({ ...readRaw(), ...readPermissions(), "local-mcp": value, ...servers }, null, 2),
    { mode: 0o600 },
  );
}

/**
 * Forget the grants for these server ids (KYB-591).
 *
 * Called when a save drops a server, and when a save brings in an id that was
 * not stored before. The second is the one that matters: ids come from names,
 * so a server added as "Foo" after an earlier "Foo" was removed gets the same
 * id, and used to inherit that server's `always` or `never` whatever its
 * command. Nothing is written unless a grant was actually there, so a
 * missing or unreadable file (which `readRaw` answers with `{}`) is never
 * replaced by an empty one.
 */
export function clearServerPermissions(serverIds: readonly string[]): void {
  const raw = readRaw();
  let changed = false;
  for (const id of serverIds) {
    const key = `mcp:${id}`;
    if (Object.prototype.hasOwnProperty.call(raw, key)) {
      delete raw[key];
      changed = true;
    }
  }
  if (changed) writeAtomic(permsPath(), JSON.stringify(raw, null, 2), { mode: 0o600 });
}

// ── the ask flow ────────────────────────────────────────────────────────────

interface PendingAsk {
  resolve(decision: { allow: boolean; remember: boolean }): void;
  /** Cleared when the person answers, so it cannot outlive its own card. */
  timer: ReturnType<typeof setTimeout>;
}
const asks = new Map<string, PendingAsk>();

export function answerAsk(id: string, allow: boolean, remember: boolean): void {
  const ask = asks.get(id);
  if (!ask) return;
  clearTimeout(ask.timer);
  ask.resolve({ allow, remember });
  asks.delete(id);
}

/**
 * Decide whether one request may run: a standing setting, or a card the person answers.
 *
 * Exported so a test can drive the real card flow end to end — including a
 * remembered answer whose save fails (KYB-621) — without standing up the relay.
 */
export async function authorize(
  sender: WebContents | null,
  request: { id: string; agent: string; action: LocalAction; payload: Record<string, unknown> },
): Promise<boolean> {
  const server =
    request.action === "local-mcp" ? String(request.payload?.server ?? "") : "";
  // KYB-710. Checked here as well as in the relay handler, so a direct caller
  // is held to the row too.
  if (refusedByLocalServicesRow(request.action)) return false;
  // A local service is decided by its server's grant alone. The row's Always
  // acted when it was chosen, by writing every server's grant, and is not read
  // here, so a request naming no server has no setting to read and is refused.
  // The agent never sends one, and `callServer` could not serve it.
  if (request.action === "local-mcp" && !server) return false;
  const setting = server
    ? serverPermission(server)
    : readPermissions()[request.action];
  if (setting === "never") return false;
  if (setting === "always") return true;

  // No window to ask in: refuse rather than assume consent.
  if (!sender || sender.isDestroyed()) return false;

  sender.send("studio:local-ask", {
    id: request.id,
    agent: request.agent,
    action: request.action,
    label: actionLabel(request.action),
    detail: describe(request.action, request.payload),
  });

  const decision = await new Promise<{ allow: boolean; remember: boolean }>((res) => {
    // An unanswered card must not hold the agent forever. Two minutes matches
    // the relay's own patience, after which it reports a timeout the user can act on.
    // The timer is kept on the entry and cleared when answered: left running, it
    // outlived its own card and could auto-deny a LATER ask that reused the id.
    const timer = setTimeout(() => {
      if (asks.has(request.id)) {
        asks.delete(request.id);
        res({ allow: false, remember: false });
      }
    }, 120_000);
    asks.set(request.id, { resolve: res, timer });
  });

  // Remembered against whatever was actually asked about.
  if (decision.remember) {
    const value = decision.allow ? "always" : "never";
    rememberDecision(() => {
      if (server) setServerPermission(server, value);
      else setPermission(request.action, value);
    });
  }
  // KYB-710. A card can wait two minutes, and the row may be set to Never while
  // it does. Never refuses every local service, so it holds against an answer
  // given after it, too. The remembered answer above is about its server and is
  // kept, as Never keeps every server's grant.
  if (refusedByLocalServicesRow(request.action)) return false;
  return decision.allow;
}

/**
 * Persist a remembered card answer without letting a failed write cost the
 * answer itself.
 *
 * @remarks
 * KYB-621. The remember runs AFTER the user has decided, and outside the
 * relay's `try`, so a throw here used to leave the agent's request with no
 * reply at all — neither allowed, denied nor errored. On Windows the write
 * can fail whenever another process holds the permissions file. The decision
 * still stands for this request; only "remember it" is lost, and the log
 * says so. Exported so that can be tested without driving the relay.
 */
export function rememberDecision(remember: () => void, log: (line: string) => void = console.error): void {
  try {
    remember();
  } catch (error) {
    log(`[local] could not remember the decision: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** One line describing exactly what was asked for, shown on the card. */
function describe(action: LocalAction, payload: Record<string, unknown>): string {
  switch (action) {
    case "run-command":
      return `${String(payload.command ?? "")}${payload.cwd ? `  ·  in ${String(payload.cwd)}` : ""}`;
    case "read-file":
      return payload.op === "search"
        ? `search "${String(payload.pattern ?? "")}" under ${String(payload.path ?? "")}`
        : String(payload.path ?? "");
    case "write-file":
      return payload.op === "edit"
        ? `edit ${String(payload.path ?? "")}`
        : String(payload.path ?? "");
    case "list-directory":
      return String(payload.path ?? "");
    case "local-mcp":
      // The server's name, not the method: "use Postgres on this machine" is
      // the decision the user is making, and `tools/call` tells them nothing.
      // The agent sends the id, which matched the name only until a server
      // could be renamed in place (KYB-591), so the name is looked up.
      return serverName(String(payload.server ?? ""));
  }
}

/** A server's name for a consent card, or its id when it is not stored. */
function serverName(id: string): string {
  if (!id) return "a local service";
  try {
    return listServers().find((s) => s.id === id)?.name || id;
  } catch {
    // A damaged config cannot name it. The id still says which server.
    return id;
  }
}

// ── executors ───────────────────────────────────────────────────────────────

function runCommand(
  payload: Record<string, unknown>,
  onFrame?: (chunk: string) => void,
): Promise<unknown> {
  const command = String(payload.command ?? "");
  const cwd = payload.cwd ? String(payload.cwd) : app.getPath("home");
  const timeoutMs = Number(payload.timeoutMs ?? 120_000);

  return new Promise((res) => {
    // A login shell so the user's own PATH and toolchains are present — an agent
    // told "run npm test" should get the npm the user has, not a bare PATH.
    // On Windows there is no profile to source and no `-lc`; see ./platformShell
    // for what replaces this and why `shell: true` is not it.
    const invocation = shellInvocation(command);
    const child = spawn(invocation.file, invocation.args, {
      cwd: existsSync(cwd) ? cwd : app.getPath("home"),
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const cap = 200_000;

    // Report output as it appears. The relay does not need this to display
    // anything — it needs it to know the command is alive, so a long build keeps
    // resetting the idle clock instead of tripping a deadline.
    child.stdout.on("data", (d: Buffer) => {
      const text = d.toString();
      if (stdout.length < cap) stdout += text;
      onFrame?.(text);
    });
    child.stderr.on("data", (d: Buffer) => {
      const text = d.toString();
      if (stderr.length < cap) stderr += text;
      onFrame?.(text);
    });

    // A command can be legitimately silent for minutes (a long compile, a slow
    // install). A bare tick keeps it distinguishable from a hang without
    // pretending there was output.
    const tick = setInterval(() => onFrame?.(""), 20_000);
    const stopTick = (): void => clearInterval(tick);

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        stopTick();
        // Not `child.kill` directly: on Windows the pid we hold is `cmd.exe`,
        // and the command it started would outlive this timeout. See killTree.
        // SIGKILL explicitly, which is what this path sent before killTree
        // existed — a timed-out command has already had its chance.
        killTree(child, "SIGKILL");
        res({ exitCode: null, stdout, stderr, timedOut: true, timeoutMs });
      }
    }, timeoutMs);

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      stopTick();
      clearTimeout(timer);
      res({ exitCode: null, stdout, stderr: String(err), failedToStart: true });
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      stopTick();
      clearTimeout(timer);
      res({ exitCode: code, stdout, stderr, cwd });
    });
  });
}

function readLocalFile(payload: Record<string, unknown>): unknown {
  const path = resolve(String(payload.path ?? ""));
  const maxBytes = Number(payload.maxBytes ?? 500_000);
  if (!existsSync(path)) throw new Error(`No such file: ${path}`);
  const stat = statSync(path);
  if (stat.isDirectory()) throw new Error(`${path} is a directory — use local_list.`);
  const buf = readFileSync(path);
  const truncated = buf.length > maxBytes;
  const text = buf.subarray(0, maxBytes).toString("utf8");

  // A line window, for an agent that is about to edit rather than read.
  const startLine = payload.startLine ? Number(payload.startLine) : null;
  const endLine = payload.endLine ? Number(payload.endLine) : null;
  if (startLine) {
    const lines = text.split("\n");
    const from = Math.max(1, startLine);
    const to = Math.min(lines.length, endLine ?? from + 200);
    return {
      path,
      bytes: stat.size,
      startLine: from,
      endLine: to,
      totalLines: lines.length,
      content: lines.slice(from - 1, to).join("\n"),
    };
  }
  return { path, bytes: stat.size, truncated, content: text };
}

/**
 * Replace an exact string in a file.
 *
 * Declares the WRITE-FILE effect, not an effect of its own: editing a file and
 * writing a file are the same thing happening to the user's code, and giving
 * this its own permission would let an agent reach an approved effect through
 * a name the user never approved.
 *
 * Refuses when the target is absent or ambiguous, because a silent no-op and a
 * wrong-occurrence replacement are both worse than an error the model can fix.
 */
function editLocalFile(payload: Record<string, unknown>): unknown {
  const path = resolve(String(payload.path ?? ""));
  const oldString = String(payload.oldString ?? "");
  const newString = String(payload.newString ?? "");
  const replaceAll = Boolean(payload.replaceAll);

  if (!existsSync(path)) throw new Error(`No such file: ${path}`);
  if (!oldString) throw new Error("oldString is required — use local_write to create a file.");

  const before = readFileSync(path, "utf8");
  const occurrences = before.split(oldString).length - 1;
  if (occurrences === 0) {
    throw new Error(
      `That exact text is not in ${path}. Read the file again — it may differ in whitespace or have changed.`,
    );
  }
  if (occurrences > 1 && !replaceAll) {
    throw new Error(
      `That text appears ${occurrences} times in ${path}. Include more surrounding lines to make it unique, or pass replaceAll.`,
    );
  }

  const after = replaceAll ? before.split(oldString).join(newString) : before.replace(oldString, newString);
  writeFileSync(path, after, "utf8");
  return { path, replaced: replaceAll ? occurrences : 1, bytes: Buffer.byteLength(after) };
}

/** Search file contents under a directory. Declares the read-file effect. */
function searchLocal(payload: Record<string, unknown>): unknown {
  const root = resolve(String(payload.path ?? ""));
  const pattern = String(payload.pattern ?? "");
  const glob = payload.glob ? String(payload.glob) : null;
  const maxResults = Math.min(Number(payload.maxResults ?? 60), 200);
  if (!pattern) throw new Error("pattern is required");
  if (!existsSync(root)) throw new Error(`No such directory: ${root}`);

  let re: RegExp;
  try {
    re = new RegExp(pattern, "i");
  } catch {
    throw new Error(`Not a valid regular expression: ${pattern}`);
  }

  const skip = new Set([".git", "node_modules", ".next", "dist", "out", "build", ".cache"]);
  const hits: { path: string; line: number; text: string }[] = [];

  const walk = (dir: string): void => {
    if (hits.length >= maxResults) return;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (hits.length >= maxResults) return;
      if (skip.has(name)) continue;
      const full = join(dir, name);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        walk(full);
        continue;
      }
      if (glob && !name.endsWith(glob.replace(/^\*/, ""))) continue;
      // Skip anything large or binary rather than streaming megabytes back.
      if (st.size > 2_000_000) continue;
      let text: string;
      try {
        text = readFileSync(full, "utf8");
      } catch {
        continue;
      }
      if (text.includes("\u0000")) continue;
      const lines = text.split("\n");
      for (let i = 0; i < lines.length && hits.length < maxResults; i++) {
        const line = lines[i] ?? "";
        if (re.test(line)) hits.push({ path: full, line: i + 1, text: line.trim().slice(0, 240) });
      }
    }
  };
  walk(root);
  return { root, pattern, count: hits.length, truncated: hits.length >= maxResults, hits };
}

function writeLocalFile(payload: Record<string, unknown>): unknown {
  const path = resolve(String(payload.path ?? ""));
  const content = String(payload.content ?? "");
  mkdirSync(dirname(path), { recursive: true });
  const existed = existsSync(path);
  writeFileSync(path, content, "utf8");
  return { path, bytes: Buffer.byteLength(content), created: !existed };
}

function listLocalDir(payload: Record<string, unknown>): unknown {
  const root = resolve(String(payload.path ?? ""));
  const depth = Math.min(Number(payload.depth ?? 1), 3);
  if (!existsSync(root)) throw new Error(`No such directory: ${root}`);

  // Directories an agent almost never wants and which would swamp the reply.
  const skip = new Set([".git", "node_modules", ".next", "dist", "out", ".DS_Store"]);
  const entries: { path: string; type: "file" | "dir"; bytes?: number }[] = [];

  const walk = (dir: string, level: number): void => {
    if (level > depth || entries.length > 800) return;
    for (const name of readdirSync(dir)) {
      if (skip.has(name)) continue;
      const full = join(dir, name);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        entries.push({ path: full, type: "dir" });
        walk(full, level + 1);
      } else {
        entries.push({ path: full, type: "file", bytes: st.size });
      }
    }
  };
  walk(root, 1);
  return { root, count: entries.length, entries };
}

/** The effects whose every operation names a filesystem location in `payload.path`. */
const PATH_ACTIONS: readonly LocalAction[] = ["read-file", "write-file", "list-directory"];

/**
 * Why a request that names no location is refused, or `null` when it names one.
 *
 * @remarks
 * KYB-720. Every path-taking executor turns the path into a location with
 * `resolve(String(payload.path ?? ""))`, and `resolve("")` is `process.cwd()`.
 * For a packaged Studio launched from a desktop menu that is the user's home
 * directory, so an agent sending `"path": ""` was served a place it never
 * named. Absent and empty are refused alike, because `?? ""` makes them the
 * same input.
 *
 * Checked where the relay receives a request, before consent is asked, so no
 * card is drawn for a request that will be refused; and again at the top of
 * `executeLocalAction`, so a direct caller is held to it too.
 *
 * The message names the effect and the field and never a location: it is sent
 * to a remote agent as it stands (see `relayErrorPayload`).
 */
export function missingPathRefusal(action: LocalAction, payload: Record<string, unknown> | undefined): string | null {
  if (!PATH_ACTIONS.includes(action)) return null;
  // The same expression the executors resolve, so nothing that coerces to ""
  // (an array such as `[]`, say) passes here and then resolves to the cwd.
  if (String(payload?.path ?? "") !== "") return null;
  const op = payload?.op;
  const named =
    action === "read-file" && op === "search"
      ? "read-file (search)"
      : action === "write-file" && op === "edit"
        ? "write-file (edit)"
        : action;
  return `${named} needs a path; an empty path is not accepted.`;
}

/**
 * Run one approved action and answer with what the relay will carry.
 *
 * Exported for one reason: this is the last point before a result leaves the
 * machine, and the SHAPE of what it returns is a security property rather than
 * a detail. `servers/list` in particular must project, and nothing was
 * executing this function until KYB-590 — replacing the projection with
 * `.map(server => server)` left the whole suite green while shipping every
 * server's sealed `env` and command line to a remote agent.
 */
export async function executeLocalAction(
  action: LocalAction,
  payload: Record<string, unknown>,
  onFrame?: (chunk: string) => void,
): Promise<unknown> {
  // KYB-720. Before anything reaches the filesystem: an empty path would
  // resolve to Studio's own working directory.
  const refusal = missingPathRefusal(action, payload);
  if (refusal) throw new Error(refusal);
  // `op` narrows WHAT runs; `action` decides what the user consented to. Editing
  // and writing share the write-file effect on purpose — same consequence for
  // the user's files, so the same consent.
  const op = typeof payload.op === "string" ? payload.op : null;
  switch (action) {
    case "run-command":
      return runCommand(payload, onFrame);
    case "read-file":
      return op === "search" ? searchLocal(payload) : readLocalFile(payload);
    case "write-file":
      return op === "edit" ? editLocalFile(payload) : writeLocalFile(payload);
    case "list-directory":
      return listLocalDir(payload);
    case "local-mcp":
      // Discovery is answered from config, without starting anything: an agent
      // asking what exists should not spin up a database connection to find out.
      if (payload.method === "servers/list") {
        // Project to id and name, and do not be tempted to pass the server
        // through. `listServers` returns values SEALED as of KYB-590, so a
        // regression here does not merely over-share: it hands a remote agent
        // `kyb:v1:` ciphertext, the command line, and the working directory,
        // for every enabled server. See test/local-exec-relay.test.mjs.
        return {
          servers: listServers()
            .filter((server) => server.enabled)
            .map(({ id, name }) => ({ id, name })),
        };
      }
      return callServer({
        serverId: String(payload.server ?? ""),
        method: String(payload.method ?? "tools/list"),
        params: (payload.params ?? {}) as Record<string, unknown>,
      });
  }
}

/**
 * The exact body posted to `/api/local-exec/responses` when an action throws.
 *
 * Exported, and called from the catch below rather than written out inline, so
 * a test can assert what a REMOTE AGENT receives instead of rebuilding the
 * shape by hand and hoping the two stay in step. Two fixtures in
 * `test/local-exec-relay.test.mjs` did exactly that, and a hand-built payload
 * is only as good as the comment claiming it matches.
 *
 * It is a DUMB projection on purpose. Redacting here was offered in round 3 and
 * refused: it would mask this leak rather than remove it, and mask the next one
 * too. Anything that must not reach a remote agent must not be in `message` —
 * see `ConfigUnreadableError.path` and `ServerCredentialsError.keys`, both of
 * which are properties for this reason.
 */
export function relayErrorPayload(id: string, error: unknown): { id: string; error: string } {
  return { id, error: error instanceof Error ? error.message : String(error) };
}

// ── the loop ────────────────────────────────────────────────────────────────

let running = false;
let sender: WebContents | null = null;

export function setLocalExecWindow(contents: WebContents): void {
  sender = contents;
}

async function post(path: string, body: unknown): Promise<Response | null> {
  const s = await activeSession();
  if (!s) return null;
  try {
    return await fetch(`${issuer()}${path}`, {
      method: "POST",
      headers: authHeaders(s, { json: true }),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    return null;
  }
}

/**
 * Announce this machine and poll for work until sign-out.
 *
 * Heartbeat and poll are separate: the heartbeat is what lets an agent say
 * "your computer is disconnected" instead of hanging, and it must keep beating
 * even while a long poll is parked.
 */
export function startLocalExec(): void {
  if (running) return;
  running = true;
  const id = deviceId();

  /**
   * How hard to ask, by whether anyone is here to be answered.
   *
   * The relay exists so an agent can run work on THIS machine. That only
   * matters while a person is at it, and the old loop did not know: it held a
   * poll open around the clock, with the control plane asking Postgres every
   * 0.7s, so Neon's compute never got to idle. Three states now:
   *
   * - active: a Studio window is focused, the Mac was used in the last two
   *   minutes, or local work ran in the last five. The poll is held open the
   *   whole window and the next one opens straight away — a command starts in
   *   about a second, as before.
   * - idle: nobody has touched the Mac for a while. One look at the queue a
   *   minute, with the same heartbeat, so a request from a schedule still
   *   reaches this machine within a minute.
   * - away: the Mac has been untouched for half an hour, or the screen is
   *   locked. The desktop says so once and stops asking, so agents are told
   *   the machine is not connected instead of queueing work no one can
   *   approve, and the database can sleep. Any activity brings it back.
   */
  type Cadence = "active" | "idle" | "away";
  const ACTIVE_IDLE_S = 120;
  const AWAY_IDLE_S = 30 * 60;
  const RECENT_WORK_MS = 5 * 60_000;
  const IDLE_TICK_MS = 60_000;
  const HEARTBEAT_MS = 60_000;
  let lastWorkAt = 0;
  let screenLocked = false;
  // Reached through the namespace, not named imports: the test rig mocks
  // `electron` with only the surface each test needs, and a missing named
  // export fails at link time. Absent here (tests), the Mac counts as active.
  const power = (electron as { powerMonitor?: Electron.PowerMonitor }).powerMonitor;
  const windows = (electron as { BrowserWindow?: typeof Electron.BrowserWindow }).BrowserWindow;
  power?.on("lock-screen", () => { screenLocked = true; });
  power?.on("unlock-screen", () => { screenLocked = false; });
  const cadence = (): Cadence => {
    const idle = power?.getSystemIdleTime() ?? 0;
    if (screenLocked || idle >= AWAY_IDLE_S) return "away";
    if (windows?.getFocusedWindow?.() || idle < ACTIVE_IDLE_S || Date.now() - lastWorkAt < RECENT_WORK_MS) return "active";
    return "idle";
  };
  const hello = async (gone = false): Promise<void> => {
    const res = await post("/api/local-exec/hello", {
      deviceId: id,
      label: hostname().replace(/\.local$/, ""),
      platform: platform(),
      heartbeatMs: HEARTBEAT_MS,
      ...(gone ? { gone: true } : {}),
    });
    console.log(`[local] hello${gone ? " (gone)" : ""} ${res ? res.status : "no session/failed"}`);
  };
  sayGoodbye = () => hello(true);

  const pollOnce = async (windowMs: number): Promise<void> => {
    const s = await activeSession();
    if (!s) return;
    const res = await fetch(
      `${issuer()}/api/local-exec/requests?deviceId=${encodeURIComponent(id)}&window=${windowMs}`,
      { headers: authHeaders(s), signal: AbortSignal.timeout(windowMs + 40_000) },
    );
    if (!res.ok) {
      console.log(`[local] poll HTTP ${res.status}`);
      await new Promise((r) => setTimeout(r, 3_000));
      return;
    }
    const body = (await res.json()) as {
      requests?: { id: string; agent: string; action: LocalAction; payload: Record<string, unknown> }[];
    };
    if ((body.requests ?? []).length) {
      lastWorkAt = Date.now();
      console.log(`[local] ${body.requests!.length} request(s)`);
    }
    for (const request of body.requests ?? []) {
      void handle(request);
    }
  };

  const loop = async (): Promise<void> => {
    let lastHello = 0;
    let saidGone = false;
    while (running) {
      if (!(await activeSession())) {
        await new Promise((r) => setTimeout(r, 3_000));
        continue;
      }
      const state = cadence();
      try {
        if (state === "away") {
          if (!saidGone) {
            await hello(true);
            saidGone = true;
          }
          await new Promise((r) => setTimeout(r, 15_000));
          continue;
        }
        if (saidGone || Date.now() - lastHello >= HEARTBEAT_MS) {
          await hello();
          lastHello = Date.now();
          saidGone = false;
        }
        if (state === "active") {
          await pollOnce(20_000);
        } else {
          await pollOnce(0);
          await new Promise((r) => setTimeout(r, IDLE_TICK_MS));
        }
      } catch (e) {
        console.log(`[local] poll error: ${e instanceof Error ? e.message : String(e)}`);
        // A poll that times out or drops is normal; just poll again.
        await new Promise((r) => setTimeout(r, 1_000));
      }
    }
  };

  const handle = async (request: {
    id: string;
    agent: string;
    action: LocalAction;
    payload: Record<string, unknown>;
  }): Promise<void> => {
    if (!LOCAL_ACTIONS.includes(request.action)) {
      await post("/api/local-exec/responses", {
        id: request.id,
        error: `Unknown action ${request.action}.`,
      });
      return;
    }

    console.log(`[local] request ${request.action} from ${request.agent}`);

    // KYB-720. A request that names no location is malformed, not refused by
    // anyone: answered as an error, and before `authorize`, so no card naming
    // nothing is drawn and a standing Always does not serve it either.
    const refusal = missingPathRefusal(request.action, request.payload);
    if (refusal) {
      await post("/api/local-exec/responses", { id: request.id, error: refusal });
      if (sender && !sender.isDestroyed()) sender.send("studio:local-done", { id: request.id });
      return;
    }

    // Asking WHICH servers exist is not using one. It starts nothing, reads
    // nothing, and returns names the user chose themselves — prompting for it
    // would train people to click through the prompt that actually matters.
    //
    // Except under Never on the local services row (KYB-710), which refuses
    // every local MCP request, this one included: a person who has said no
    // local service may be used has not agreed to show which exist.
    const isDiscovery =
      request.action === "local-mcp" && request.payload?.method === "servers/list";
    const allowed =
      !refusedByLocalServicesRow(request.action) && (isDiscovery || (await authorize(sender, request)));
    if (!allowed) {
      await post("/api/local-exec/responses", { id: request.id, denied: true });
      if (sender && !sender.isDestroyed()) sender.send("studio:local-done", { id: request.id });
      return;
    }

    try {
      // Throttle: the clock only needs a pulse, and a chatty build would
      // otherwise turn every line into an HTTP request.
      let buffered = "";
      let lastPost = 0;
      const flush = (force = false): void => {
        const now = Date.now();
        if (!force && now - lastPost < 3_000) return;
        lastPost = now;
        const chunk = buffered.slice(-4_000);
        buffered = "";
        void post("/api/local-exec/frames", { id: request.id, chunk });
      };
      const result = await executeLocalAction(request.action, request.payload, (chunk) => {
        buffered += chunk;
        flush();
      });
      await post("/api/local-exec/responses", { id: request.id, result });
    } catch (e) {
      await post("/api/local-exec/responses", relayErrorPayload(request.id, e));
    }
    if (sender && !sender.isDestroyed()) sender.send("studio:local-done", { id: request.id });
  };

  void loop();
}

export function stopLocalExec(): void {
  running = false;
}

/** Tell the control plane this machine is going away, so agents are not offered it. Best effort, bounded. */
let sayGoodbye: (() => Promise<void>) | null = null;
export async function leaveLocalExec(): Promise<void> {
  if (!sayGoodbye) return;
  await Promise.race([sayGoodbye().catch(() => undefined), new Promise<void>((r) => setTimeout(r, 3_000))]);
}
