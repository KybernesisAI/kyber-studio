import type { Step } from "@kybernesis/cards";
import type { ArtifactSummary } from "./artifacts";
import type { Replayed } from "./sessionReplay";
import type { ReplayGone } from "./sessionGone";
import type { QuestionRequest } from "./asks";

/** What a state save did: written, or not and why (KYB-638). */
export type SaveStateResult = { ok: true } | { ok: false; error: string };

/**
 * One of this person's threads, as the control-plane directory knows it.
 *
 * A pointer, not a conversation: the transcript stays on the agent, and this
 * carries only enough to list a thread and open it on a device that has never
 * seen it.
 */
export interface IndexedSession {
  agent: string;
  sessionId: string;
  label?: string | null;
  title?: string | null;
  lastMessageAt?: string | null;
  lastMessagePreview?: string | null;
}

export interface UpdateState {
  status: "idle" | "checking" | "available" | "downloading" | "downloaded" | "error";
  version: string | null;
  percent?: number;
  error?: string;
  /**
   * With `status: "error"`: which thing failed (KYB-606). `check` reads as
   * "cannot check", not as a failed update. Absent means a failed update,
   * which is how KYB-670's "not installed" arrives.
   */
  failure?: "check" | "download" | "install";
}

export interface LocalMcpServer {
  id: string;
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
  enabled: boolean;
}

/**
 * One stored environment value, opened for the edit form (KYB-591).
 *
 * Values reach the renderer sealed, and nothing shows them. This is the one
 * way to see a single value, asked for by pressing its eye, so plaintext only
 * exists in the renderer for the keys a person chose to look at. A value that
 * will not open says why instead: the OS store is shut (`store-unavailable`),
 * or this store did not seal it (`needs-re-entry`). `not-found` covers an id
 * or key that is not stored, which the form never asks for.
 */
export type RevealMcpEnvResult =
  | { ok: true; value: string }
  | { ok: false; reason: "store-unavailable" | "needs-re-entry" | "not-found" };

/** One stored server's agent grant, the `mcp:<id>` record (KYB-706). */
export interface McpServerGrant {
  id: string;
  value: "always" | "ask" | "never";
}

/**
 * What `mcpServerGrants` and `setMcpServerGrant` answer with. The grants come
 * as pairs, one per stored id, because an id is whatever the hand-editable
 * file says and the context bridge drops an own `__proto__` key (KYB-700).
 * `unreadable` is a config that cannot be read; the other two are a set the
 * main process refused, having written nothing.
 */
export type McpServerGrantsResult =
  | { ok: true; grants: McpServerGrant[] }
  | { ok: false; reason: "unreadable" | "unknown-server" | "bad-value" };

/** How a save should behave when the config already on disk cannot be read. */
export interface SaveMcpServersOptions {
  /**
   * `refuse` (the default) writes nothing. `quarantine` renames the damaged
   * file aside and writes the new config — the explicit, user-initiated way
   * out of a config nobody can read.
   *
   * It is in the IPC signature because without it the escape hatch is
   * unreachable BY CONSTRUCTION: `saveServers` takes the option, but no
   * renderer call could carry it, so the only code that could ever recover a
   * damaged config was code that does not run in this app.
   */
  onUnreadableConfig?: "refuse" | "quarantine";
}

/**
 * What `mcpServers` and `saveMcpServers` answer with, as the main process
 * builds it and the panel folds it. It crosses the bridge encoded, as
 * {@link McpServersReply}.
 *
 * Discriminated rather than thrown, because a thrown error does NOT survive
 * this boundary in any useful form. Electron replies to a rejected
 * `ipcMain.handle` with the error's `toString()`, and the renderer throws a
 * fresh plain `Error` built from that string: `instanceof` is gone, `name` is
 * `"Error"`, and any own property — a `code`, a `path` — is gone with it. So
 * the one failure the user can be walked out of would arrive indistinguishable
 * from a disk fault. A value crosses intact; an error does not.
 */
export type McpServersResult =
  | {
      ok: true;
      servers: LocalMcpServer[];
      /**
       * The NAMES of env keys held in memory for this session, by server id
       * (KYB-695): typed while the OS credential store was unavailable, never
       * written to disk, gone when Studio restarts. Never values. A server with
       * nothing held has no entry, and a removed server's entry goes with it.
       */
      heldKeys: Record<string, string[]>;
    }
  | { ok: false; code: "MCP_CONFIG_UNREADABLE"; path: string; server?: UnreadableServer };

/**
 * The server that made `local-mcp.json` unreadable, when one server is the
 * reason, so the panel can say which entry to fix: its environment (KYB-700),
 * or a field of the wrong type (KYB-704). Absent for every other reason a
 * config cannot be read, a missing or non-text `id` among them.
 *
 * It names the server and the field, and never a stored value: an env value
 * is a secret, and `args` routinely carries one too. `index` counts from 0, as
 * the file's `servers` array does. `name` is the server's `name` when that is
 * text and not empty, and otherwise its id. `problem` is:
 *
 *  - `"env-value"` when an env value is not text, a number or true/false;
 *  - `"env"` when the environment itself is not a map of names to values;
 *  - `"name"` when `name` is missing or not text;
 *  - `"command"` when `command` is missing, not text, or only spaces;
 *  - `"args"` when `args` is missing, not an array, or holds something that is
 *    not text;
 *  - `"cwd"` when `cwd` is present and is not text, or is empty (`null`
 *    counts as absent);
 *  - `"enabled"` when `enabled` is present and is not `true` or `false`
 *    (`null` counts as absent).
 *
 * Only the first problem found is named. Servers are checked in order, and
 * within each one env first, then the fields in the order above. Others may
 * remain.
 */
export interface UnreadableServer {
  index: number;
  id: string;
  name: string;
  problem: "env-value" | "env" | "name" | "command" | "args" | "cwd" | "enabled";
}

/**
 * An env map as it crosses the context bridge: `[key, value]` pairs, in the
 * map's own order (KYB-700).
 *
 * Not the map itself, because the copy `contextBridge.exposeInMainWorld` makes
 * omits an own key named `__proto__` from every object it copies, whatever its
 * value, in both directions (measured on Electron 34.5.8). A key that is an
 * array element is never an object key, so it crosses intact. The codec is
 * `src/shared/envPairs.ts`, and each side decodes back to the map.
 */
export type EnvPairs = [key: string, value: string][];

/** `heldKeys` as it crosses the bridge: `[serverId, keyNames]` pairs, for the same reason as {@link EnvPairs}. */
export type HeldKeyPairs = [serverId: string, keys: string[]][];

/** A {@link LocalMcpServer} as it crosses the bridge: the same, with `env` as pairs. */
export interface LocalMcpServerOnWire extends Omit<LocalMcpServer, "env"> {
  env?: EnvPairs;
}

/**
 * {@link McpServersResult} as it crosses the bridge, which is what the
 * `mcpServers` and `saveMcpServers` handlers return. The panel decodes it in
 * `mcpPanel.ts` before folding it, so nothing past that point sees pairs.
 */
export type McpServersReply =
  | { ok: true; servers: LocalMcpServerOnWire[]; heldKeys: HeldKeyPairs }
  | { ok: false; code: "MCP_CONFIG_UNREADABLE"; path: string; server?: UnreadableServer };

/**
 * What `credentialStoreAvailable` answers with (KYB-696): whether the OS
 * credential store can protect a secret, and when it cannot, the description
 * of the state and the remedy, each a full sentence.
 *
 * The main process owns the wording, because only it can tell Linux's
 * `basic_text` from a locked keyring, and the form warning, the note and the
 * eye message render these two strings rather than writing their own. Both are
 * `""` when the store is available. The same three fields every time, and no
 * env data.
 */
export interface CredentialStoreAnswer {
  available: boolean;
  description: string;
  remedy: string;
}

/**
 * The renderer's whole view of the outside world.
 *
 * These types live in `shared`, not `main`, so the dependency points one way:
 * main imports from shared. The reverse makes the renderer's typecheck pull in
 * Electron main-process code, which then fails to compile for the web target.
 */

export interface Session {
  token: string;
  /**
   * The short-TTL policy bundle minted alongside the token. kybernesisAuth
   * needs BOTH: the token says who you are, the bundle says which agents you
   * hold grants for. A request carrying only the token is treated as an
   * agent-to-agent call and refused.
   */
  bundle?: string;
  refreshToken?: string;
  expiresAt: number;
  email?: string;
  orgName?: string;
}

export interface RemoteAgent {
  id: string;
  name: string;
  runtime: string;
  url: string | null;
  accessMode: string;
  audience: string | null;
  /**
   * Whether the control plane holds an address for this agent — NOT whether it
   * answers. Probe with `agentHealth` for the second thing.
   */
  hasUrl?: boolean;
  /** @deprecated Use `hasUrl`. Kept for control planes not yet redeployed. */
  reachable: boolean;
  daemonLabel: string | null;
  /**
   * The agents this one is allowed to call, from the control plane.
   *
   * Governance state, not a claim by the agent about itself: these are the same
   * rows the admin edits, so revoking an edge there empties this here.
   */
  peers?: { id: string; name: string; purpose?: string }[];
  /**
   * How THIS person shows the agent, kept with the account so the phone and
   * the desktop draw the same picture. Null when they have never chosen.
   */
  profile?: AgentProfile | null;
}

/** A room as the control plane holds it: members by registered name. */
export interface RemoteRoom {
  id: string;
  name: string | null;
  members: string[];
  policy: "all" | "lead" | "silent";
  pinned: boolean | null;
  createdAt: string;
  updatedAt: string;
}

export interface AgentProfile {
  displayName: string | null;
  accent: string | null;
  /** A small data URL, or null for the lettered mark. */
  avatar: string | null;
  /** Where it sits in the person's list. Null means never chosen. */
  pinned?: boolean | null;
  hidden?: boolean | null;
  /** Spoken voice for the orb (an OpenAI Live voice name), chosen per agent. */
  voice?: string | null;
  updatedAt: string;
}

// Must match LOCAL_ACTIONS in main/localExec.ts, which is the enforcement side.
// "local-mcp" was missing here, so the renderer's type claimed an action it can
// actually receive was impossible — a lie directly under a permission boundary.
export type LocalAction = "run-command" | "read-file" | "write-file" | "list-directory" | "local-mcp";
export type LocalPermission = "always" | "ask" | "never";

/** One pending request for something on this machine, awaiting the user. */
export interface LocalAsk {
  id: string;
  agent: string;
  action: LocalAction;
  label: string;
  detail: string;
  /**
   * For a path effect (KYB-721): the resolved absolute location Always allow
   * would grant, and whether that is a folder with everything inside it or
   * one file. Absent for `run-command` and `local-mcp`.
   */
  target?: string;
  kind?: "file" | "dir";
}

/** The effects decided per location rather than per effect (KYB-721). Must match PATH_ACTIONS in main/localExec.ts. */
export type LocalPathAction = "read-file" | "write-file" | "list-directory";

/** One standing location grant, as Settings lists it (KYB-721). */
export interface LocalGrantView {
  action: LocalPathAction;
  /** The resolved absolute location. */
  path: string;
  kind: "file" | "dir";
  /** On or inside a protected location, which only a grant naming it reaches. */
  protected: boolean;
}

/**
 * A file the user is handing to the agent.
 *
 * @remarks
 * Bytes travel with the message rather than a path. A path would be smaller,
 * but it would mean the agent reaching into the filesystem to fetch something —
 * which is a different act, governed by local access and its own consent, and
 * not what a person means when they drag a file into a conversation. Attaching
 * is a deliberate handover of this file and nothing else.
 */
export interface Attachment {
  /** What to call it in the conversation and to the model. */
  name: string;
  /** Sniffed from the file, since a model needs it to decode the bytes. */
  mediaType: string;
  /** Kept so the UI can show a size without re-reading the file. */
  size: number;
  bytes: Uint8Array;
}

/** What came of taking delivery of a file. */
export interface DeliveryResult {
  ok: boolean;
  /** Where it ended up, when it was saved. */
  path?: string;
  error?: string;
  /** The user closed the save dialog. Not a failure worth reporting loudly. */
  cancelled?: boolean;
}

/** The agent + live session the voice orb is bridged to. */
export interface VoiceContext {
  agentId: string;
  agentUrl: string;
  agentName: string;
  sessionId?: string;
  /** The spoken voice for this agent (OpenAI Live voice name). */
  voice?: string;
  /** "claude" for an agent on Claude Code, whose voice routes live under /claude/v1. */
  kind?: "eve" | "claude";
}

export type VaultKind = "login" | "card" | "address" | "contact";

export interface VaultItem {
  id: string;
  agentName: string;
  kind: VaultKind;
  label: string;
  origin: string | null;
  summary: Record<string, unknown>;
  updatedAt: string;
}

export type VaultAddInput =
  | { kind: "login"; label: string; origin: string; username: string; password: string }
  | { kind: "card"; label: string; cardholder: string; number: string; expMonth: number; expYear: number; cvc?: string }
  | { kind: "address"; label: string; address: Record<string, string> }
  | { kind: "contact"; label: string; contact: Record<string, string> };

export interface StudioApi {
  session(): Promise<Session | null>;
  signIn(): Promise<{ userCode: string; verificationUri: string }>;
  /** Abandon a sign-in that is still waiting, so a new code can be requested. */
  cancelSignIn(): Promise<void>;
  awaitSignIn(): Promise<Session>;
  signOut(): Promise<void>;
  listAgents(): Promise<RemoteAgent[]>;
  /** This person's rooms, from the account. */
  listRooms(): Promise<RemoteRoom[]>;
  /** Create or update a room on the account; `archived` hides it. */
  saveRoom(input: { id: string; name?: string | null; members?: string[]; policy?: "all" | "lead" | "silent"; pinned?: boolean | null; archived?: boolean }): Promise<void>;
  /** Save how this person shows an agent, for every device they sign in to. Absent leaves a field alone; null clears it. */
  saveAgentProfile(input: { agent: string; displayName?: string | null; accent?: string | null; avatar?: string | null; pinned?: boolean | null; hidden?: boolean | null; voice?: string | null }): Promise<void>;
  send(input: {
    url: string;
    text: string;
    /** Files handed over with this message. */
    attachments?: Attachment[];
    sessionId?: string;
    streamIndex?: number;
    inputResponses?: { requestId: string; optionId?: string; text?: string }[];
    clientContext?: Record<string, unknown>;
    /** Send through the person's thread on the agent (manage 0.30+). */
    thread?: boolean;
    streamId: string;
  }): Promise<{
    reply: string;
    sessionId?: string;
    streamIndex: number;
    askedQuestion: boolean;
  }>;
  /** Whether this build carries the speech model. */
  dictationAvailable(): Promise<boolean>;
  /** Mono 16 kHz PCM in, text out. Runs on this machine; no audio is sent anywhere. */
  transcribe(samples: Float32Array): Promise<{ text?: string; error?: string }>;
  /** Whether a file the agent named is actually on this machine. */
  fileExists(path: string): Promise<boolean>;
  openLocalFile(path: string): Promise<DeliveryResult>;
  revealLocalFile(path: string): Promise<DeliveryResult>;
  /** Ask where to keep a published file, then fetch it there. */
  saveRemoteFile(input: { url: string; suggestedName: string }): Promise<DeliveryResult>;
  /** Fetch a published file to a temporary place and open it. */
  openRemoteFile(input: { url: string; suggestedName: string }): Promise<DeliveryResult>;
  /** Subscribe to streaming deltas. Returns an unsubscribe function. */
  onDelta(handler: (payload: { streamId: string; text: string }) => void): () => void;
  /** Subscribe to "what the agent is doing" updates. null clears the line. */
  provisionLocal(input: { url: string; agent: string }): Promise<{ ok: boolean; error?: string; restarted?: boolean }>;
  /** `null` when the control plane could not be asked or did not answer (KYB-715). */
  localAccess(agent: string): Promise<boolean | null>;
  revokeLocal(agent: string): Promise<boolean>;
  connectors(agent: string): Promise<{
    configured: boolean;
    connectors: {
      slug: string;
      name: string;
      description?: string;
      provider: string;
      /** none | bearer | oauth — whether this server signs people in. */
      authMode?: string;
      /** Added to THIS agent, and waiting on a person to approve it. */
      awaitingSignIn?: boolean;
      /** This agent has this server, whatever state its sign-in is in. */
      present?: boolean;
      scope: string;
      /** The endpoint of a server added by URL, so a card can be changed rather than re-added. */
      url?: string;
      needsAdmin: boolean;
      mark?: string;
      logo?: string;
      connected: boolean;
    }[];
  }>;
  connectService(input: {
    agent: string;
    slug: string;
    /** Names a SECOND account of a service, so its tools can be told apart. */
    label?: string;
  }): Promise<{ ok: boolean; error?: string }>;
  disconnectService(input: {
    /** One account, when the service has more than one connected. */
    account?: string;
    agent: string;
    slug: string;
    shared?: boolean;
  }): Promise<{ ok: boolean; error?: string }>;
  addCustomConnector(input: {
    agent: string;
    name: string;
    url: string;
    token?: string;
    shared?: boolean;
  }): Promise<{ ok: boolean; error?: string; slug?: string; needsSignIn?: boolean }>;
  /** Open the browser to approve a remote MCP server that asks for OAuth. */
  startMcpSignIn(input: {
    slug: string;
    agent: string;
    shared?: boolean;
  }): Promise<{ ok: boolean; error?: string }>;
  connectMcpServer(id: string): Promise<{ ok: boolean; message: string; signInUrl?: string }>;
  testRemoteMcp(slug: string): Promise<{ ok: boolean; tools?: string[]; error?: string }>;
  testMcpServer(id: string): Promise<{
    ok: boolean;
    tools?: string[];
    error?: string;
    signInUrl?: string;
  }>;
  /** The local servers, with `env` and `heldKeys` as pairs: see {@link EnvPairs}. */
  mcpServers(): Promise<McpServersReply>;
  /**
   * Whether the OS credential store can protect a secret, with the words for
   * the case when it cannot: one {@link CredentialStoreAnswer}, carrying no env
   * data (KYB-695, widened by KYB-696). Asked when the local add or edit form
   * opens, never when the panel lists servers, because the first ask can raise
   * the keyring's unlock prompt.
   */
  credentialStoreAvailable(): Promise<CredentialStoreAnswer>;
  revealMcpEnv(id: string, key: string): Promise<RevealMcpEnvResult>;
  /** Whether agents may start and use each stored local server without a card (KYB-706). */
  mcpServerGrants(): Promise<McpServerGrantsResult>;
  /**
   * Set one stored local server's agent grant: Always (no card), Ask (a card
   * each time) or Never (refused with no card). Main refuses an id that is not
   * stored and any other value, and then writes nothing.
   */
  setMcpServerGrant(input: { id: string; value: LocalPermission }): Promise<McpServerGrantsResult>;
  /** Write the local servers, each `env` sent as pairs: see {@link EnvPairs}. */
  saveMcpServers(
    servers: LocalMcpServerOnWire[],
    options?: SaveMcpServersOptions,
  ): Promise<McpServersReply>;
  updaterState(): Promise<UpdateState>;
  updaterCheck(): Promise<{ ok: boolean; error?: string }>;
  updaterDownload(): Promise<{ ok: boolean; error?: string }>;
  updaterInstall(): Promise<void>;
  onUpdater(handler: (state: UpdateState) => void): () => void;
  openExternal(url: string): Promise<void>;
  /** A picture a card shows, fetched from the agent's own origin with the person's token. */
  agentImage(input: { url: string; src: string }): Promise<{ ok: boolean; dataUrl?: string; error?: string }>;
  /** An artifact's content, for the viewer. */
  agentArtifact(input: { url: string; artifactId: string; version?: number }): Promise<{
    ok: boolean;
    content?: string;
    format?: "html" | "markdown";
    version?: number;
    latest?: number;
    error?: string;
  }>;
  /** The artifacts this agent made for the signed-in person, newest first. */
  agentArtifacts(input: { url: string }): Promise<{ ok: boolean; artifacts?: ArtifactSummary[]; error?: string }>;
  cancelTurn(input: { url: string; sessionId: string; turnId?: string }): Promise<string>;
  resetSession(input: {
    url: string;
    sessionId?: string;
  }): Promise<void>;
  onTurn(
    handler: (payload: { streamId: string; sessionId: string; turnId?: string }) => void,
  ): () => void;
  onReset(handler: (payload: { streamId: string }) => void): () => void;
  onActivity(
    handler: (payload: { streamId: string; label: string | null }) => void,
  ): () => void;
  onCursor(handler: (payload: { streamId: string; index: number }) => void): () => void;
  onAuthorization(
    handler: (payload: {
      streamId: string;
      event: {
        name: string;
        description?: string;
        url?: string;
        userCode?: string;
        instructions?: string;
        expiresAt?: string;
        outcome?: string;
      };
    }) => void,
  ): () => void;
  /** One side of an agent-to-agent hop, as it happens. */
  onPeer(
    handler: (payload: {
      streamId: string;
      event: { direction: 'inbound' | 'outbound'; peer: string; text: string };
    }) => void,
  ): () => void;
  /** A tool call in the running turn, with any cards it returned. The whole step each time. */
  onStep(handler: (payload: { streamId: string; step: Step }) => void): () => void;
  onQuestion(
    handler: (payload: {
      streamId: string;
      request: QuestionRequest;
    }) => void,
  ): () => void;
  /**
   * Follow a thread something else is driving. Events arrive on the same
   * channels a turn's do, under this streamId; `onLive` marks the other
   * device's message landing and its turn ending.
   */
  /** A native notification; clicking it brings the window forward and opens the agent. */
  notify(input: { title: string; body: string; agentId: string }): Promise<void>;
  onOpenAgent(handler: (payload: { agentId: string }) => void): () => void;
  /** This desktop is driving this session: the control plane rings no phone for it. */
  claimDriver(sessionId: string): Promise<void>;
  watch(input: { url: string; sessionId: string; streamIndex: number; streamId: string }): Promise<void>;
  unwatch(streamId: string): Promise<void>;
  onLive(handler: (payload: { streamId: string; kind: "received" | "boundary" | "ended" | "gone" | "stranded" }) => void): () => void;
  agentInfo(url: string): Promise<AgentInfo | null>;
  /** Whether the agent itself answers right now. See `agentHealth` in main. */
  agentHealth(url: string): Promise<boolean>;
  /** Whether the agent answers, and whether eve or Claude Code serves it. */
  agentProbe(url: string): Promise<{ live: boolean; kind?: "eve" | "claude" }>;
  /** A call to a Claude Code agent's protocol (see shared/claudeThread.ts), signed in as the person. */
  claude(input: { url: string; path: string; method?: "GET" | "POST"; body?: unknown; timeoutMs?: number }): Promise<{ ok: boolean; status: number; data: unknown }>;

  /** A remote agent wants to do something on this machine. */
  onLocalAsk(handler: (ask: LocalAsk) => void): () => void;
  /** The request finished (or was refused) — dismiss its card. */
  onLocalDone(handler: (payload: { id: string }) => void): () => void;
  localAnswer(input: { id: string; allow: boolean; remember: boolean }): Promise<void>;
  localPermissions(): Promise<Record<LocalAction, LocalPermission>>;
  /** Every location grant for the three path effects (KYB-721). */
  localGrants(): Promise<LocalGrantView[]>;
  /** Revoke one location grant; answers with the grants that remain. */
  revokeLocalGrant(input: { action: LocalPathAction; path: string }): Promise<LocalGrantView[]>;

  /** This person's threads from the control-plane directory, newest first. */
  listSessions(agent?: string): Promise<IndexedSession[]>;
  /** Record or update one thread so the account's other devices can find it. */
  recordSession(entry: {
    agent: string;
    sessionId: string;
    label?: string;
    title?: string;
    lastMessageAt?: number;
    lastMessagePreview?: string;
    archived?: boolean;
  }): Promise<void>;
  /** Rebuild a conversation this device has never seen from the agent's stream. */
  replaySession(input: { url: string; sessionId: string; limit?: number }): Promise<Replayed | ReplayGone | null>;
  loadState<T>(name: string): Promise<T | null>;
  /** Never rejects for a failed write: the result says so, with the reason (KYB-638). */
  saveState(input: { name: string; value: unknown }): Promise<SaveStateResult>;
  /** Native folder picker; null when cancelled. */
  pickFolder(): Promise<string | null>;
  /**
   * One call to the agent's management routes. `timeoutMs` can only shorten
   * the default bound (420 s, sized for installs); reads a person waits on
   * pass less.
   */
  manage(input: { url: string; path: string; body?: unknown; timeoutMs?: number }): Promise<{ ok: boolean; status: number; data: unknown }>;

  /** One agent's vault for this person on the control plane: what it has, never the secrets. */
  vaultList(agent: string): Promise<VaultItem[]>;
  /** Add one item to one agent's vault. The secret goes to the control plane once, over the signed-in session, and is sealed there. */
  vaultAdd(agent: string, input: VaultAddInput): Promise<VaultItem>;
  vaultRemove(agent: string, id: string): Promise<void>;
  /** Rows from a Chrome / Google Password Manager CSV export, into one agent's vault. */
  vaultImport(agent: string, rows: { name?: string; url?: string; username?: string; password?: string }[]): Promise<{ added: number; skipped: string[] }>;
  setLocalPermission(input: {
    action: LocalAction;
    value: LocalPermission;
  }): Promise<Record<LocalAction, LocalPermission>>;

  /** The control plane this app signs in to, and the default it falls back to. */
  controlPlane(): Promise<{ url: string; isDefault: boolean; default: string }>;
  /**
   * Point the app at a different control plane. Null restores the default.
   * The session belongs to the old one, so this signs out.
   */
  setControlPlane(url: string | null): Promise<{ url: string; isDefault: boolean; default: string }>;

  // --- Realtime voice ("orb") ---
  /** Toggle the orb from the composer: open when closed, close when open. */
  toggleOrb(input: VoiceContext): Promise<boolean>;
  /** Close the floating voice orb. */
  closeOrb(): Promise<void>;
  /** Complete the Live WebRTC handshake via the agent's own voice route: offer in, answer out. */
  voiceConnect(input: { sdp: string }): Promise<{ sdp: string }>;
  /** Whether an agent is voice-capable (@kybernesis/voice mounted); null if not. */
  voiceManifest(url: string): Promise<{ enabled: boolean; voice?: string; displayName?: string } | null>;
  /** Move the floating orb window by a screen-space delta (drag-the-orb). */
  moveOrb(delta: { dx: number; dy: number }): void;
  /** Which agent/session the orb is bridged to. */
  voiceContext(): Promise<VoiceContext | null>;
  /** The orb's one tool: run a turn on the bound agent session, get its reply. */
  voiceAsk(input: { text: string }): Promise<{ reply: string; sessionId?: string; askedQuestion: boolean }>;
  /** Agent activity labels, forwarded to the orb while it waits on a turn. */
  onVoiceActivity(handler: (label: string | null) => void): () => void;
}

/**
 * A flat, safe view of what an agent reports at `/eve/v1/info`.
 *
 * eve's own payload nests and groups: tools arrive as
 * { authored, available, framework, … }, skills as { static, dynamic },
 * channels as { authored, available, … }, subagents as { local, total }, and
 * the model under an `agent` object. Consuming that shape directly in five
 * components is how one wrong assumption crashed the window — so it is
 * normalized once, defensively, and the UI only ever sees arrays.
 */
export interface AgentSummary {
  name?: string;
  model?: string;
  schedules: { name: string; cron?: string; hasRun?: boolean; markdown?: string }[];
  connections: { name: string; description?: string }[];
  channels: { name: string; urlPath?: string; /** Set for a surface beside the agent, which has a heartbeat; absent for an eve route. */ live?: boolean }[];
  skills: { name: string; description?: string }[];
  tools: { name: string; description?: string }[];
  subagents: { name: string; description?: string }[];
}

/** Raw payload, deliberately loose: a remote agent may run a different eve. */
export type AgentInfo = Record<string, unknown>;
