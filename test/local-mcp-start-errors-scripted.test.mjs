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
 *
 * KYB-707 uses the same scripted child for a write to a server that has
 * already exited: its stdin emits EPIPE on the first write, a tick later as a
 * real pipe does, and then the child exits with code 3.
 */

const dir = mkdtempSync(join(tmpdir(), "kyb-start-errors-scripted-"));

writeFileSync(
  join(dir, "local-mcp.json"),
  JSON.stringify({
    servers: [
      { id: "scripted", name: "Scripted Server", command: "probe-mcp", args: [], enabled: true },
      { id: "epipe-quiet", name: "Quiet Pipe Server", command: "probe-epipe-quiet", args: [], enabled: true },
      { id: "epipe-said", name: "Last Words Server", command: "probe-epipe-said", args: [], enabled: true },
    ],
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

// KYB-707: what each EPIPE server writes to stderr before its stdin fails.
const LAST_WORDS = ["KYB-707-LAST-ONE-w4p8", "KYB-707-LAST-TWO-w4p8"];
const EPIPE_SCRIPTS = [
  { command: "probe-epipe-quiet", said: [] },
  { command: "probe-epipe-said", said: LAST_WORDS },
];
// One entry per scripted EPIPE: how many `error` listeners the child's stdin
// had at the moment the error was emitted.
const epipes = [];

/**
 * The child's stdin fails as a pipe to an exited process does: the write
 * returns, and a tick later the stream emits EPIPE. The child exits a tick
 * after that. The exit is queued before the emit, because with no listener
 * the emit throws out of this callback.
 */
function failWithEpipe(child, said) {
  setImmediate(() => {
    if (said.length) child.stderr.emit("data", Buffer.from(`${said.join("\n")}\n`, "utf8"));
    setImmediate(() => child.emit("exit", 3, null));
    epipes.push({ listeners: child.stdin.listenerCount("error") });
    const error = Object.assign(new Error("write EPIPE"), { errno: -32, code: "EPIPE", syscall: "write" });
    child.stdin.emit("error", error);
  });
}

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
      const epipe = EPIPE_SCRIPTS.find((script) => args.join(" ").includes(script.command));
      let failed = false;
      child.stdin = Object.assign(new EventEmitter(), {
        // On the first request: stderr first, then the spawn error, which is
        // the order this case exists to cover.
        write: () => {
          if (failed) return true;
          failed = true;
          if (epipe) {
            failWithEpipe(child, epipe.said);
            return true;
          }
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
      });
      spawned.push(child);
      return child;
    },
  },
});

const { executeLocalAction, relayErrorPayload } = await import("../src/main/localExec.ts");
const { authenticate, callServer, testServer } = await import("../src/main/localMcp.ts");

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

// ── KYB-707: a write to a server that has already exited ────────────────────

/**
 * Run `fn`, and collect every uncaught exception thrown while it runs. This
 * does not contain one: node:test's own handler still fails and ends the
 * running test first. The list is what the assertions check if it does not.
 */
async function collectingUncaught(fn) {
  const uncaught = [];
  const onUncaught = (error) => uncaught.push(error);
  process.on("uncaughtException", onUncaught);
  try {
    const outcome = await fn().then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    // One more turn of the loop, so that anything thrown alongside the exit is in.
    await new Promise((resolve) => setImmediate(resolve));
    return { ...outcome, uncaught };
  } finally {
    process.off("uncaughtException", onUncaught);
  }
}

test("KYB-707 AC1: an EPIPE on the initialize write is not thrown", async () => {
  epipes.length = 0;
  const { error, uncaught } = await collectingUncaught(() =>
    callServer({ serverId: "epipe-quiet", method: "tools/list" }),
  );
  assert.equal(epipes.length, 1, "the scripted stdin did not fail exactly once");
  assert.equal(epipes[0].listeners > 0, true, "nothing listened for errors on stdin when the EPIPE arrived");
  assert.deepEqual(
    uncaught.map((e) => e?.message),
    [],
    "the EPIPE was thrown as an uncaught exception",
  );
  assert.ok(error, "callServer resolved for a server that exited");
});

test("KYB-707 AC2: the call still fails with KYB-703's sentence", async () => {
  const { error } = await collectingUncaught(() => callServer({ serverId: "epipe-quiet", method: "tools/list" }));
  assert.ok(error, "callServer resolved for a server that exited");
  assert.equal(error.message, "Quiet Pipe Server exited (3) before answering.");
});

test("KYB-707 AC3: Test shows both of the server's last lines and no EPIPE", async () => {
  epipes.length = 0;
  const { value } = await collectingUncaught(() => testServer("epipe-said"));
  assert.equal(epipes.length, 1, "the scripted stdin did not fail exactly once");
  assert.equal(value?.ok, false);
  assert.equal(typeof value.error, "string");
  for (const line of LAST_WORDS) {
    assert.equal(value.error.includes(line), true, `Test shows: ${value.error}`);
  }
  assert.equal(value.error.includes("EPIPE"), false, `Test shows: ${value.error}`);
});
