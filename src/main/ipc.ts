import { agentProbe, type ClaudeCallInput, claudeCall } from "./claudeAgent";
import { BrowserWindow, Notification, ipcMain, safeStorage, shell, type WebContents } from "electron";
import type { Attachment } from "../shared/ipc";
import type {
  CredentialStoreAnswer,
  LocalGrantView,
  McpServerGrantsResult,
  McpServersResult,
  RevealMcpEnvResult,
  SaveMcpServersOptions,
} from "../shared/ipc";
import type { VoiceContext } from "../shared/ipc";
import { replyToWire, serversFromWire } from "../shared/envPairs";
import { closeOrbWindow, createLiveSession, moveOrbWindow, toggleOrbWindow, voiceAsk, voiceContext } from "./voice";
import { loadState, pickFolder, saveState } from "./store";
import { dictationAvailable, transcribe } from "./dictation";
import {
  localFileExists,
  openLocalFile,
  openRemoteFile,
  revealLocalFile,
  saveRemoteFile,
} from "./deliveredFile";
import { listSessions, recordSession, replaySession } from "./sessionIndex";
import { credentialStoreAnswer } from "./credentialStorage";
import { agentArtifact, agentImage } from "./agentContent";
import { agentArtifacts } from "./agentArtifacts";
import {
  ConfigUnreadableError,
  type LocalMcpServer,
  authenticate,
  heldKeyNames,
  listServers,
  readServerList,
  revealEnvValue,
  saveServers,
  testServer,
} from "./localMcp";
import {
  type LocalAction,
  type LocalPermission,
  answerAsk,
  clearServerPermissions,
  grantIsProtected,
  isLocalAction,
  isLocalPermission,
  isPathAction,
  readGrants,
  readPermissions,
  revokeGrant,
  serverPermission,
  setLocalServicesPermission,
  setPermission,
  setServerPermission,
} from "./localExec";
import {
  type DeviceStart,
  agentHealth,
  agentInfo,
  addCustomConnector,
  startMcpSignIn,
  cancelTurn,
  connectService,
  disconnectService,
  listConnectors,
  localAccessGranted,
  manageCall,
  voiceManifest,
  provisionLocalAccess,
  revokeLocalAccess,
  currentSession,
  listAgents,
  saveAgentProfile,
  listRooms,
  saveRoom,
  claimDriver,
  watchSession,
  ConversationGoneError,
  ConversationStrandedError,
  pollDeviceAuth,
  resetSession,
  sendTurn,
  signOut,
  testRemoteMcp,
  startDeviceAuth,
  abandonDeviceStart,
  cancelDeviceAuth,
  DEFAULT_ISSUER,
  issuer,
  setIssuer,
  vaultAdd,
  vaultImport,
  vaultList,
  vaultRemove,
} from "./controlPlane";

/**
 * The device flow spans two calls — start (show the code) and await (poll) — so
 * the UI can display the user code while the browser round-trip happens. The
 * pending start is held here rather than round-tripped through the renderer, so
 * a device code never sits in web content.
 */
let pending: DeviceStart | null = null;

/**
 * An unreadable config as a value. `server` is copied when the error carries
 * one, so the panel can name the server that made the file unreadable, and
 * which field (KYB-700, KYB-704); it names no key and no value. Left off otherwise, so every other
 * refusal is the same three fields as before.
 */
function unreadableResult(error: ConfigUnreadableError): McpServersResult {
  return error.server
    ? { ok: false, code: error.code, path: error.path, server: error.server }
    : { ok: false, code: error.code, path: error.path };
}

/**
 * The bodies of the two MCP-config handlers, exported so they are reachable.
 *
 * `ipcMain.handle` closures are not: nothing under `test/` can call one, so the
 * suite could only ever assert what `listServers` does in-process and reason
 * about the rest. That reasoning was wrong — see `McpServersResult` — and the
 * only way to stop it being wrong again is to let a test call the thing the
 * renderer actually calls.
 */
export function mcpServersResult(): McpServersResult {
  try {
    // `heldKeyNames` reads memory only, and `listServers` reads the file only:
    // listing never asks the credential store, so opening Plugins never raises
    // the keyring's unlock prompt (KYB-695).
    return { ok: true, servers: listServers(), heldKeys: heldKeyNames() };
  } catch (error) {
    if (!(error instanceof ConfigUnreadableError)) throw error;
    return unreadableResult(error);
  }
}

export function saveMcpServersResult(
  servers: LocalMcpServer[],
  options?: SaveMcpServersOptions,
): McpServersResult {
  // The ids stored before the save, so the grants of servers that leave, and
  // of ids that arrive new, can be forgotten once it has succeeded (KYB-591).
  // `null` when the config cannot be read: then which servers went or came is
  // unknown, and no grant is touched, whether the save is refused or goes on
  // to quarantine the file.
  //
  // An id the read made up for a duplicate is left out, so it counts as new
  // and any grant already under it is forgotten by the save that first writes
  // it (KYB-692): that grant may have been given to some other server. After
  // that save the file holds the id, nothing is renumbered, and it is an id
  // like any other. Until that save the grant still applies, because nothing
  // on the consent path knows which ids were renumbered: a known gap, KYB-692
  // (KYB-692-security-review.md).
  let before: Set<string> | null;
  try {
    const read = readServerList();
    before = new Set(read.servers.map((s) => s.id).filter((id) => !read.renumbered.has(id)));
  } catch {
    before = null;
  }
  try {
    saveServers(servers, options ?? {});
    if (before) {
      const after = new Set(servers.map((s) => s.id));
      clearServerPermissions([
        ...[...before].filter((id) => !after.has(id)),
        ...[...after].filter((id) => !before.has(id)),
      ]);
    }
    return { ok: true, servers: listServers(), heldKeys: heldKeyNames() };
  } catch (error) {
    // Anything else — a full disk, a permission fault — still throws, and the
    // renderer still shows it as an unexplained failure. This branch is only
    // for the state a user can be walked out of.
    if (!(error instanceof ConfigUnreadableError)) throw error;
    return unreadableResult(error);
  }
}

/**
 * The agent grant of every stored server, for the panel's Ask, Always or Never
 * dropdown (KYB-706, KYB-711). The same `mcp:<id>` record a
 * card's Always allow or Never writes, read through `serverPermission`.
 *
 * Pairs, not a map keyed by id: an id is whatever the hand-editable file says,
 * and the context bridge drops an own `__proto__` key from any object (KYB-700).
 * Refused while the config cannot be read, so the panel shows no dropdown
 * over a list it cannot show either.
 */
export function mcpServerGrantsResult(): McpServerGrantsResult {
  let ids: string[];
  try {
    ids = [...new Set(listServers().map((s) => s.id))];
  } catch (error) {
    if (!(error instanceof ConfigUnreadableError)) throw error;
    return { ok: false, reason: "unreadable" };
  }
  return { ok: true, grants: ids.map((id) => ({ id, value: serverPermission(id) })) };
}

/**
 * Set one stored server's agent grant from the panel (KYB-706, KYB-711).
 *
 * One of two routes to `mcp:<id>` that do not run through a card (the other is
 * the local services row, `setLocalPermissionResult`, KYB-710), so it checks
 * what it is given here, in main, and does not trust the renderer: the id must
 * be a server in the stored list, and the value exactly `always`, `ask` or
 * `never`. Anything else is refused before the grants file is read, and it is
 * left as it was. KYB-706 refused `never`, because its checkbox could not show
 * it and an unticked box read as Ask; the panel's dropdown shows Never, so it
 * is accepted since KYB-711.
 *
 * Written through `setServerPermission`, so it is the record a card writes and
 * the one `authorize()` reads, and a save that removes the server clears it.
 */
export function setMcpServerGrantResult(input: unknown): McpServerGrantsResult {
  const { id, value } = (input ?? {}) as { id?: unknown; value?: unknown };
  if (value !== "always" && value !== "ask" && value !== "never") return { ok: false, reason: "bad-value" };
  if (typeof id !== "string" || !id) return { ok: false, reason: "unknown-server" };
  let stored: boolean;
  try {
    stored = listServers().some((s) => s.id === id);
  } catch (error) {
    if (!(error instanceof ConfigUnreadableError)) throw error;
    return { ok: false, reason: "unreadable" };
  }
  if (!stored) return { ok: false, reason: "unknown-server" };
  setServerPermission(id, value);
  return mcpServerGrantsResult();
}

/**
 * Set one row of "What agents may do on this computer" from Settings.
 *
 * Checked here, in main, before anything is read or written (KYB-710): the
 * action must be one of `LOCAL_ACTIONS` and the value exactly `ask`,
 * `always` or `never`. Anything else throws, which the panel shows as its
 * save-failed message, and `local-permissions.json` is left as it was. Before
 * KYB-710 the input went straight to `setPermission`, and a bad value would
 * now be written to every server.
 *
 * The `local-mcp` row is the setting for every local service, and the
 * instance it asks about is the server. Always and Ask also set every stored
 * server to that value, in the same write as the row; Never writes the row
 * only, and is enforced when a request arrives. While the server config cannot
 * be read, which servers exist is unknown, so Always and Ask are refused, and
 * Never still applies, because refusing must always be possible.
 */
export function setLocalPermissionResult(input: unknown): Record<LocalAction, LocalPermission> {
  const { action, value } = (input ?? {}) as { action?: unknown; value?: unknown };
  if (!isLocalAction(action)) throw new Error("Refused: not a local action.");
  if (!isLocalPermission(value)) throw new Error("Refused: a permission is ask, always or never.");
  // KYB-721: a path effect's standing approvals are grants on locations, made
  // from a card that named one. Its row is Ask or Never.
  if (isPathAction(action) && value === "always") {
    throw new Error("Refused: this effect is approved per location, from its card.");
  }
  if (action !== "local-mcp") {
    setPermission(action, value);
  } else if (value === "never") {
    setLocalServicesPermission(value, []);
  } else {
    // Only ids in the stored list. A stray `mcp:` key for a server that is no
    // longer stored is not a server that exists, and is left alone.
    setLocalServicesPermission(value, [...new Set(listServers().map((s) => s.id))]);
  }
  return readPermissions();
}

/**
 * Every location grant, for Settings (KYB-721, lane G.7), each marked when it
 * is on or inside a protected location, so the list can say that it reaches
 * somewhere a broader grant does not.
 */
export function localGrantsResult(): LocalGrantView[] {
  return readGrants().map((g) => ({ ...g, protected: grantIsProtected(g) }));
}

/**
 * Revoke one location grant from Settings. Checked here, in main: the effect
 * must be a path effect and the path a non-empty string, or nothing is read or
 * written. Takes effect on the next request, which reads the file again.
 */
export function revokeLocalGrantResult(input: unknown): LocalGrantView[] {
  const { action, path } = (input ?? {}) as { action?: unknown; path?: unknown };
  if (!isPathAction(action)) throw new Error("Refused: not a path effect.");
  if (typeof path !== "string" || path === "") throw new Error("Refused: a grant is named by its path.");
  revokeGrant(action, path);
  return localGrantsResult();
}

/** One stored env value for the edit form's eye; see `revealEnvValue`. */
export function revealMcpEnvResult(id: string, key: string): RevealMcpEnvResult {
  try {
    return revealEnvValue(String(id), String(key));
  } catch (error) {
    // The form only offers keys it was given, so a config that has since
    // become unreadable is the one way here. It cannot be opened from it.
    if (!(error instanceof ConfigUnreadableError)) throw error;
    return { ok: false, reason: "not-found" };
  }
}

/**
 * Whether the OS credential store can protect a secret, and the description
 * and remedy for the case when it cannot (KYB-696; a bare boolean in KYB-695).
 * One fixed shape, built in `credentialStoreAnswer`, and no env data crosses
 * with it. The renderer renders the two strings and writes none of its own.
 *
 * The add and edit forms ask this when they open, and only then: the first ask
 * is what raises the keyring's unlock prompt, so the panel listing servers must
 * not. The answer is memoised for the process in `isCredentialStoreAvailable`.
 */
export function credentialStoreAvailableResult(): CredentialStoreAnswer {
  return credentialStoreAnswer(safeStorage);
}

export function registerIpc(): void {
  ipcMain.handle("studio:session", () => currentSession());

  ipcMain.handle("studio:signIn", async () => {
    pending = await startDeviceAuth();
    return { userCode: pending.userCode, verificationUri: pending.verificationUri };
  });

  ipcMain.handle("studio:cancelSignIn", () => {
    cancelDeviceAuth();
    pending = null;
  });

  ipcMain.handle("studio:awaitSignIn", async () => {
    const mine = pending;
    if (!mine) throw new Error("No sign-in in progress.");
    try {
      return await pollDeviceAuth(mine);
    } finally {
      // Only this wait's own start. After Start again, an abandoned wait can
      // unwind after the next code has been issued, and clearing that one
      // failed the new wait with "No sign-in in progress." (KYB-680).
      if (pending === mine) pending = null;
    }
  });

  ipcMain.handle("studio:signOut", () => {
    pending = null;
    signOut();
  });

  ipcMain.handle("studio:listAgents", () => listAgents());
  ipcMain.handle("studio:listRooms", () => listRooms());
  ipcMain.handle("studio:saveRoom", (_e, input: Parameters<typeof saveRoom>[0]) => saveRoom(input));
  ipcMain.handle(
    "studio:saveAgentProfile",
    (_e, input: Parameters<typeof saveAgentProfile>[0]) => saveAgentProfile(input),
  );

  ipcMain.handle("studio:agentInfo", (_e, url: string) => agentInfo(url));

  ipcMain.handle("studio:agentHealth", (_e, url: string) => agentHealth(url));
  ipcMain.handle("studio:agentProbe", (_e, url: string) => agentProbe(url));
  ipcMain.handle("studio:claude", (_e, input: ClaudeCallInput) => claudeCall(input));

  ipcMain.handle(
    "studio:localAnswer",
    (_e, input: { id: string; allow: boolean; remember: boolean }) => {
      answerAsk(input.id, input.allow, input.remember);
    },
  );
  ipcMain.handle("studio:localPermissions", () => readPermissions());
  ipcMain.handle("studio:localGrants", () => localGrantsResult());
  ipcMain.handle("studio:revokeLocalGrant", (_e, input: unknown) => revokeLocalGrantResult(input));

  ipcMain.handle("studio:listSessions", (_e, agent?: string) => listSessions(agent));
  ipcMain.handle(
    "studio:recordSession",
    (_e, entry: Parameters<typeof recordSession>[0]) => recordSession(entry),
  );
  ipcMain.handle(
    "studio:replaySession",
    (_e, input: { url: string; sessionId: string; limit?: number }) => replaySession(input),
  );

  ipcMain.handle("studio:loadState", (_e, name: string) => loadState(name, null));
  // Resolves with the outcome rather than rejecting: an Error does not survive
  // the IPC boundary, and the renderer needs the reason to show it (KYB-638).
  ipcMain.handle("studio:saveState", (_e, input: { name: string; value: unknown }) =>
    saveState(input.name, input.value),
  );
  ipcMain.handle("studio:pickFolder", () => pickFolder());

  ipcMain.handle("studio:vaultList", (_e, agent: string) => vaultList(agent));
  ipcMain.handle("studio:vaultAdd", (_e, agent: string, input: Record<string, unknown>) => vaultAdd(agent, input));
  ipcMain.handle("studio:vaultRemove", (_e, agent: string, id: string) => vaultRemove(agent, id));
  ipcMain.handle(
    "studio:vaultImport",
    (_e, agent: string, rows: { name?: string; url?: string; username?: string; password?: string }[]) => vaultImport(agent, rows),
  );
  ipcMain.handle(
    "studio:manage",
    (_e, input: { url: string; path: string; body?: unknown; timeoutMs?: number }) => manageCall(input),
  );
  ipcMain.handle("studio:setLocalPermission", (_e, input: unknown) => setLocalPermissionResult(input));

  ipcMain.handle(
    "studio:provisionLocal",
    (_e, input: { url: string; agent: string }) => provisionLocalAccess(input),
  );

  // Sign-in happens in the user's real browser, where their sessions and
  // password manager already are — never in an app window pretending to be one.
  ipcMain.handle("studio:connectors", (_e, agent: string) => listConnectors(agent));
  ipcMain.handle(
    "studio:connectService",
    (_e, input: { agent: string; slug: string; label?: string }) => connectService(input),
  );
  ipcMain.handle(
    "studio:disconnectService",
    (_e, input: { agent: string; slug: string; shared?: boolean; account?: string }) =>
      disconnectService(input),
  );

  ipcMain.handle(
    "studio:addCustomConnector",
    (
      _e,
      input: { agent: string; name: string; url: string; token?: string; shared?: boolean },
    ) => addCustomConnector(input),
  );

  ipcMain.handle(
    "studio:startMcpSignIn",
    (_event, input: { slug: string; agent: string; shared?: boolean }) => startMcpSignIn(input),
  );

  ipcMain.handle("studio:testRemoteMcp", (_e, slug: string) => testRemoteMcp(slug));

  ipcMain.handle("studio:connectMcpServer", (_e, id: string) => authenticate(id));

  ipcMain.handle("studio:testMcpServer", (_e, id: string) => testServer(id));

  // `env` and `heldKeys` cross the context bridge as pairs, because its copy
  // omits an own `__proto__` key from any object (KYB-700). The encoding is
  // here, at the boundary, so `mcpServersResult` and `saveMcpServersResult`
  // keep the maps every in-process caller uses.
  ipcMain.handle("studio:mcpServers", () => replyToWire(mcpServersResult()));
  ipcMain.handle("studio:credentialStoreAvailable", () => credentialStoreAvailableResult());
  ipcMain.handle("studio:revealMcpEnv", (_e, id: string, key: string) => revealMcpEnvResult(id, key));
  ipcMain.handle("studio:mcpServerGrants", () => mcpServerGrantsResult());
  ipcMain.handle("studio:setMcpServerGrant", (_e, input: unknown) => setMcpServerGrantResult(input));
  ipcMain.handle(
    "studio:saveMcpServers",
    // Decoded before anything else runs: a malformed list, an `env` that is
    // not pairs (the old object shape included) or a key sent twice throws
    // here, before the config is read or written or a grant is cleared, and
    // the panel shows its could-not-save message.
    (_e, servers: unknown, options?: SaveMcpServersOptions) =>
      replyToWire(saveMcpServersResult(serversFromWire(servers), options)),
  );

  ipcMain.handle("studio:openExternal", (_e, url: string) => shell.openExternal(url));

  // What a card points at, from the agent's own origin only (see agentContent.ts).
  ipcMain.handle("studio:agentImage", (_e, input: { url: string; src: string }) => agentImage(input));
  ipcMain.handle(
    "studio:agentArtifact",
    (_e, input: { url: string; artifactId: string; version?: number }) => agentArtifact(input),
  );
  // The person's own artifacts on an agent, for the Artifacts drawer.
  ipcMain.handle("studio:agentArtifacts", (_e, input: { url: string }) => agentArtifacts(input));

  // Files the agent handed back. The renderer passes a location the USER
  // clicked; none of these take an instruction from the model.
  ipcMain.handle("studio:fileExists", (_e, path: string) => localFileExists(path));

  // Dictation. The audio arrives as samples and leaves as text; nothing is
  // written to disk and nothing goes to a network.
  ipcMain.handle("studio:dictationAvailable", () => dictationAvailable());
  ipcMain.handle("studio:transcribe", (_e, samples: Float32Array) => transcribe(samples));
  ipcMain.handle("studio:openLocalFile", (_e, path: string) => openLocalFile(path));
  ipcMain.handle("studio:revealLocalFile", (_e, path: string) => revealLocalFile(path));
  ipcMain.handle(
    "studio:saveRemoteFile",
    (_e, input: { url: string; suggestedName: string }) => saveRemoteFile(input),
  );
  ipcMain.handle(
    "studio:openRemoteFile",
    (_e, input: { url: string; suggestedName: string }) => openRemoteFile(input),
  );

  ipcMain.handle("studio:localAccess", (_e, agent: string) => localAccessGranted(agent));

  ipcMain.handle("studio:revokeLocal", (_e, agent: string) => revokeLocalAccess(agent));

  ipcMain.handle(
    "studio:cancelTurn",
    (_e, input: { url: string; sessionId: string; turnId?: string }) => cancelTurn(input),
  );

  ipcMain.handle(
    "studio:resetSession",
    (_e, input: { url: string; sessionId?: string }) =>
      resetSession(input),
  );

  /** One watcher per stream id; stopping one aborts its follower. */
  const watchers = new Map<string, AbortController>();
  ipcMain.handle(
    "studio:watch",
    (e, input: { url: string; sessionId: string; streamIndex: number; streamId: string }) => {
      const sender: WebContents = e.sender;
      console.log(`[watch] asked for ${input.streamId} on ${input.sessionId.slice(0, 18)} from ${input.streamIndex}`);
      watchers.get(input.streamId)?.abort();
      const ctrl = new AbortController();
      watchers.set(input.streamId, ctrl);
      const send = (channel: string, payload: unknown): void => {
        if (!sender.isDestroyed() && !ctrl.signal.aborted) sender.send(channel, payload);
      };
      // A watcher outlives its page unless something ends it. The renderer only
      // sends unwatch when it switches agent — never when the window closes or
      // the page reloads — and stream ids are minted fresh per watch, so the old
      // one can never be displaced by a re-watch. Left alone, `follow: true`
      // reconnects to the agent forever with nobody listening. Tie it to the
      // page that asked for it.
      const drop = (): void => {
        if (watchers.get(input.streamId) === ctrl) watchers.delete(input.streamId);
        ctrl.abort();
      };
      sender.once("destroyed", drop);
      sender.once("did-start-loading", drop);

      void watchSession({
        url: input.url,
        sessionId: input.sessionId,
        startIndex: input.streamIndex,
        signal: ctrl.signal,
        onDelta: (text) => send("studio:delta", { streamId: input.streamId, text }),
        onReset: () => send("studio:reset", { streamId: input.streamId }),
        onActivity: (label) => send("studio:activity", { streamId: input.streamId, label }),
        onCursor: (index) => send("studio:cursor", { streamId: input.streamId, index }),
        onPeer: (event) => send("studio:peer", { streamId: input.streamId, event }),
        onStep: (step) => send("studio:step", { streamId: input.streamId, step }),
        onAuthorization: (event) => send("studio:authorization", { streamId: input.streamId, event }),
        onQuestion: (request) => send("studio:question", { streamId: input.streamId, request }),
        onLive: (kind) => send("studio:live", { streamId: input.streamId, kind }),
      })
        .catch((error: unknown) => {
          if (error instanceof ConversationGoneError) {
            console.log(`[watch] ${input.streamId} gone: ${error.message}`);
            send("studio:live", { streamId: input.streamId, kind: "gone" });
            return;
          }
          if (error instanceof ConversationStrandedError) {
            console.log(`[watch] ${input.streamId} stranded: ${error.message}`);
            send("studio:live", { streamId: input.streamId, kind: "stranded" });
            return;
          }
          console.log(`[watch] ${input.streamId} ended: ${(error as Error).message}`);
          send("studio:live", { streamId: input.streamId, kind: "ended" });
        })
        .finally(() => {
          if (watchers.get(input.streamId) === ctrl) watchers.delete(input.streamId);
          // The stream is over on its own terms; stop holding listeners on the page.
          if (!sender.isDestroyed()) {
            sender.off("destroyed", drop);
            sender.off("did-start-loading", drop);
          }
        });
    },
  );
  /**
   * A native notification, when the person is elsewhere.
   *
   * The renderer decides whether one is warranted — it knows whether the
   * window is focused and which thread is open — and main only shows it.
   * Clicking brings the window forward and opens the agent it came from.
   */
  ipcMain.handle("studio:notify", (e, input: { title: string; body: string; agentId: string }) => {
    console.log(`[notify] main: supported=${Notification.isSupported()} "${input.title}"`);
    if (!Notification.isSupported()) return;
    const sender: WebContents = e.sender;
    const n = new Notification({ title: input.title, body: input.body });
    n.on("show", () => console.log("[notify] main: shown"));
    n.on("failed", (_ev, error) => console.log(`[notify] main: failed ${error}`));
    n.on("click", () => {
      const win = BrowserWindow.fromWebContents(sender);
      if (win) {
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
      }
      if (!sender.isDestroyed()) sender.send("studio:open-agent", { agentId: input.agentId });
    });
    n.show();
  });
  ipcMain.handle("studio:claimDriver", (_e, sessionId: string) => claimDriver(sessionId));
  ipcMain.handle("studio:unwatch", (_e, streamId: string) => {
    watchers.get(streamId)?.abort();
    watchers.delete(streamId);
  });

  ipcMain.handle(
    "studio:send",
    (
      e,
      input: {
        url: string;
        text: string;
        attachments?: Attachment[];
        sessionId?: string;
        streamIndex?: number;
        inputResponses?: { requestId: string; optionId?: string; text?: string }[];
        clientContext?: Record<string, unknown>;
        /** Send through the person's thread on the agent (manage 0.30+). */
        thread?: boolean;
        streamId: string;
      },
    ) => {
      const sender: WebContents = e.sender;
      return sendTurn({
        ...input,
        onDelta: (text) => {
          // The window can go away mid-turn; writing to a destroyed sender throws.
          if (!sender.isDestroyed()) sender.send("studio:delta", { streamId: input.streamId, text });
        },
        onReset: () => {
          if (!sender.isDestroyed()) sender.send("studio:reset", { streamId: input.streamId });
        },
        onActivity: (label) => {
          if (!sender.isDestroyed()) {
            sender.send("studio:activity", { streamId: input.streamId, label });
          }
        },
        onCursor: (index) => {
          if (!sender.isDestroyed()) {
            sender.send("studio:cursor", { streamId: input.streamId, index });
          }
        },
        onTurn: (turn) => {
          if (!sender.isDestroyed()) {
            sender.send("studio:turn", { streamId: input.streamId, ...turn });
          }
        },
        onPeer: (event) => {
          if (!sender.isDestroyed()) {
            sender.send('studio:peer', { streamId: input.streamId, event });
          }
        },
        onStep: (step) => {
          if (!sender.isDestroyed()) sender.send("studio:step", { streamId: input.streamId, step });
        },
        onAuthorization: (event) => {
          if (!sender.isDestroyed()) {
            sender.send("studio:authorization", { streamId: input.streamId, event });
          }
        },
        onQuestion: (request) => {
          // Logged because a question that never reaches the window is
          // indistinguishable from an agent that said nothing.
          console.log(
            `[question→ui] ${request.requestId} destroyed=${sender.isDestroyed()} stream=${input.streamId}`,
          );
          if (!sender.isDestroyed()) {
            sender.send("studio:question", { streamId: input.streamId, request });
          }
        },
      });
    },
  );

  ipcMain.handle("studio:toggleOrb", (_e, input: VoiceContext) => toggleOrbWindow(input));
  const controlPlaneState = (): { url: string; isDefault: boolean; default: string } => ({
    url: issuer(),
    isDefault: issuer() === DEFAULT_ISSUER,
    default: DEFAULT_ISSUER,
  });
  ipcMain.handle("studio:controlPlane", () => controlPlaneState());
  ipcMain.handle("studio:setControlPlane", async (_e, url: string | null) => {
    // The identity, its refresh token and every agent grant belong to the
    // control plane that issued them. Carrying them to another one would only
    // produce 401s that read as a broken agent, so moving means signing out.
    //
    // A sign-in code waiting at the change belongs to the old control plane as
    // well, so it ends here too (KYB-682). Left running, its poll followed the
    // issuer and sent the old device code to the new control plane, and a token
    // already on its way back from the old one was saved under the new one.
    // The cancel reaches a request already on the wire and discards its answer
    // (KYB-680); the wait unwinds as a cancellation, which is not shown. A code
    // still being requested is abandoned the same way.
    abandonDeviceStart();
    cancelDeviceAuth();
    pending = null;
    signOut();
    setIssuer(url);
    return controlPlaneState();
  });

  ipcMain.handle("studio:closeOrb", () => closeOrbWindow());
  ipcMain.handle("studio:voiceConnect", (_e, input: { sdp: string }) => createLiveSession(input));
  ipcMain.handle("studio:voiceManifest", (_e, url: string) => voiceManifest(url));
  ipcMain.on("studio:moveOrb", (_e, d: { dx: number; dy: number }) => moveOrbWindow(d?.dx ?? 0, d?.dy ?? 0));
  ipcMain.handle("studio:voiceContext", () => voiceContext());
  ipcMain.handle("studio:voiceAsk", (_e, input: { text: string }) => voiceAsk(input));
}
