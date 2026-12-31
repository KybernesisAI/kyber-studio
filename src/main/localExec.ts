import { callServer, listServers } from "./localMcp";
import { writeAtomic } from "./atomicWrite";
import { spawn } from "node:child_process";
import { killTree, shellInvocation } from "./platformShell";
import { type Stats, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { hostname, platform } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  type AncestorIdentities,
  type GrantKind,
  type PathGrant,
  ancestorIdentities,
  coveredByAny,
  covers,
  fileIdentity,
  inNeverGrantable,
  isMissing,
  resolveAtCallTime,
  withIdentities,
  withinProtected,
} from "./pathScope";
import { type ProtectedPath, pathPlatform, protectedPaths } from "./protectedPaths";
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
 * For the three effects that name a location (`PATH_ACTIONS`), a standing
 * approval is a GRANT on one resolved location, not on the effect (KYB-721):
 * a folder and everything beneath it except protected locations, or one file.
 * See `authorizeRequest`, ./pathScope and ./protectedPaths.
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

/**
 * The effects whose every operation names a filesystem location in
 * `payload.path`. Each is decided per location by grants (KYB-721), and has
 * no effect-wide Always: its row is Ask or Never.
 */
export const PATH_ACTIONS = ["read-file", "write-file", "list-directory"] as const;
export type PathAction = (typeof PATH_ACTIONS)[number];

export function isPathAction(value: unknown): value is PathAction {
  return typeof value === "string" && (PATH_ACTIONS as readonly string[]).includes(value);
}

/** One standing approval: an effect on a resolved location (KYB-721). */
export interface LocalGrant extends PathGrant {
  action: PathAction;
}

export function readPermissions(): Record<LocalAction, LocalPermission> {
  const base = Object.fromEntries(LOCAL_ACTIONS.map((a) => [a, DEFAULT_PERMISSION])) as Record<
    LocalAction,
    LocalPermission
  >;
  const raw = readRaw();
  for (const a of LOCAL_ACTIONS) {
    const v = raw[a];
    if (v === "always" || v === "ask" || v === "never") base[a] = v;
  }
  // KYB-721, decision 2: an effect-wide Always for a path effect is the
  // untargeted grant that authorises nothing now. It reads as Ask, and the
  // file is rewritten so Settings and the file agree.
  const legacy = PATH_ACTIONS.filter((a) => base[a] === "always");
  if (legacy.length) {
    for (const a of legacy) base[a] = "ask";
    const next: Record<string, unknown> = { ...raw };
    for (const a of legacy) next[a] = "ask";
    try {
      writeAtomic(permsPath(), JSON.stringify(next, null, 2), { mode: 0o600 });
    } catch (error) {
      // Still Ask for this read; the next read tries the rewrite again.
      console.error(`[local] could not rewrite a legacy always: ${error instanceof Error ? error.message : String(error)}`);
    }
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
  // KYB-721: a path effect has no effect-wide Always. Its standing approvals
  // are grants on locations, made from a card that named one (`addGrant`).
  if (isPathAction(action) && value === "always") {
    throw new Error(`Refused: ${action} has no effect-wide Always; approve a location on its card instead.`);
  }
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
function readRaw(): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(permsPath(), "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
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

// ── location grants (KYB-721) ───────────────────────────────────────────────

/**
 * The protected locations on this machine now, from this machine's folders.
 *
 * Each is listed as built and as resolved (`resolveAtCallTime`), because a
 * target is compared in its resolved form: if `~/.ssh` is a link into
 * `~/dotfiles`, the key a request reaches resolves under `~/dotfiles`, and
 * only the resolved entry catches it.
 *
 * Each existing entry also carries its file identity (`fileIdentity`), and
 * each missing one its nearest existing ancestor's, so a target reached by a
 * spelling `realpath` does not merge (a macOS firmlink, a Windows UNC path) is
 * still recognised (`withinProtected` in ./pathScope).
 */
export function protectedNow(): ProtectedPath[] {
  const home = app.getPath("home");
  const list = protectedPaths(process.platform, {
    home,
    appData: app.getPath("appData"),
    // Electron has no name for it; Windows always sets the variable.
    localAppData: process.env.LOCALAPPDATA || join(home, "AppData", "Local"),
    userData: app.getPath("userData"),
  });
  const out: ProtectedPath[] = [];
  for (const entry of withIdentities(list, fileIdentity, process.platform)) {
    out.push(entry);
    try {
      const resolved = resolveAtCallTime(entry.path);
      if (resolved !== entry.path) out.push({ ...entry, path: resolved });
    } catch {
      /* the built form still stands */
    }
  }
  return out;
}

/** A fresh, memoised identity lookup for one decision or one walk (`ancestorIdentities` in ./pathScope). */
function identitiesNow(platform: string): AncestorIdentities {
  return ancestorIdentities(fileIdentity, platform);
}

function isGrant(value: unknown): value is LocalGrant {
  if (!value || typeof value !== "object") return false;
  const g = value as Record<string, unknown>;
  return (
    isPathAction(g.action) &&
    typeof g.path === "string" &&
    g.path !== "" &&
    isAbsolute(g.path) &&
    (g.kind === "file" || g.kind === "dir")
  );
}

/**
 * Every stored location grant. Anything malformed is skipped, never widened:
 * an entry with no path, a relative path or an unknown kind authorises nothing.
 */
export function readGrants(): LocalGrant[] {
  const stored = readRaw().grants;
  if (!Array.isArray(stored)) return [];
  return stored.filter(isGrant).map(({ action, path, kind }) => ({ action, path, kind }));
}

function writeGrants(grants: readonly LocalGrant[]): void {
  writeAtomic(permsPath(), JSON.stringify({ ...readRaw(), grants }, null, 2), { mode: 0o600 });
}

/**
 * Record Always allow on a location for one effect.
 *
 * `path` must be the resolved absolute target the card named. A card that
 * named no target cannot produce a grant (lane G.5), and nothing inside
 * Studio's configuration folder is grantable, by name or otherwise; both are
 * refused here as well as before any card, so no caller can get around it.
 *
 * Granting a folder replaces the grants of the same effect it now covers,
 * which never includes a grant on a protected location the folder is not
 * itself inside (`covers` does not reach one), so those are kept.
 */
export function addGrant(action: PathAction, path: string, kind: GrantKind): void {
  if (!isPathAction(action)) throw new Error("Refused: not a path effect.");
  if (typeof path !== "string" || path === "" || !isAbsolute(path)) {
    throw new Error("Refused: a grant needs a resolved location.");
  }
  if (kind !== "file" && kind !== "dir") throw new Error("Refused: a grant is on a file or a folder.");
  const platform = process.platform;
  const protectedList = protectedNow();
  const ids = identitiesNow(platform);
  if (inNeverGrantable(path, protectedList, platform, ids)) {
    throw new Error("Refused: Studio's own settings are never granted.");
  }
  const grant: LocalGrant = { action, path, kind };
  const kept = readGrants().filter((g) => {
    if (g.action !== action) return true;
    if (g.path === path && g.kind === kind) return false;
    return !(kind === "dir" && covers(grant, g.path, protectedList, platform, ids));
  });
  writeGrants([...kept, grant]);
}

/** Remove one grant. Takes effect on the next request, which re-reads the file. */
export function revokeGrant(action: string, path: string): void {
  const grants = readGrants();
  const kept = grants.filter((g) => !(g.action === action && g.path === path));
  if (kept.length !== grants.length) writeGrants(kept);
}

/** Whether a stored grant is on or inside a protected location, for Settings to say so. */
export function grantIsProtected(grant: PathGrant): boolean {
  const platform = process.platform;
  const ids = identitiesNow(platform);
  return protectedNow().some((p) => withinProtected(grant.path, p, platform, ids));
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
 * What one request was authorised to touch, for the executors (KYB-721).
 *
 * `target` is the resolved location the decision was made on, and the
 * executor acts on that rather than resolving the agent's path again. A walk
 * (`listLocalDir`, `searchLocal`) enters only what `grants` cover: the grants
 * of this effect that were standing when the request was decided, plus, for a
 * card answered Allow, the target itself.
 */
export interface PathScope {
  action: PathAction;
  target: string;
  kind: GrantKind;
  grants: PathGrant[];
  protectedList: ProtectedPath[];
  platform: string;
  /** The identity lookup the decision used, kept for the walk so each folder is looked up once. */
  ids: AncestorIdentities;
}

/** The outcome of deciding one request: run it (within a scope, for a path effect), refuse it, or answer it as an error. */
export type Authorization =
  | { outcome: "allow"; scope?: PathScope }
  | { outcome: "deny" }
  | { outcome: "error"; message: string };

type LocalRequest = { id: string; agent: string; action: LocalAction; payload: Record<string, unknown> };

/**
 * How an operation is named in an error sent to the agent: the effect, and the
 * op where one effect has two (`read-file (search)`, `write-file (edit)`).
 */
function operationName(action: LocalAction, payload: Record<string, unknown> | undefined): string {
  const op = payload?.op;
  return action === "read-file" && op === "search"
    ? "read-file (search)"
    : action === "write-file" && op === "edit"
      ? "write-file (edit)"
      : action;
}

/**
 * Why a request inside Studio's own configuration folder is refused (lane I.2).
 *
 * An error, not a refusal by the person: nobody was asked, and nobody can say
 * yes, since the folder holds the record of what agents may do. Names no
 * location, as it goes to a remote agent as it stands (`relayErrorPayload`).
 */
export function configRefusal(action: LocalAction, payload: Record<string, unknown> | undefined): string {
  return `${operationName(action, payload)} refused: that location holds Studio's own settings, which agents can never reach.`;
}

/**
 * Whether a target is a folder or a file, for the grant a card would make.
 * A location that does not exist yet is what the request would make of it: a
 * folder to list or search, otherwise a file to read or create.
 */
function kindOf(action: PathAction, payload: Record<string, unknown>, target: string): GrantKind {
  try {
    return statSync(target).isDirectory() ? "dir" : "file";
  } catch {
    return action === "list-directory" || (action === "read-file" && payload.op === "search") ? "dir" : "file";
  }
}

/**
 * Decide one request for a path effect (KYB-721, lanes G and I).
 *
 * In order: a request naming no location is an error (lane G.5, independent
 * of the relay's own check); a target inside Studio's configuration folder is
 * an error, whatever the grants or the row say (lane I.2); the row at Never
 * refuses; a grant of this effect covering the resolved target allows with no
 * card; otherwise the card. The target is resolved here, on every request
 * (`resolveAtCallTime`), so a link made after a grant is judged by where it
 * points now.
 *
 * On the card: Always allow records a grant on the resolved target, Allow once
 * serves this request only, and Never is effect-wide, as the card says
 * (decision 3).
 */
async function authorizePath(sender: WebContents | null, request: LocalRequest & { action: PathAction }): Promise<Authorization> {
  const { action, payload } = request;
  const missing = missingPathRefusal(action, payload);
  if (missing) return { outcome: "error", message: missing };
  const platform = process.platform;
  const protectedList = protectedNow();
  const ids = identitiesNow(platform);
  let target: string;
  try {
    target = resolveAtCallTime(String(payload.path));
  } catch (error) {
    // A link loop, or a location the process may not look at (on macOS, TCC):
    // no location to decide on, so nothing to ask about.
    const reason = osRefusal(error, platform);
    return {
      outcome: "error",
      message: `${operationName(action, payload)} failed: ${reason instanceof Error ? reason.message : String(reason)}`,
    };
  }
  if (inNeverGrantable(target, protectedList, platform, ids)) {
    return { outcome: "error", message: configRefusal(action, payload) };
  }
  if (readPermissions()[action] === "never") return { outcome: "deny" };
  const kind = kindOf(action, payload, target);
  const grants: PathGrant[] = readGrants()
    .filter((g) => g.action === action)
    .map(({ path, kind }) => ({ path, kind }));
  const scope = (extra: PathGrant[] = []): PathScope => ({
    action,
    target,
    kind,
    grants: [...grants, ...extra],
    protectedList,
    platform,
    ids,
  });
  if (coveredByAny(grants, target, protectedList, platform, ids)) return { outcome: "allow", scope: scope() };

  if (!sender || sender.isDestroyed()) return { outcome: "deny" };
  sender.send("studio:local-ask", {
    id: request.id,
    agent: request.agent,
    action,
    label: actionLabel(action),
    detail: describe(action, payload),
    target,
    kind,
  });
  const decision = await waitForAnswer(request.id);
  if (decision.remember) {
    rememberDecision(() => {
      if (decision.allow) addGrant(action, target, kind);
      else setPermission(action, "never");
    });
  }
  if (!decision.allow) return { outcome: "deny" };
  // Served within the target itself whether or not the grant was saved.
  return { outcome: "allow", scope: scope([{ path: target, kind }]) };
}

/** The person's answer to the card for `id`, or a refusal after two minutes unanswered. */
function waitForAnswer(id: string): Promise<{ allow: boolean; remember: boolean }> {
  return new Promise<{ allow: boolean; remember: boolean }>((res) => {
    // An unanswered card must not hold the agent forever. Two minutes matches
    // the relay's own patience, after which it reports a timeout the user can act on.
    // The timer is kept on the entry and cleared when answered: left running, it
    // outlived its own card and could auto-deny a LATER ask that reused the id.
    const timer = setTimeout(() => {
      if (asks.has(id)) {
        asks.delete(id);
        res({ allow: false, remember: false });
      }
    }, 120_000);
    asks.set(id, { resolve: res, timer });
  });
}

/**
 * Decide one request: what it may touch, a refusal, or an error.
 *
 * The three path effects are decided per location (`authorizePath`);
 * `run-command` and `local-mcp` by their standing setting or a card, as
 * before KYB-721.
 */
export async function authorizeRequest(sender: WebContents | null, request: LocalRequest): Promise<Authorization> {
  if (isPathAction(request.action)) {
    return authorizePath(sender, request as LocalRequest & { action: PathAction });
  }
  // KYB-722. Checked here as well as in the relay handler, as KYB-720's
  // refusal is in `authorizePath`, so no caller draws a card for it.
  const malformed = commandRefusal(request.action, request.payload);
  if (malformed) return { outcome: "error", message: malformed };
  return (await authorizeEffect(sender, request)) ? { outcome: "allow" } : { outcome: "deny" };
}

/**
 * Decide whether one request may run: a standing setting, or a card the person answers.
 *
 * Exported so a test can drive the real card flow end to end — including a
 * remembered answer whose save fails (KYB-621) — without standing up the relay.
 * A path effect's error (`authorizeRequest`) is not an allow, so it is false here.
 */
export async function authorize(sender: WebContents | null, request: LocalRequest): Promise<boolean> {
  return (await authorizeRequest(sender, request)).outcome === "allow";
}

/** `run-command` and `local-mcp`: a standing setting, or a card. Unchanged by KYB-721. */
async function authorizeEffect(sender: WebContents | null, request: LocalRequest): Promise<boolean> {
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

  const decision = await waitForAnswer(request.id);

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
      // KYB-722. Always the directory, and the same one `runCommand` is given:
      // with no `cwd` that is the home directory, which the card used to omit.
      return `${String(payload.command ?? "")}  ·  in ${commandDirectory(payload)}`;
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
  // KYB-722. The directory the card named. `commandRefusal` has already turned
  // away one that is not an existing folder, so there is no fallback here: a
  // fallback is how a command ran in the home directory after a card naming
  // somewhere else.
  const cwd = commandDirectory(payload);
  // What the reply reports is unchanged by KYB-722: the `cwd` the agent sent,
  // or the home directory when it sent none. Whether it should report the
  // resolved one is lane C of KYB-596, which owns what replies disclose.
  const reportedCwd = payload.cwd ? String(payload.cwd) : app.getPath("home");
  const timeoutMs = Number(payload.timeoutMs ?? 120_000);

  return new Promise((res) => {
    // A login shell so the user's own PATH and toolchains are present — an agent
    // told "run npm test" should get the npm the user has, not a bare PATH.
    // On Windows there is no profile to source and no `-lc`; see ./platformShell
    // for what replaces this and why `shell: true` is not it.
    const invocation = shellInvocation(command);
    const child = spawn(invocation.file, invocation.args, {
      cwd,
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
      res({ exitCode: code, stdout, stderr, cwd: reportedCwd });
    });
  });
}

/**
 * How a path the executors reached is reported back to the agent.
 *
 * The executors act on `scope.target`, the path resolved at call time with
 * links followed, because that is what the grant was checked against. What
 * they report stays in the agent's own terms: the path it sent, made absolute
 * as it was before KYB-721, with anything reached beneath it joined on. So a
 * request through a link inside a grant is answered with paths under the link,
 * not with where the link points, which the agent never sent (what a response
 * may echo at all is lane C on KYB-596, not this ticket).
 */
function reportedAs(payload: Record<string, unknown>, scope: PathScope): (reached: string) => string {
  const sent = resolve(String(payload.path ?? ""));
  return (reached) => {
    const rest = relative(scope.target, reached);
    return rest === "" ? sent : join(sent, rest);
  };
}

/**
 * `statSync`, or null when the location does not exist (`ENOENT`, `ENOTDIR`).
 * Any other error is thrown, so a refusal (on macOS, TCC's `EPERM`) reaches
 * `osRefusal` instead of reading as "No such file". `existsSync` answered
 * false for both, which told the agent a refused file was not there.
 */
function statOrNull(path: string): Stats | null {
  try {
    return statSync(path);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

/**
 * Folders a walk could not read because macOS refused them (TCC), for the
 * reply. Elsewhere, and for other errors, each walk keeps its own behaviour.
 */
interface Refusals {
  /** Whether `error`, from reading the folder, is a TCC refusal to report rather than a failure. */
  isRefusal(error: unknown): boolean;
  add(reported: string): void;
  /** `refused` and the sentence saying why, or nothing when no folder was refused. */
  reply(): { refused?: string[]; refusedBecause?: string };
}

function refusals(scope: PathScope): Refusals {
  const refused: string[] = [];
  return {
    isRefusal: (error) => osRefusal(error, scope.platform) !== error,
    add: (reported) => {
      refused.push(reported);
    },
    reply: () => (refused.length ? { refused, refusedBecause: MACOS_REFUSAL } : {}),
  };
}

function readLocalFile(payload: Record<string, unknown>, scope: PathScope): unknown {
  const real = scope.target;
  const path = reportedAs(payload, scope)(real);
  const maxBytes = Number(payload.maxBytes ?? 500_000);
  const stat = statOrNull(real);
  if (!stat) throw new Error(`No such file: ${path}`);
  if (stat.isDirectory()) throw new Error(`${path} is a directory — use local_list.`);
  const buf = readFileSync(real);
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
function editLocalFile(payload: Record<string, unknown>, scope: PathScope): unknown {
  const real = scope.target;
  const path = reportedAs(payload, scope)(real);
  const oldString = String(payload.oldString ?? "");
  const newString = String(payload.newString ?? "");
  const replaceAll = Boolean(payload.replaceAll);

  if (!statOrNull(real)) throw new Error(`No such file: ${path}`);
  if (!oldString) throw new Error("oldString is required — use local_write to create a file.");

  const before = readFileSync(real, "utf8");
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
  writeFileSync(real, after, "utf8");
  return { path, replaced: replaceAll ? occurrences : 1, bytes: Buffer.byteLength(after) };
}

/**
 * Whether a walk may enter (or read) the location `real`, already resolved:
 * only what the authorising scope covers (KYB-721, lane G.4). A protected
 * folder inside a granted one is not covered unless a grant names it, and a
 * link is entered only where it resolves to somewhere covered.
 */
function walkMayEnter(scope: PathScope, real: string): boolean {
  return coveredByAny(scope.grants, real, scope.protectedList, scope.platform, scope.ids);
}

/**
 * One entry a walk reached, by `lstat`, so a symbolic link is seen as a link
 * and not silently followed. For a link, `real` is where it resolves now, or
 * null when it cannot be resolved (dangling, or a loop).
 */
function walkEntry(display: string, realParent: string, name: string):
  | { link: false; real: string; st: Stats }
  | { link: true; real: string | null; st: Stats | null }
  | null {
  let lst;
  try {
    lst = lstatSync(display);
  } catch {
    return null;
  }
  if (!lst.isSymbolicLink()) return { link: false, real: join(realParent, name), st: lst };
  try {
    return { link: true, real: realpathSync.native(display), st: statSync(display) };
  } catch {
    return { link: true, real: null, st: null };
  }
}

/**
 * Search file contents under a directory. Declares the read-file effect.
 *
 * Walks inside the scope only (`walkMayEnter`): before KYB-721 it walked with
 * `statSync`, which follows links, and read every file it reached, so a
 * search under a home-folder grant returned lines from `~/.ssh`, and a link
 * inside the folder carried it anywhere on the machine. Each folder is
 * entered once, by its resolved path, so a link back to an ancestor cannot
 * loop.
 *
 * The root is read without a guard, so an error reading it (on macOS, TCC's
 * refusal of `~/Documents`) answers the request instead of an empty success.
 * Deeper, a folder macOS refuses is named in `refused` and the walk goes on;
 * any other folder that cannot be read is skipped, as before.
 */
function searchLocal(payload: Record<string, unknown>, scope: PathScope): unknown {
  const root = scope.target;
  const shown = reportedAs(payload, scope);
  const pattern = String(payload.pattern ?? "");
  const glob = payload.glob ? String(payload.glob) : null;
  const maxResults = Math.min(Number(payload.maxResults ?? 60), 200);
  if (!pattern) throw new Error("pattern is required");
  if (!statOrNull(root)) throw new Error(`No such directory: ${shown(root)}`);

  let re: RegExp;
  try {
    re = new RegExp(pattern, "i");
  } catch {
    throw new Error(`Not a valid regular expression: ${pattern}`);
  }

  const skip = new Set([".git", "node_modules", ".next", "dist", "out", "build", ".cache"]);
  const hits: { path: string; line: number; text: string }[] = [];
  const visited = new Set<string>();
  const refused = refusals(scope);

  const walk = (dir: string, realDir: string): void => {
    if (hits.length >= maxResults) return;
    if (visited.has(realDir)) return;
    visited.add(realDir);
    let names: string[];
    if (realDir === root) {
      names = readdirSync(dir);
    } else {
      try {
        names = readdirSync(dir);
      } catch (error) {
        if (refused.isRefusal(error)) refused.add(shown(dir));
        return;
      }
    }
    for (const name of names) {
      if (hits.length >= maxResults) return;
      if (skip.has(name)) continue;
      const full = join(dir, name);
      const entry = walkEntry(full, realDir, name);
      if (!entry || !entry.st || !entry.real) continue;
      if (!walkMayEnter(scope, entry.real)) continue;
      const st = entry.st;
      if (st.isDirectory()) {
        walk(full, entry.real);
        continue;
      }
      if (glob && !name.endsWith(glob.replace(/^\*/, ""))) continue;
      // Skip anything large or binary rather than streaming megabytes back.
      if (st.size > 2_000_000) continue;
      let text: string;
      try {
        text = readFileSync(entry.real, "utf8");
      } catch {
        continue;
      }
      if (text.includes("\u0000")) continue;
      const lines = text.split("\n");
      for (let i = 0; i < lines.length && hits.length < maxResults; i++) {
        const line = lines[i] ?? "";
        if (re.test(line)) hits.push({ path: shown(full), line: i + 1, text: line.trim().slice(0, 240) });
      }
    }
  };
  walk(root, root);
  return {
    root: shown(root),
    pattern,
    count: hits.length,
    truncated: hits.length >= maxResults,
    hits,
    ...refused.reply(),
  };
}

function writeLocalFile(payload: Record<string, unknown>, scope: PathScope): unknown {
  const real = scope.target;
  const path = reportedAs(payload, scope)(real);
  const content = String(payload.content ?? "");
  mkdirSync(dirname(real), { recursive: true });
  const existed = statOrNull(real) !== null;
  writeFileSync(real, content, "utf8");
  return { path, bytes: Buffer.byteLength(content), created: !existed };
}

/**
 * List a folder, to `depth` levels. Declares the list-directory effect.
 *
 * Inside the scope only, as `searchLocal`: a link is listed as a link and
 * followed only where it resolves to somewhere covered, and a protected
 * folder is listed by name but not entered unless a grant names it.
 *
 * A folder that cannot be read fails the list, as it always has, except one
 * below the root that macOS refuses (TCC): that is named in `refused` and the
 * rest is still listed.
 */
function listLocalDir(payload: Record<string, unknown>, scope: PathScope): unknown {
  const root = scope.target;
  const shown = reportedAs(payload, scope);
  const depth = Math.min(Number(payload.depth ?? 1), 3);
  if (!statOrNull(root)) throw new Error(`No such directory: ${shown(root)}`);

  // Directories an agent almost never wants and which would swamp the reply.
  const skip = new Set([".git", "node_modules", ".next", "dist", "out", ".DS_Store"]);
  const entries: { path: string; type: "file" | "dir" | "symlink"; bytes?: number }[] = [];
  const refused = refusals(scope);

  const walk = (dir: string, realDir: string, level: number): void => {
    if (level > depth || entries.length > 800) return;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch (error) {
      if (level === 1 || !refused.isRefusal(error)) throw error;
      refused.add(shown(dir));
      return;
    }
    for (const name of names) {
      if (skip.has(name)) continue;
      const full = join(dir, name);
      const entry = walkEntry(full, realDir, name);
      if (!entry) continue;
      if (entry.link && (!entry.real || !entry.st || !walkMayEnter(scope, entry.real))) {
        // Named, not followed: where it points is outside what was granted.
        entries.push({ path: shown(full), type: "symlink" });
        continue;
      }
      const st = entry.st!;
      const real = entry.real!;
      if (st.isDirectory()) {
        entries.push({ path: shown(full), type: "dir" });
        if (walkMayEnter(scope, real)) walk(full, real, level + 1);
      } else {
        entries.push({ path: shown(full), type: "file", bytes: st.size });
      }
    }
  };
  walk(root, root, 1);
  return { root: shown(root), count: entries.length, entries, ...refused.reply() };
}

/**
 * What macOS says when it, not Studio, refuses a location (lane I.5).
 *
 * TCC gates `~/Documents`, `~/Desktop`, `~/Downloads` and more for the Studio
 * application, separately from any Studio grant, and its refusal surfaces as
 * `EPERM`. Relayed as an error, never as `denied`, which would tell the agent
 * the person said no.
 */
export const MACOS_REFUSAL =
  "macOS refused Studio access to this location. This is the operating system's refusal, not the person's: " +
  "to allow it, open System Settings > Privacy & Security > Files and Folders (or Full Disk Access) and turn on KYBER Studio.";

/**
 * An error from the filesystem as the agent should hear it: on macOS an
 * `EPERM` is TCC's refusal (`MACOS_REFUSAL`), and anything else is passed on
 * unchanged. `EACCES` is ordinary file permissions, not TCC, and stays as it is.
 */
export function osRefusal(error: unknown, platform: string = process.platform): unknown {
  const code = (error as { code?: unknown } | null)?.code;
  if (pathPlatform(platform) === "darwin" && code === "EPERM") return new Error(MACOS_REFUSAL);
  return error;
}

/**
 * The scope for a direct call to `executeLocalAction` with none: the target
 * itself, as Allow once would serve it, refused inside Studio's configuration
 * folder as `authorizeRequest` refuses it.
 */
function onceScope(action: PathAction, payload: Record<string, unknown>): PathScope {
  const platform = process.platform;
  const protectedList = protectedNow();
  const ids = identitiesNow(platform);
  const target = resolveAtCallTime(String(payload.path));
  if (inNeverGrantable(target, protectedList, platform, ids)) throw new Error(configRefusal(action, payload));
  const kind = kindOf(action, payload, target);
  return { action, target, kind, grants: [{ path: target, kind }], protectedList, platform, ids };
}

/**
 * Why a request that names no location is refused, or `null` when it names one.
 *
 * @remarks
 * KYB-720. Every path-taking request is turned into a location with
 * `resolveAtCallTime(String(payload.path))`, which starts from `path.resolve`,
 * and `resolve("")` is `process.cwd()`.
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
  if (!isPathAction(action)) return null;
  // The same expression the executors resolve, so nothing that coerces to ""
  // (an array such as `[]`, say) passes here and then resolves to the cwd.
  if (String(payload?.path ?? "") !== "") return null;
  return `${operationName(action, payload)} needs a path; an empty path is not accepted.`;
}

/**
 * The directory a `run-command` runs in, absolute.
 *
 * @remarks
 * KYB-722. The one place it is decided, so the consent card (`describe`) and
 * `spawn` (`runCommand`) cannot name different directories. With no `cwd`, or
 * an empty one, it is the home directory, as before. A relative `cwd` is
 * resolved against Studio's working directory, which is where `spawn` resolved
 * it before; whether a relative `cwd` is accepted at all is lane K of KYB-596.
 */
export function commandDirectory(payload: Record<string, unknown> | undefined): string {
  return payload?.cwd ? resolve(String(payload.cwd)) : app.getPath("home");
}

/**
 * Why a `run-command` request is refused before consent, or `null`.
 *
 * @remarks
 * KYB-722. Two requests no card can describe honestly:
 *
 * - An empty, absent or whitespace-only `command`, which drew a card with no
 *   detail at all.
 * - A `cwd` that is not an existing folder. One that did not exist drew a card
 *   naming it and then ran the command in the home directory; one naming a
 *   file drew a card calling it a folder and then failed at `spawn`
 *   (`existsSync` is true for a file). `statSync` follows links, so a link to
 *   a folder is accepted.
 *
 * Checked where the relay receives a request, in `authorizeRequest`, and at the
 * top of `executeLocalAction`, as `missingPathRefusal` is. The message names
 * the field and never the location: it is sent to a remote agent as it stands
 * (see `relayErrorPayload`).
 */
export function commandRefusal(action: LocalAction, payload: Record<string, unknown> | undefined): string | null {
  if (action !== "run-command") return null;
  if (String(payload?.command ?? "").trim() === "") {
    return "run-command needs a command; an empty command is not accepted.";
  }
  if (!payload?.cwd) return null;
  let stats: Stats | null;
  try {
    stats = statSync(commandDirectory(payload));
  } catch {
    stats = null;
  }
  if (!stats?.isDirectory()) {
    return "run-command needs a cwd that is an existing folder; the cwd it was sent is not one.";
  }
  return null;
}

/** Every refusal of a malformed request, made before consent: KYB-720's and KYB-722's. */
export function malformedRequestRefusal(action: LocalAction, payload: Record<string, unknown> | undefined): string | null {
  return missingPathRefusal(action, payload) ?? commandRefusal(action, payload);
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
  scope?: PathScope,
): Promise<unknown> {
  // KYB-720. Before anything reaches the filesystem: an empty path would
  // resolve to Studio's own working directory. KYB-722: and before anything is
  // spawned, a command that is empty or a `cwd` that is not a folder.
  const refusal = malformedRequestRefusal(action, payload);
  if (refusal) throw new Error(refusal);
  // `op` narrows WHAT runs; `action` decides what the user consented to. Editing
  // and writing share the write-file effect on purpose — same consequence for
  // the user's files, so the same consent.
  const op = typeof payload.op === "string" ? payload.op : null;
  if (isPathAction(action)) {
    // KYB-721. The location the decision was made on, and the walk's bounds,
    // come from the authorisation; a direct caller with none is held to the
    // target itself, as Allow once would be.
    const s = scope && scope.action === action ? scope : onceScope(action, payload);
    try {
      switch (action) {
        case "read-file":
          return op === "search" ? searchLocal(payload, s) : readLocalFile(payload, s);
        case "write-file":
          return op === "edit" ? editLocalFile(payload, s) : writeLocalFile(payload, s);
        case "list-directory":
          return listLocalDir(payload, s);
      }
    } catch (error) {
      throw osRefusal(error);
    }
  }
  switch (action) {
    case "run-command":
      return runCommand(payload, onFrame);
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
    // KYB-722 adds a command that is empty, or a `cwd` that is not a folder.
    const refusal = malformedRequestRefusal(request.action, request.payload);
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
    const decision: Authorization = refusedByLocalServicesRow(request.action)
      ? { outcome: "deny" }
      : isDiscovery
        ? { outcome: "allow" }
        : await authorizeRequest(sender, request);
    // KYB-721. A request nobody may approve (inside Studio's own settings) is
    // answered as an error, as KYB-720's refusal is: not a card, not `denied`.
    if (decision.outcome === "error") {
      await post("/api/local-exec/responses", { id: request.id, error: decision.message });
      if (sender && !sender.isDestroyed()) sender.send("studio:local-done", { id: request.id });
      return;
    }
    if (decision.outcome !== "allow") {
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
      const result = await executeLocalAction(
        request.action,
        request.payload,
        (chunk) => {
          buffered += chunk;
          flush();
        },
        decision.scope,
      );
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
