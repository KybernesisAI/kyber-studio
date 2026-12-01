import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * KYB-703 AC5, the half a real spawn cannot drive: stderr already buffered
 * when `child.on("error")` fires.
 *
 * A real spawn failure produces no stderr first, so this scripts the child, as
 * local-mcp-spawn-wiring.test.mjs does. The child writes distinctive lines to
 * stderr and then emits the error Node emits for a missing shell, whose message
 * names the program it tried to run. Neither may reach the relayed body.
 *
 * Platform-neutral: the scripted error names whatever file `spawn` was given,
 * `$SHELL` on POSIX and `ComSpec` on Windows, and both are pointed at the same
 * distinctive path.
 */

const dir = mkdtempSync(join(tmpdir(), "kyb-start-errors-scripted-"));

writeFileSync(
  join(dir, "local-mcp.json"),
  JSON.stringify({
    servers: [{ id: "scripted", name: "Scripted Server", command: "probe-mcp", args: [], enabled: true }],
  }),
);

mock.module("electron", {
  exports: {
    app: { getPath: () => dir },
    shell: { openExternal: async () => {} },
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

const BUFFERED = ["KYB-BUFFERED-ONE-k3m9", "KYB-BUFFERED-TWO-k3m9"];
const SHELL_PATH = "/kyb-ac5-scripted-dir-k3m9/kyb-ac5-scripted-shell-k3m9";
const spawned = [];

mock.module("node:child_process", {
  exports: {
    spawn: (file, args, options) => {
      const child = new EventEmitter();
      child.file = file;
      child.args = args;
      child.options = options;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.killed = false;
      child.kill = () => {
        child.killed = true;
        return true;
      };
      let failed = false;
      child.stdin = {
        // On the first request: stderr first, then the spawn error, which is
        // the order this case exists to cover.
        write: () => {
          if (failed) return true;
          failed = true;
          setImmediate(() => {
            child.stderr.emit("data", Buffer.from(`${BUFFERED.join("\n")}\n`, "utf8"));
            const error = Object.assign(new Error(`spawn ${file} ENOENT`), {
              code: "ENOENT",
              errno: -2,
              syscall: `spawn ${file}`,
              path: file,
            });
            child.emit("error", error);
          });
          return true;
        },
      };
      spawned.push(child);
      return child;
    },
  },
});

const { executeLocalAction, relayErrorPayload } = await import("../src/main/localExec.ts");
const { authenticate } = await import("../src/main/localMcp.ts");

async function withShell(fn) {
  const saved = { SHELL: process.env.SHELL, ComSpec: process.env.ComSpec };
  process.env.SHELL = SHELL_PATH;
  process.env.ComSpec = SHELL_PATH;
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("KYB-703 AC5: buffered stderr and the shell's path stay off the wire when the spawn fails", async () => {
  spawned.length = 0;
  const body = await withShell(async () => {
    try {
      await executeLocalAction("local-mcp", { server: "scripted", method: "tools/list" });
    } catch (error) {
      return relayErrorPayload("req-1", error);
    }
    assert.fail("the scripted server answered");
  });

  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].file, SHELL_PATH, "the scripted child was not spawned through the planted shell");
  const wire = JSON.stringify(body);
  for (const forbidden of [...BUFFERED, "KYB-BUFFERED", SHELL_PATH, "kyb-ac5-scripted-dir-k3m9", "kyb-ac5-scripted-shell-k3m9"]) {
    assert.equal(wire.includes(forbidden), false, `\`${forbidden}\` reached the relayed body: ${wire}`);
  }
  assert.equal(body.error, "Scripted Server could not start.");
});

test("KYB-703 fix: the panel still shows Node's reason when the spawn fails", async () => {
  const result = await withShell(() => authenticate("scripted"));
  assert.equal(result.ok, false);
  assert.equal(result.message.includes("ENOENT"), true, `Connect shows: ${result.message}`);
});
