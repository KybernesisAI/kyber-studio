import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asRenderer } from "./helpers/mcp-wire.mjs";
import { pinPlatform } from "./helpers/mcp-main.mjs";
import { routeGroupSignals } from "./helpers/fake-group-signals.mjs";

/**
 * Two stored servers sharing an id, main-process half (KYB-692).
 *
 * A list written before KYB-591 can hold two entries with the id `foo`. Each
 * is now read under an id of its own: the first keeps `foo`, and the second
 * and later get the next free suffix.
 *
 *  - AC1: each entry gets its own id, through `listServers()`.
 *  - AC2: a call to each id starts that entry's own command.
 *  - AC4: the save that first writes a renumbered id clears any grant under
 *    it, keeps the first entry's, and a later save clears neither.
 *  - AC5: a list with no duplicates reads, saves and keeps its grants exactly
 *    as `main` at 4243d5a does (a guard: it passes there too).
 *  - AC8: the reveal call for the renumbered entry opens its own value.
 *  - AC9: a known gap, not intended behaviour: before any save, a stale grant
 *    stored under the renumbered id still applies to the renumbered entry
 *    (KYB-692-security-review.md).
 *
 * The panel half, and AC8's save with the credential store shut, are in
 * `mcp-duplicate-ids-dom.test.mjs`. The harness is `local-mcp-edit.test.mjs`'s.
 */

pinPlatform("linux");

const dir = mkdtempSync(join(tmpdir(), "kyb-mcp-dup-"));
const handlers = new Map();

mock.module("electron", {
  exports: {
    app: { getPath: () => dir, on: () => {}, whenReady: async () => {} },
    shell: { openExternal: async () => {} },
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    ipcMain: {
      handle: (channel, handler) => {
        handlers.set(channel, handler);
      },
      on: () => {},
    },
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
    safeStorage: {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => "gnome_libsecret",
      encryptString: (s) => Buffer.from(`ENC(${s})`, "utf8"),
      decryptString: (b) => {
        const match = /^ENC\((.*)\)$/s.exec(b.toString("utf8"));
        if (!match) throw new Error("not sealed by this store");
        return match[1];
      },
    },
  },
});

mock.module("@electron-toolkit/utils", {
  exports: { electronApp: {}, optimizer: {}, is: { dev: false } },
});

/** Every server `spawn` started, newest last. Each answers the MCP handshake. */
const spawned = [];
// The fakes' pids are made up: a stop's group signal goes to the fake, not to
// whatever real process group has that id (KYB-712).
routeGroupSignals(spawned);
mock.module("node:child_process", {
  exports: {
    spawn: (file, args, options) => {
      const child = new EventEmitter();
      child.file = file;
      child.args = args;
      child.options = options;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.pid = 5000 + spawned.length;
      child.killed = false;
      child.kill = () => {
        child.killed = true;
        return true;
      };
      child.unref = () => {};
      child.stdin = Object.assign(new EventEmitter(), {
        write: (payload) => {
          for (const line of payload.split("\n")) {
            if (!line.trim()) continue;
            const message = JSON.parse(line);
            if (typeof message.id !== "number") continue;
            const reply = JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { tools: [] } });
            setImmediate(() => child.stdout.emit("data", Buffer.from(`${reply}\n`, "utf8")));
          }
          return true;
        },
      });
      spawned.push(child);
      return child;
    },
    execFile: () => {},
    exec: () => {},
  },
});

const { registerIpc } = await import("../src/main/ipc.ts");
const { callServer, listServers, stopAll } = await import("../src/main/localMcp.ts");
const { serverPermission, setServerPermission } = await import("../src/main/localExec.ts");
registerIpc();

const configPath = () => join(dir, "local-mcp.json");
const permsPath = () => join(dir, "local-permissions.json");
const perms = () => (existsSync(permsPath()) ? JSON.parse(readFileSync(permsPath(), "utf8")) : {});
const onDisk = () => JSON.parse(readFileSync(configPath(), "utf8")).servers;
const sealedOf = (plain) => `kyb:v1:${Buffer.from(`ENC(${plain})`, "utf8").toString("base64")}`;

/** The save the renderer makes, through the registered handler. */
const save = (servers) =>
  asRenderer((channel, ...args) => handlers.get(channel)({}, ...args))("studio:saveMcpServers", servers);
const reveal = (id, key) => handlers.get("studio:revealMcpEnv")({}, id, key);

/** A list as written before KYB-591 or by hand: stored, never saved through Studio. */
const givenStored = (servers) => writeFileSync(configPath(), JSON.stringify({ servers }, null, 2), "utf8");

const entry = (over = {}) => ({ id: "foo", name: "Foo", command: "npx", args: ["-y", "foo-mcp"], enabled: true, ...over });

/** The stored pair the ticket measures: two entries with the id `foo`. */
const pair = () => [
  entry({ name: "Foo", command: "first-cmd", args: ["--one"], env: { KYB_W: sealedOf("one") } }),
  entry({ name: "Other Foo", command: "second-cmd", args: ["--two"], env: { KYB_W: sealedOf("two") } }),
];

/** A clean slate: no config, no grants, nothing running. */
function fresh() {
  stopAll();
  rmSync(configPath(), { force: true });
  rmSync(permsPath(), { force: true });
  spawned.length = 0;
}

const ids = (servers) => servers.map((s) => [s.id, s.name]);

// ---- AC1 ---------------------------------------------------------------------

test("AC1: two stored entries with id foo read as foo and foo-2, in stored order", () => {
  fresh();
  givenStored(pair());
  assert.deepEqual(ids(listServers()), [
    ["foo", "Foo"],
    ["foo-2", "Other Foo"],
  ]);
});

test("AC1: foo, foo, foo-2 read as foo, foo-3, foo-2", () => {
  fresh();
  givenStored([entry({ name: "A" }), entry({ name: "B" }), entry({ id: "foo-2", name: "C" })]);
  assert.deepEqual(ids(listServers()), [
    ["foo", "A"],
    ["foo-3", "B"],
    ["foo-2", "C"],
  ]);
});

test("AC1: a third entry with id foo reads as foo-3, and the read writes nothing", () => {
  fresh();
  givenStored([entry({ name: "A" }), entry({ name: "B" }), entry({ name: "C" })]);
  const before = readFileSync(configPath(), "utf8");
  assert.deepEqual(ids(listServers()), [
    ["foo", "A"],
    ["foo-2", "B"],
    ["foo-3", "C"],
  ]);
  assert.equal(readFileSync(configPath(), "utf8"), before, "reading the list changed the file");
});

// ---- AC2 ---------------------------------------------------------------------

/** The command line the newest process was started with. */
const started = (child) => child.args.at(-1);

test("AC2: a call to foo-2 starts Other Foo's command, and a call to foo starts Foo's", async () => {
  fresh();
  givenStored(pair());

  await callServer({ serverId: "foo-2", method: "tools/list" });
  assert.equal(spawned.length, 1, "the call to foo-2 started no process");
  assert.equal(started(spawned[0]), "second-cmd --two", "the call to foo-2 did not start Other Foo");
  assert.equal(spawned[0].options.env.KYB_W, "two", "foo-2's process did not get Other Foo's env");

  await callServer({ serverId: "foo", method: "tools/list" });
  assert.equal(spawned.length, 2, "the call to foo was handed foo-2's process");
  assert.equal(started(spawned[1]), "first-cmd --one", "the call to foo did not start Foo");
  assert.equal(spawned[1].options.env.KYB_W, "one", "foo's process did not get Foo's env");
});

test("AC2: with Foo turned off, a call to foo starts nothing, and never Other Foo", async () => {
  fresh();
  const [foo, other] = pair();
  givenStored([{ ...foo, enabled: false }, other]);

  await assert.rejects(callServer({ serverId: "foo", method: "tools/list" }));
  assert.deepEqual(spawned.map(started), [], "a call to the turned-off foo started a process");
});

// ---- AC4 ---------------------------------------------------------------------

test("AC4: a save of the read list clears a stale grant under foo-2 and keeps foo's", () => {
  fresh();
  givenStored(pair());
  setServerPermission("foo", "always");
  setServerPermission("foo-2", "always"); // left by some other server, long gone

  const result = save(listServers());

  assert.equal(result.ok, true);
  assert.equal(serverPermission("foo"), "always", "the first entry lost its grant");
  assert.equal(serverPermission("foo-2"), "ask", "the renumbered entry inherited a stale grant");
  assert.deepEqual(
    onDisk().map((s) => [s.id, s.name]),
    [
      ["foo", "Foo"],
      ["foo-2", "Other Foo"],
    ],
  );
});

test("AC4: a later save of the unchanged list clears neither foo's grant nor one then given to foo-2", () => {
  fresh();
  givenStored(pair());
  setServerPermission("foo", "always");
  save(listServers());
  // The scenario needs a server foo-2 to give a grant to: the first save wrote it.
  assert.deepEqual(
    onDisk().map((s) => s.id),
    ["foo", "foo-2"],
    "precondition: the first save did not write foo and foo-2",
  );

  setServerPermission("foo-2", "always"); // given after the first save
  save(listServers());

  assert.equal(serverPermission("foo"), "always", "a later save cleared foo's grant");
  assert.equal(serverPermission("foo-2"), "always", "a later save cleared a grant given to foo-2");
});

// This pins a known gap, not intended behaviour: the stale grant is cleared
// only by the first panel save, so until then it applies. Recorded in KYB-692.
test("AC9 (known gap, KYB-692-security-review.md): before any save, a stale grant under foo-2 still applies to the renumbered entry", () => {
  fresh();
  givenStored(pair());
  setServerPermission("foo-2", "always"); // left by some other server, long gone

  assert.deepEqual(
    listServers().map((s) => s.id),
    ["foo", "foo-2"],
    "precondition: the read did not renumber the second foo to foo-2",
  );
  assert.equal(
    serverPermission("foo-2"),
    "always",
    "known gap recorded in KYB-692 (KYB-692-security-review.md): the stale grant applies until the first " +
      "panel save clears it; if this now fails because the consent path asks for a renumbered id, that is " +
      "the rejected option 2, see KYB-692 before changing this test",
  );
});

// ---- AC5 ---------------------------------------------------------------------

/** A list with no duplicates, one id of which looks like a renumbered one. */
const unique = () => [
  { id: "foo", name: "Foo", command: "npx", args: ["-y", "foo-mcp"], env: { KYB_W: "one" }, enabled: true },
  { id: "foo-2", name: "Foo two", command: "uvx", args: ["two-mcp"], cwd: "/srv/two", enabled: false },
  { id: "bar", name: "Bar", command: "bar", args: [], env: {}, enabled: true },
];

/**
 * The bytes `main` at 4243d5a writes when `unique()`, stored as above, is saved
 * through the same handler with this file's fake store. Captured by running
 * that save on a checkout of 4243d5a.
 */
const MAIN_BYTES = [
  "{",
  '  "servers": [',
  "    {",
  '      "id": "foo",',
  '      "name": "Foo",',
  '      "command": "npx",',
  '      "args": [',
  '        "-y",',
  '        "foo-mcp"',
  "      ],",
  '      "env": {',
  '        "KYB_W": "kyb:v1:RU5DKG9uZSk="',
  "      },",
  '      "enabled": true',
  "    },",
  "    {",
  '      "id": "foo-2",',
  '      "name": "Foo two",',
  '      "command": "uvx",',
  '      "args": [',
  '        "two-mcp"',
  "      ],",
  '      "cwd": "/srv/two",',
  '      "enabled": false',
  "    },",
  "    {",
  '      "id": "bar",',
  '      "name": "Bar",',
  '      "command": "bar",',
  '      "args": [],',
  '      "env": {},',
  '      "enabled": true',
  "    }",
  "  ]",
  "}",
].join("\n");

test("AC5: a list with unique ids reads unchanged, its save clears no grant, and writes main's bytes", () => {
  fresh();
  givenStored(unique());
  assert.deepEqual(listServers(), unique(), "reading a list with unique ids changed it");

  setServerPermission("foo", "always");
  setServerPermission("foo-2", "never");
  setServerPermission("bar", "always");
  const grants = perms();

  const result = save(listServers());

  assert.equal(result.ok, true);
  assert.deepEqual(perms(), grants, "a save of a list with unique ids changed the grants");
  assert.equal(readFileSync(configPath(), "utf8"), MAIN_BYTES, "the save wrote other bytes than main writes");
});

// ---- AC8 ---------------------------------------------------------------------

test("AC8: the reveal call for foo-2 opens Other Foo's value, and for foo opens Foo's", () => {
  fresh();
  givenStored(pair());
  assert.deepEqual(reveal("foo-2", "KYB_W"), { ok: true, value: "two" });
  assert.deepEqual(reveal("foo", "KYB_W"), { ok: true, value: "one" });
});
