import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { routeGroupSignals } from "./helpers/fake-group-signals.mjs";

/**
 * KYB-708: the marker as `ensure` spawns it and reads it back, with a scripted
 * child so the argv, the environment and the exact read boundaries are visible.
 *
 * The real-shell cases, with a noisy profile, are in
 * kyb-708-profile-marker.test.mjs. This file covers what a real pipe cannot be
 * made to show on demand: that each start gets its own marker, that the child's
 * environment carries none, and what the panel sees while the marker is still
 * arriving in two reads.
 */

const dir = mkdtempSync(join(tmpdir(), "kyb-708-wiring-"));

writeFileSync(
  join(dir, "local-mcp.json"),
  JSON.stringify({
    servers: ["twice", "outside", "split", "no-marker-yet"].map((id) => ({
      id,
      name: `Probe ${id}`,
      command: "npx",
      args: ["-y", "probe-mcp"],
      enabled: true,
    })),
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

const spawned = [];
// The fakes' pids are made up: a stop's group signal goes to the fake, not to
// whatever real process group has that id (KYB-712).
routeGroupSignals(spawned);
// Distinct pids: a group signal carries only the pid.
let fakePids = 0;

mock.module("node:child_process", {
  exports: {
    spawn: (file, args, options) => {
      const child = new EventEmitter();
      child.file = file;
      child.args = args;
      child.options = options;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.pid = 4708 + fakePids++;
      child.killed = false;
      child.kill = () => {
        child.killed = true;
        return true;
      };
      // Answers anything with an id, so the handshake completes and the
      // server stays "running" for `serverStatus`.
      child.stdin = Object.assign(new EventEmitter(), {
        write: (payload) => {
          for (const line of String(payload).split("\n")) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            const message = JSON.parse(trimmed);
            if (typeof message.id !== "number") continue;
            const result = message.method === "tools/list" ? { tools: [{ name: "ping" }] } : {};
            const reply = JSON.stringify({ jsonrpc: "2.0", id: message.id, result });
            setImmediate(() => child.stdout.emit("data", Buffer.from(`${reply}\n`, "utf8")));
          }
          return true;
        },
      });
      spawned.push(child);
      return child;
    },
  },
});

const { callServer, serverStatus, stopAll } = await import("../src/main/localMcp.ts");

/** Run `fn` on Linux with `SHELL` set to `shell`, restoring both afterwards. */
async function onLinuxWith(shell, fn) {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  const had = Object.prototype.hasOwnProperty.call(process.env, "SHELL");
  const original = process.env.SHELL;
  Object.defineProperty(process, "platform", { value: "linux", configurable: true });
  process.env.SHELL = shell;
  try {
    return await fn();
  } finally {
    Object.defineProperty(process, "platform", platform);
    if (had) process.env.SHELL = original;
    else delete process.env.SHELL;
  }
}

/** Start one server through a real call, and return the child it spawned. */
async function start(serverId, shell = "/bin/bash") {
  spawned.length = 0;
  const result = await onLinuxWith(shell, () => callServer({ serverId, method: "tools/list" }));
  assert.deepEqual(result, { tools: [{ name: "ping" }] }, "the handshake should have completed");
  assert.equal(spawned.length, 1, "starting one server should spawn once");
  return spawned[0];
}

/** The marker a child's script will print. */
function markerOf(child) {
  const found = /KYB-SHELL-READY-[0-9a-f]{32}/.exec(child.args[1] ?? "");
  assert.ok(found, `no marker in the script: ${JSON.stringify(child.args)}`);
  return found[0];
}

const say = (child, text) => child.stderr.emit("data", Buffer.from(text, "utf8"));

test("KYB-708 AC6: two starts of one server use different markers, and neither is in the environment", async () => {
  const first = await start("twice");
  stopAll();
  const second = await start("twice");
  stopAll();

  const a = markerOf(first);
  const b = markerOf(second);
  assert.notEqual(a, b, "the same marker was used twice");

  for (const child of [first, second]) {
    const env = child.options.env;
    assert.ok(env && typeof env === "object", "the child was spawned with no environment");
    for (const [key, value] of Object.entries(env)) {
      for (const marker of [a, b, "KYB-SHELL-READY"]) {
        assert.equal(String(value).includes(marker), false, `env ${key} carries the marker`);
        assert.equal(key.includes(marker), false, `env key ${key} carries the marker`);
      }
    }
  }
});

test("KYB-708 AC5: through ensure, a shell outside the allow-list is spawned with today's argv", async () => {
  const child = await start("outside", "/opt/kyb-708/kybsh");
  stopAll();
  assert.equal(child.file, "/opt/kyb-708/kybsh");
  assert.deepEqual(child.args, ["-lc", "npx -y probe-mcp"]);
});

test("KYB-708 AC1, AC6: a marker arriving in two reads drops the profile and is never shown, even half-read", async () => {
  const child = await start("split");
  try {
    const marker = markerOf(child);
    const half = marker.slice(0, 20);

    // The profile's lines, its unfinished last line, and the newline the
    // script prints first, then the first part of the marker.
    say(child, "KYB-708-PROFILE-LINE https://profile.example.test/x\nKYB-708-PROFILE-TAIL");
    say(child, `\n${half}`);
    let status = serverStatus("split");
    assert.equal(
      status.log.some((l) => l.includes("KYB-SHELL-READY")),
      false,
      `half a marker is shown: ${JSON.stringify(status.log)}`,
    );
    // Before the marker arrives nothing is dropped.
    assert.deepEqual(status.log, ["KYB-708-PROFILE-LINE https://profile.example.test/x", "KYB-708-PROFILE-TAIL"]);

    // The rest of the marker, then the server's own words.
    say(child, `${marker.slice(20)}\nTo sign in, visit https://server.example.test/kyb-708\nKYB-708-SERVER-HELD`);
    status = serverStatus("split");
    assert.deepEqual(status.log, ["To sign in, visit https://server.example.test/kyb-708", "KYB-708-SERVER-HELD"]);
    assert.equal(status.signInUrl, "https://server.example.test/kyb-708");
  } finally {
    stopAll();
  }
});

test("KYB-708 AC4: before the marker, a held line that is not part of it is still shown", async () => {
  const child = await start("no-marker-yet");
  try {
    say(child, "KYB-708-PROFILE-SAYS https://profile.example.test/held");
    const status = serverStatus("no-marker-yet");
    assert.deepEqual(status.log, ["KYB-708-PROFILE-SAYS https://profile.example.test/held"]);
    assert.equal(status.signInUrl, "https://profile.example.test/held");
  } finally {
    stopAll();
  }
});
