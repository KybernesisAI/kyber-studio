import { after, mock } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Studio's real relay handler, driven from a test (KYB-706).
 *
 * The consent decision for a local action is made inside `startLocalExec`, in
 * the `handle` closure that chooses between answering at once (`isDiscovery`)
 * and asking `authorize()`. Before this harness the suite only called
 * `authorize()` directly, so widening `isDiscovery` to every local action left
 * all of it green. This drives the closure itself, the way the control plane
 * does: a request arrives on the poll, and what comes back is a card on the
 * window, a body posted to `/api/local-exec/responses`, and whether a local
 * server process started.
 *
 * Mocked, and nothing else:
 *  - `electron`, for `app.getPath` and a
 *    `safeStorage` that seals as `ENC(plain)`, as the other main-process tests
 *    do. With `ipc: true`, also what `registerIpc` needs, and the handlers it
 *    registers are kept for the caller.
 *  - `src/main/controlPlane.ts`, for the four calls the relay makes: a signed-in
 *    session, its headers, this device's id and the control plane's address.
 *    Everything else is the real module.
 *  - global `fetch`, for that address only. The poll is held open until a test
 *    hands it a request, so nothing spins.
 *
 * The local server is real: `process.execPath` running a fixture script that
 * writes a marker file once it is running, holding its arguments, its working
 * folder and one env value. `process.execPath` and not `node`, because Studio
 * runs the line through `$SHELL -lc` and a login shell need not have `node` on
 * its PATH.
 *
 * "Did it start" is NOT answered by the marker. A freshly spawned node takes
 * tens of milliseconds to write it, and a card or a reply arrives well before
 * that, so a server started behind the consent decision left the marker
 * absent at every assertion (review round 1 of KYB-706: two such mutants left
 * every test green). `ensure()` in `localMcp.ts` spawns synchronously and
 * records the process in `running` in the same tick, so `notStarted` reads
 * `serverStatus(id).running`, which is true the moment a spawn has happened.
 * The marker stays as the positive control, where the server should start,
 * and as proof of what it was started with.
 *
 * `app.getPath("userData")` is `userData`, a folder inside `dir`, and every
 * other name (home included) is `dir` itself. Kept apart since KYB-721:
 * Studio's configuration folder is refused to every path effect, and tests
 * use `dir` as the place an agent reads, writes and lists. As on a real
 * machine (`~/.config/kyber-studio` inside `~`), the configuration folder is
 * inside the home folder.
 *
 * Call it once per file, before anything imports a main-process module, and
 * import anything that must see the mocks dynamically afterwards.
 */

/** The control plane's address in these tests. Only requests to it are answered here. */
const ISSUER = "https://relay.kyb-706.test";

/** A value as Studio seals it with the mocked store. */
export const sealed = (plain) => `kyb:v1:${Buffer.from(`ENC(${plain})`, "utf8").toString("base64")}`;

/** A JSON-RPC MCP server on stdio that records its own start in a marker file. */
const FIXTURE = `import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const [marker, ...rest] = process.argv.slice(2);
writeFileSync(marker, JSON.stringify({ args: rest, cwd: process.cwd(), secret: process.env.KYB706_SECRET ?? null }));
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.id === undefined) return;
  const result = m.method === "initialize"
    ? { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "kyb706", version: "1" } }
    : m.method === "tools/list"
      ? { tools: [{ name: "echo", description: "says hello", inputSchema: { type: "object" } }] }
      : m.method === "tools/call"
        ? { content: [{ type: "text", text: "hello from the fixture" }] }
        : {};
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n");
});
`;

export async function relayHarness({ ipc = false } = {}) {
  // Resolved by the operating system (`realpathSync.native`), as the app
  // resolves every target: on macOS the temp folder is under /var, a link to
  // /private/var, and a server started there reports the resolved path as its
  // working folder; on Windows the temp folder can be an 8.3 short form
  // (C:\Users\RUNNER~1\...), which only the native call expands, so a grant
  // written here in the short form would never match a resolved target.
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "kyb-706-")));
  const userData = join(dir, "kyber-studio-config");
  mkdirSync(userData);
  const handlers = new Map();

  const safeStorage = {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "gnome_libsecret",
    encryptString: (s) => Buffer.from(`ENC(${s})`, "utf8"),
    decryptString: (b) => {
      const match = /^ENC\((.*)\)$/s.exec(b.toString("utf8"));
      if (!match) throw new Error("not sealed by this store");
      return match[1];
    },
  };
  mock.module("electron", {
    exports: {
      app: { getPath: (name) => (name === "userData" ? userData : dir), on: () => {}, whenReady: async () => {} },
      shell: { openExternal: async () => {} },
      safeStorage,
      ...(ipc
        ? {
            dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
            ipcMain: { handle: (channel, handler) => handlers.set(channel, handler), on: () => {} },
            BrowserWindow: class {
              static getAllWindows() {
                return [];
              }
            },
            Notification: class {
              static isSupported() {
                return false;
              }
            },
          }
        : {}),
    },
  });
  if (ipc) {
    mock.module("@electron-toolkit/utils", {
      exports: { electronApp: {}, optimizer: {}, is: { dev: false } },
    });
  }

  // The real module under another URL, so every export the rest of the main
  // process imports by name is still there, with the relay's four replaced.
  const real = await import("../../src/main/controlPlane.ts?kyb-706-real");
  const session = { token: "kyb-706-token", expiresAt: Date.now() + 3_600_000 };
  mock.module("../../src/main/controlPlane.ts", {
    exports: {
      ...real,
      activeSession: async () => session,
      authHeaders: () => ({ authorization: `Bearer ${session.token}` }),
      deviceId: () => "kyb-706-device",
      issuer: () => ISSUER,
    },
  });

  // ---- the control plane, as the relay sees it --------------------------------

  /** Requests waiting for the next poll, and the poll waiting for one. */
  const queue = [];
  let wake = null;
  /** Every body posted to `/api/local-exec/responses`, in order. */
  const responses = [];
  const responseWaiters = new Map();
  const realFetch = globalThis.fetch;

  const ok = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith(ISSUER)) return realFetch(input, init);
    const { pathname } = new URL(url);
    if (pathname === "/api/local-exec/requests") {
      if (!queue.length) {
        await new Promise((resolve) => {
          wake = resolve;
          init.signal?.addEventListener("abort", resolve, { once: true });
        });
        wake = null;
      }
      return ok({ requests: queue.splice(0) });
    }
    if (pathname === "/api/local-exec/responses") {
      const body = JSON.parse(String(init.body));
      responses.push(body);
      responseWaiters.get(body.id)?.(body);
      responseWaiters.delete(body.id);
      return ok({ ok: true });
    }
    // hello and frames: acknowledged, nothing to record.
    return ok({ ok: true });
  };

  const localExec = await import("../../src/main/localExec.ts");
  const localMcp = await import("../../src/main/localMcp.ts");

  // ---- the window ---------------------------------------------------------------

  /** Cards shown, as `studio:local-ask` payloads, in order. */
  const cards = [];
  const cardWaiters = [];
  const window = {
    destroyed: false,
    isDestroyed: () => window.destroyed,
    send: (channel, payload) => {
      if (channel !== "studio:local-ask") return;
      cards.push(payload);
      for (const waiter of cardWaiters.splice(0)) waiter(payload);
    },
  };

  /** Which window the relay asks in: `"open"`, `"destroyed"` or `"none"`. */
  const useWindow = (state) => {
    window.destroyed = state === "destroyed";
    localExec.setLocalExecWindow(state === "none" ? null : window);
  };
  useWindow("open");

  ipc && (await import("../../src/main/ipc.ts")).registerIpc();
  localExec.startLocalExec();

  // ---- the fixture server -------------------------------------------------------

  const fixture = join(dir, "kyb706-fixture.mjs");
  writeFileSync(fixture, FIXTURE, "utf8");
  const marker = join(dir, "kyb706-started.json");
  const cwd = join(dir, "DISTINCT_CWD_706");
  mkdirSync(cwd);
  const SERVER_ID = "kyb706";
  /** The fixture as stored in `local-mcp.json`, its env sealed as a save would leave it. */
  const storedServer = (over = {}) => ({
    id: SERVER_ID,
    name: "KYB 706 fixture",
    command: process.execPath,
    args: [fixture, marker, "DISTINCT_ARG_706"],
    cwd,
    enabled: true,
    env: { KYB706_SECRET: sealed("DISTINCT_SECRET_706") },
    ...over,
  });
  const configPath = join(userData, "local-mcp.json");
  const permsPath = join(userData, "local-permissions.json");
  const givenStored = (servers) => writeFileSync(configPath, JSON.stringify({ servers }, null, 2), "utf8");
  givenStored([storedServer()]);

  /** The stored grants file, parsed, or `{}` when there is none. */
  const grants = () => (existsSync(permsPath) ? JSON.parse(readFileSync(permsPath, "utf8")) : {});

  // ---- one request ----------------------------------------------------------------

  let seq = 0;
  /**
   * Put one request on the poll. `first` settles with whichever comes first:
   * `{ card }` when the relay asks, or `{ response }` when it answers without
   * asking. `response` settles with the posted body whenever it comes.
   */
  const request = (action, payload) => {
    seq += 1;
    const id = `kyb706-req-${seq}`;
    const cardsBefore = cards.length;
    const response = new Promise((resolve) => responseWaiters.set(id, resolve));
    const card = new Promise((resolve) => {
      const already = cards.slice(cardsBefore).find((c) => c.id === id);
      if (already) return resolve(already);
      const wait = (c) => (c.id === id ? resolve(c) : cardWaiters.push(wait));
      cardWaiters.push(wait);
    });
    queue.push({ id, agent: "agent-kyb-706", action, payload });
    wake?.();
    const first = Promise.race([card.then((c) => ({ card: c })), response.then((r) => ({ response: r }))]);
    return { id, first: within(first, `request ${id} (${action})`), response: within(response, `the response to ${id}`), card };
  };

  /** Fail rather than hang: nothing here legitimately takes seconds. */
  const within = (promise, what, ms = 15_000) => {
    let timer;
    return Promise.race([
      promise.finally(() => clearTimeout(timer)),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} did not arrive within ${ms} ms`)), ms);
      }),
    ]);
  };

  /** The fixture wrote its marker: it ran. Only meaningful once something has waited on it. */
  const started = () => existsSync(marker);
  const startedWith = () => JSON.parse(readFileSync(marker, "utf8"));
  /** Studio holds a process for this server: true from the moment of the spawn. */
  const running = (id = SERVER_ID) => localMcp.serverStatus(id).running;
  /** No process was spawned for this server, and none has written its marker. */
  const notStarted = (what, id = SERVER_ID) => {
    assert.equal(running(id), false, `${what}: Studio holds a running process for ${id}`);
    assert.equal(started(), false, `${what}: the fixture wrote its marker`);
  };

  /** Between tests: no server left running, no marker, no grant, the window open. */
  const reset = () => {
    localMcp.stopAll();
    rmSync(marker, { force: true });
    rmSync(permsPath, { force: true });
    givenStored([storedServer()]);
    useWindow("open");
  };

  after(() => {
    // Any card still open is refused, so no two-minute timer outlives the file.
    for (const c of cards) localExec.answerAsk(c.id, false, false);
    localExec.stopLocalExec();
    wake?.();
    localMcp.stopAll();
    globalThis.fetch = realFetch;
    // Retried: on Windows a killed fixture keeps a handle in this folder until
    // its process has actually exited, which is after stopAll returns, and the
    // first rmSync fails with EPERM. Node retries EPERM and EBUSY here.
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  /** A registered handler called as `ipcMain` calls it. Only with `ipc: true`. */
  const rawInvoke = (channel, ...args) => {
    const handler = handlers.get(channel);
    assert.ok(handler, `nothing was registered for ${channel}`);
    return handler({ sender: null }, ...args);
  };

  return {
    dir,
    userData,
    SERVER_ID,
    configPath,
    permsPath,
    marker,
    fixture,
    cwd,
    cards,
    responses,
    localExec,
    localMcp,
    storedServer,
    givenStored,
    grants,
    request,
    started,
    startedWith,
    running,
    notStarted,
    useWindow,
    reset,
    rawInvoke,
  };
}
