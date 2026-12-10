import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * KYB-712: stopping a local MCP server ends it, whatever the login shell does
 * with the command line.
 *
 * Servers start through `$SHELL -lc`. bash hands its pid over to the last
 * command of a simple line, so signalling the pid Studio holds reaches the
 * server. dash does not hand over, and neither does bash for a line whose last
 * command is not the server (`<server>; true`): the pid Studio holds is the
 * shell, the signal ends the shell, and the server is left running with its
 * credentials in its environment. Stopping the server's process group reaches
 * it in every case.
 *
 * Driven through real children and the public functions the app calls:
 * `testServer` to start a server, then `stopAll` (what quitting runs) or
 * `saveServers` (switching a server off, or removing it). Nothing here imports
 * anything new, so this file also runs against the merge base's `src`, where
 * the dash and `; true` cases fail.
 *
 * The server is written for node, run by its full path because a login shell's
 * PATH may not have node on it. It records its pid, and on SIGTERM writes a
 * line to a file and exits. It keeps itself alive with a timer rather than by
 * waiting on stdin: stdin closes when the shell exits, and a server that quit
 * on that would hide a shell killed while the server was not.
 *
 * POSIX only: on Windows the shell is `cmd.exe` and `taskkill /T` already walks
 * the tree, which platform-shell.test.mjs covers.
 */

const posixOnly = process.platform === "win32" ? "POSIX shells; Windows runs cmd.exe and taskkill /T" : false;
// /bin/sh is dash on Debian-family Linux, which is where the defect lives. On
// macOS /bin/sh is bash in sh mode, so the sh cases there run as a second bash.
const dashSkip = existsSync("/bin/sh") ? false : "/bin/sh is not installed here";

const dir = mkdtempSync(join(tmpdir(), "kyb-712-stop-"));
const home = join(dir, "home");
mkdirSync(home);

mock.module("electron", {
  exports: {
    app: { getPath: () => home },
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

const { saveServers, stopAll, testServer } = await import("../src/main/localMcp.ts");

// ── the server ──────────────────────────────────────────────────────────────

const SCRIPT = join(dir, "kyb-712-mcp-server.cjs");
writeFileSync(
  SCRIPT,
  `const fs = require("node:fs");
const [pidFile, termFile] = process.argv.slice(2);
fs.writeFileSync(pidFile, String(process.pid));
process.on("SIGTERM", () => { fs.writeFileSync(termFile, "SIGTERM\\n"); process.exit(0); });
setInterval(() => {}, 1_000);
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf("\\n")) !== -1) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    if (typeof message.id !== "number") continue;
    const result = message.method === "tools/list" ? { tools: [{ name: "ping" }] } : {};
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
  }
});
// Stays up when stdin closes: see the file's docblock.
process.stdin.on("error", () => {});
`,
);

let serial = 0;

/**
 * A fresh server entry whose command line is the server, optionally followed
 * by `suffix` (for example `; true`). Returns the entry and where it records
 * its pid and its SIGTERM.
 */
function fixture(suffix = "") {
  const n = ++serial;
  const pidFile = join(dir, `server-${n}.pid`);
  const termFile = join(dir, `server-${n}.term`);
  const args = [SCRIPT, pidFile, termFile];
  if (suffix) args.push(...suffix.trim().split(/\s+/));
  return {
    entry: { id: `kyb712-${n}`, name: `KYB 712 server ${n}`, command: process.execPath, args, enabled: true },
    pidFile,
    termFile,
  };
}

/** Whether `pid` is still a live process. */
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

async function goneWithin(pid, ms) {
  const deadline = Date.now() + ms;
  while (alive(pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  return !alive(pid);
}

/**
 * Start `entry` under `shell` through `testServer`, return the server's pid,
 * and leave it running. `HOME` holds no profile, so nothing but the server
 * speaks.
 */
async function started(shell, entry, pidFile) {
  const saved = { HOME: process.env.HOME, SHELL: process.env.SHELL };
  process.env.HOME = home;
  process.env.SHELL = shell;
  try {
    const checked = await testServer(entry.id);
    assert.deepEqual(checked, { ok: true, tools: ["ping"] }, "the server should have answered and stayed up");
  } finally {
    for (const key of ["HOME", "SHELL"]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
  const pid = Number(readFileSync(pidFile, "utf8"));
  assert.equal(Number.isInteger(pid) && pid > 0, true, `no pid recorded: ${pid}`);
  assert.equal(alive(pid), true, "the server was not running before it was stopped");
  return pid;
}

/** Run one case: save `entries`, start the first, stop it with `stop`, and check it is gone. */
async function stopsWithin2s({ shell, suffix = "", stop, label }) {
  const { entry, pidFile, termFile } = fixture(suffix);
  let pid;
  try {
    saveServers([entry]);
    pid = await started(shell, entry, pidFile);
    stop(entry);
    assert.equal(await goneWithin(pid, 2_000), true, `server pid ${pid} is still alive 2 s after ${label}`);
    return { termFile };
  } finally {
    // Never leave a server behind, whatever the assertions said.
    if (pid && alive(pid)) process.kill(pid, "SIGKILL");
    stopAll();
    saveServers([]);
  }
}

const QUIT = { stop: () => stopAll(), label: "stopAll()" };
const SWITCH_OFF = { stop: (entry) => saveServers([{ ...entry, enabled: false }]), label: "being switched off" };
const REMOVE = { stop: () => saveServers([]), label: "being removed" };

// ── AC1, AC2: dash ──────────────────────────────────────────────────────────

test("KYB-712 AC1 (sh): quitting ends a server started through /bin/sh within 2 seconds", { skip: posixOnly || dashSkip }, async () => {
  await stopsWithin2s({ shell: "/bin/sh", ...QUIT });
});

test("KYB-712 AC2 (sh): switching off a server started through /bin/sh ends it within 2 seconds", { skip: posixOnly || dashSkip }, async () => {
  await stopsWithin2s({ shell: "/bin/sh", ...SWITCH_OFF });
});

test("KYB-712 AC2 (sh): removing a server started through /bin/sh ends it within 2 seconds", { skip: posixOnly || dashSkip }, async () => {
  await stopsWithin2s({ shell: "/bin/sh", ...REMOVE });
});

// ── AC3: bash, a line whose last command is not the server ──────────────────

test("KYB-712 AC3 (bash): quitting ends a server whose command line ends `; true` within 2 seconds", { skip: posixOnly }, async () => {
  await stopsWithin2s({ shell: "/bin/bash", suffix: "; true", ...QUIT });
});

// ── AC4: bash, as today ─────────────────────────────────────────────────────

test("KYB-712 AC4 (bash): quitting still ends a server started through /bin/bash within 2 seconds", { skip: posixOnly }, async () => {
  await stopsWithin2s({ shell: "/bin/bash", ...QUIT });
});

test("KYB-712 AC4 (bash): switching off still ends a server started through /bin/bash within 2 seconds", { skip: posixOnly }, async () => {
  await stopsWithin2s({ shell: "/bin/bash", ...SWITCH_OFF });
});

// ── AC5: SIGTERM first ──────────────────────────────────────────────────────

for (const shell of [
  { name: "bash", path: "/bin/bash", skip: posixOnly },
  { name: "sh", path: "/bin/sh", skip: posixOnly || dashSkip },
]) {
  test(`KYB-712 AC5 (${shell.name}): a stopped server is sent SIGTERM, its chance to clean up`, { skip: shell.skip }, async () => {
    const { termFile } = await stopsWithin2s({ shell: shell.path, ...QUIT });
    assert.equal(existsSync(termFile) ? readFileSync(termFile, "utf8") : "(nothing)", "SIGTERM\n");
  });
}

test.after(() => rmSync(dir, { recursive: true, force: true }));
