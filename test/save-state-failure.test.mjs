import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * KYB-638: a state save that fails must reach the renderer, through the
 * REGISTERED `studio:saveState` handler, invoked the way `ipcMain` invokes it.
 *
 * It used to resolve with nothing whether the file was written or not, so the
 * renderer could never say that changes were not being kept. It now resolves
 * with the outcome. It resolves rather than rejects because an Error does not
 * survive the IPC boundary (see test/mcp-ipc-handlers.test.mjs), and because a
 * failed save must still never throw into whatever triggered it.
 *
 * Does NOT prove anything about Electron's real round trip; the clone below is
 * the favourable model of it, and a plain object of strings is the shape that
 * survives the unfavourable one too.
 */

const dir = mkdtempSync(join(tmpdir(), "kyb-638-ipc-"));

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

// `ipc.ts` reaches `voice.ts`, which pulls this in. It imports named bindings
// from `electron` as ESM, which the real CommonJS package will not give it.
mock.module("@electron-toolkit/utils", {
  exports: { electronApp: {}, optimizer: {}, is: { dev: false } },
});

const handlers = new Map();
const { registerIpc } = await import("../src/main/ipc.ts");
registerIpc();

const invoke = (channel, ...args) => {
  const handler = handlers.get(channel);
  assert.ok(handler, `nothing was registered for ${channel}`);
  return handler({ sender: null }, ...args);
};

const target = join(dir, "conversations.json");

test("a save that is written reports success, and the file holds the value", async (t) => {
  const errors = t.mock.method(console, "error", () => {});
  const result = await invoke("studio:saveState", { name: "conversations.json", value: { n: 1 } });
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(structuredClone(result), result, "the result does not survive a clone");
  assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), { n: 1 });
  assert.equal(errors.mock.callCount(), 0, "a good save logged an error");
});

test("a save that can never be written reports the failure and its reason, still logs it, and keeps the old file", {
  skip: process.platform !== "win32" && process.getuid?.() === 0 && "root ignores directory permissions",
}, async (t) => {
  writeFileSync(target, JSON.stringify({ n: "old" }), "utf8");
  // POSIX: a read-only directory refuses the temp file; a read-only file would
  // not stop the rename. Windows: the read-only attribute on the file refuses
  // the rename with EPERM, after writeAtomic's retries.
  if (process.platform === "win32") {
    chmodSync(target, 0o444);
    t.after(() => chmodSync(target, 0o666));
  } else {
    chmodSync(dir, 0o555);
    t.after(() => chmodSync(dir, 0o755));
  }
  const errors = t.mock.method(console, "error", () => {});

  const result = await invoke("studio:saveState", { name: "conversations.json", value: { n: "new" } });

  assert.equal(result?.ok, false, `the failure did not reach the caller: ${JSON.stringify(result)}`);
  assert.match(result.error, process.platform === "win32" ? /EPERM/ : /EACCES/);
  assert.deepEqual(structuredClone(result), result, "the result does not survive a clone");
  assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), { n: "old" }, "the old file was not kept");
  const logged = errors.mock.calls.map((c) => c.arguments.join(" "));
  assert.ok(
    logged.some((l) => l.startsWith("[state] could not save conversations.json: ")),
    `the failure was not logged: ${JSON.stringify(logged)}`,
  );
});
