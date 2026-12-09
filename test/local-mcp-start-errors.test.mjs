import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";

/**
 * What a local MCP server's failure to start says, and to whom (KYB-703, KYB-702).
 *
 * Driven through real child processes and the real functions: `executeLocalAction`
 * as the relay calls it, `relayErrorPayload` for the exact body a remote agent
 * reads, and `testServer` and `authenticate` for what the panel shows. Only the
 * network call is absent.
 *
 * The rule under test is "say more in the panel, less on the wire". Nothing a
 * server writes to stderr, and no path from `local-mcp.json` or the shell, may
 * reach the relayed body; the panel must still show the server's last words.
 *
 * Studio runs a server as `[command, ...args].join(" ")` through `$SHELL -lc`,
 * and the form stores the command line split on whitespace. `asForm` does the
 * same, so every line below is quote-free and reaches the shell as written.
 *
 * Every server that exits first reads one line, `read x;`, so it is still
 * running when the handshake is written to its stdin, with one exception: the
 * KYB-703 AC6 server whose stored command is a missing path itself. The shell
 * exits at once, and the handshake write can fail with EPIPE. Before KYB-707
 * nothing in `localMcp.ts` listened for errors on stdin, so that EPIPE was
 * thrown as an uncaught exception and failed whichever test was running at
 * random. That case was dropped for it, and is back since KYB-707's listener.
 *
 * POSIX only: the lines are POSIX shell, and on Windows the shell is `cmd.exe`
 * and `SHELL` is not read. The scripted-child case for KYB-703 AC5 is in
 * local-mcp-start-errors-scripted.test.mjs, because it mocks `child_process`.
 */

const posixOnly = { skip: process.platform === "win32" ? "POSIX shell lines; Windows runs cmd.exe" : false };

const dir = mkdtempSync(join(tmpdir(), "kyb-start-errors-"));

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

const { executeLocalAction, relayErrorPayload } = await import("../src/main/localExec.ts");
const { authenticate, callServer, listServers, saveServers, testServer } = await import(
  "../src/main/localMcp.ts"
);

/** The command line split as the form splits it. */
const asForm = (line) => {
  const [command, ...args] = line.trim().split(/\s+/);
  return { command, args };
};

// ── fixtures ────────────────────────────────────────────────────────────────

// Distinctive lines a server writes to stderr. Each one is unique, so finding
// any of them in a body is unambiguous.
const LINE_A = "KYB-LINE-A-q7v2";
const LINE_B = "KYB-LINE-B-q7v2";
const MANY = Array.from({ length: 30 }, (_, i) => `KYB-MANY-${String(i + 1).padStart(2, "0")}-q7v2`);
const LONG_HEAD = "KYB-LONG-HEAD-q7v2";
const LONG_MIDDLE = "KYB-LONG-MIDDLE-q7v2";
const LONG_TAIL = "KYB-LONG-TAIL-q7v2";
const LONG = `${LONG_HEAD}${"x".repeat(6_000)}${LONG_MIDDLE}${"y".repeat(6_000)}${LONG_TAIL}`;
const BARE = "KYB-NO-NEWLINE-q7v2";

// KYB-709 AC2: one stderr line of exactly 200,000 bytes, written in one write.
// A real pipe hands that to the reader in several chunks (four or five on
// Linux), which is what splits it; a line that fits in two chunks keeps its
// head without any fix, so the size is fixed rather than "large". Written by
// node, by its full path, because a quote-free shell line cannot promise a
// single write and the login shell's PATH may not have node on it.
const HUGE_HEAD = "KYB-709-HUGE-HEAD-n5c1";
const HUGE_MIDDLE = "KYB-709-HUGE-MIDDLE-n5c1";
const HUGE_TAIL = "KYB-709-HUGE-TAIL-n5c1";
const HUGE_BYTES = 200_000;
const hugePad = HUGE_BYTES - HUGE_HEAD.length - HUGE_MIDDLE.length - HUGE_TAIL.length;
const HUGE = `${HUGE_HEAD}${"h".repeat(Math.floor(hugePad / 2))}${HUGE_MIDDLE}${"t".repeat(Math.ceil(hugePad / 2))}${HUGE_TAIL}`;
const HUGE_SCRIPT = join(dir, "kyb-709-huge-line.cjs");
writeFileSync(
  HUGE_SCRIPT,
  `process.stderr.write(${JSON.stringify(`${HUGE}\n`)});\nprocess.exitCode = 3;\n`,
);

// A path that a command names and that does not exist (KYB-703 AC6).
const MISSING_COMMAND = join(dir, "kyb-ac6-cmd-dir-zq", "kyb-ac6-missing-bin-zq");
// A working folder that exists and that the server prints (KYB-703 AC6).
const PRINTED_FOLDER = join(dir, "kyb-ac6-folder-zq", "kyb-ac6-printed-zq");
mkdirSync(PRINTED_FOLDER, { recursive: true });

// Working folders for KYB-702. The secret-looking names stand in for a home
// folder and a username.
const GONE_FOLDER = join(dir, "kyb-secret-user-name", "kyb-secret-project");
const FILE_FOLDER = join(dir, "kyb-secret-file-owner", "kyb-secret-file.txt");
mkdirSync(join(dir, "kyb-secret-file-owner"), { recursive: true });
writeFileSync(FILE_FOLDER, "not a folder\n");
const GOOD_FOLDER = join(dir, "kyb-good-folder");
mkdirSync(GOOD_FOLDER, { recursive: true });

// A shell that does not exist (KYB-703 AC5, KYB-702 AC4).
const MISSING_SHELL = join(dir, "kyb-ac5-shell-dir-zq", "kyb-ac5-missing-shell-zq");

const server = (id, name, line, extra = {}) => ({ id, name, ...asForm(line), enabled: true, ...extra });

saveServers([
  server("one-line", "Canary Server One", `read x; echo ${LINE_B} >&2; echo ${LINE_A} >&2; exit 3`),
  server("many", "Many Lines", `read x; for n in ${MANY.map((l) => l.slice(9, 11)).join(" ")}; do echo KYB-MANY-$n-q7v2 >&2; done; exit 3`),
  server("long", "Long Line", `read x; echo ${LONG} >&2; exit 3`),
  server("bare", "No Newline", `read x; printf ${BARE} >&2; exit 3`),
  server("huge", "Huge Line", `read x; ${process.execPath} ${HUGE_SCRIPT}`),
  server("missing-command", "Missing Command", `read x; ${MISSING_COMMAND}`),
  server("missing-command-bare", "Missing Command Bare", MISSING_COMMAND),
  server("prints-folder", "Prints Folder", "read x; pwd >&2; exit 3", { cwd: PRINTED_FOLDER }),
  server("plain", "Plain Server", "read x; exit 3"),
  server("gone-folder", "Gone Folder", "pwd >&2; exit 1", { cwd: GONE_FOLDER }),
  server("file-folder", "File Folder", "pwd >&2; exit 1", { cwd: FILE_FOLDER }),
  server("good-folder-bad-command", "Good Folder", "read x; kyb-702-no-such-command-zq", { cwd: GOOD_FOLDER }),
  server("no-folder-bad-command", "No Folder", "read x; kyb-702-no-such-command-zq"),
  server("good-folder-shell", "Good Folder Shell", "exit 0", { cwd: GOOD_FOLDER }),
  server("no-folder-shell", "No Folder Shell", "exit 0"),
]);

test("the fixtures were stored as the form stores them", () => {
  const stored = listServers();
  assert.equal(stored.find((s) => s.id === "gone-folder")?.cwd, GONE_FOLDER);
  assert.equal(stored.find((s) => s.id === "file-folder")?.cwd, FILE_FOLDER);
  assert.deepEqual(
    stored.filter((s) => s.id === "missing-command-bare").map((s) => ({ command: s.command, args: s.args })),
    [{ command: MISSING_COMMAND, args: [] }],
  );
  assert.deepEqual(stored.find((s) => s.id === "one-line")?.args, ["x;", "echo", LINE_B, ">&2;", "echo", LINE_A, ">&2;", "exit", "3"]);
  assert.deepEqual(stored.find((s) => s.id === "huge")?.args, ["x;", process.execPath, HUGE_SCRIPT]);
  assert.equal(Buffer.byteLength(HUGE, "utf8"), HUGE_BYTES, "the KYB-709 AC2 line is not 200,000 bytes");
});

/** Call a server exactly as the relay does, and return the error and the body it would post. */
async function relayed(serverId) {
  try {
    await executeLocalAction("local-mcp", { server: serverId, method: "tools/list" });
  } catch (error) {
    return { error, body: relayErrorPayload("req-1", error) };
  }
  assert.fail(`${serverId} answered, and every server here is built to fail`);
}

/** Run `fn` with `SHELL` pointed somewhere else, and put it back. */
async function withShell(shell, fn) {
  const had = Object.prototype.hasOwnProperty.call(process.env, "SHELL");
  const original = process.env.SHELL;
  process.env.SHELL = shell;
  try {
    return await fn();
  } finally {
    if (had) process.env.SHELL = original;
    else delete process.env.SHELL;
  }
}

/** Every path segment of `path` below the temp folder, each distinctive. */
function partsBelowTmp(path) {
  return relative(tmpdir(), path).split(sep).filter(Boolean);
}

function assertAbsent(text, forbidden, where) {
  for (const part of forbidden) {
    assert.equal(text.includes(part), false, `${where} carries \`${part.slice(0, 40)}\`: ${text.slice(0, 300)}`);
  }
}

/**
 * Call `fn` from inside a macrotask, as `ipcMain.handle` calls `testServer`
 * and `authenticate`, and report whether it settled within `ms` by this test's
 * own clock (not the 180-second handshake timeout). `fn` is called
 * synchronously inside the `setImmediate` callback: wrapping it in a promise
 * first would enter it from a microtask, which is the case that hides the hang.
 */
function fromMacrotask(fn, ms = 5_000) {
  return new Promise((resolve) => {
    setImmediate(() => {
      const timer = setTimeout(() => resolve({ hung: true }), ms);
      let pending;
      try {
        pending = fn();
      } catch (error) {
        pending = Promise.reject(error);
      }
      pending.then(
        (value) => {
          clearTimeout(timer);
          resolve({ hung: false, value });
        },
        (error) => {
          clearTimeout(timer);
          resolve({ hung: false, error });
        },
      );
    });
  });
}

// ── KYB-703 ─────────────────────────────────────────────────────────────────

test("KYB-703 AC1: no line of a server's stderr reaches the relayed body", posixOnly, async () => {
  const { body } = await relayed("one-line");
  assert.equal(typeof body.error, "string");
  assertAbsent(body.error, [LINE_A, LINE_B], "the relayed body");
  // The whole body, not only `error`: a change that put the error object on the
  // wire would carry its properties as well.
  assertAbsent(JSON.stringify(body), [LINE_A, LINE_B, "KYB-LINE"], "the serialised body");
});

test("KYB-703 AC2: many lines of stderr, none of them relayed", posixOnly, async () => {
  const { body } = await relayed("many");
  assertAbsent(JSON.stringify(body), [...MANY, "KYB-MANY"], "the relayed body");
});

test("KYB-703 AC2: one very long line of stderr is not relayed", posixOnly, async () => {
  const { body } = await relayed("long");
  assertAbsent(JSON.stringify(body), [LONG_HEAD, LONG_MIDDLE, LONG_TAIL, "xxxxxxxxxx", "yyyyyyyyyy"], "the relayed body");
});

test("KYB-703 AC2: stderr with no newline at all is not relayed", posixOnly, async () => {
  const { body } = await relayed("bare");
  assertAbsent(JSON.stringify(body), [BARE, "KYB-NO-NEWLINE"], "the relayed body");
});

test("KYB-703 AC2, KYB-709 AC4: a 200,000-byte line of stderr is not relayed", posixOnly, async () => {
  const { body } = await relayed("huge");
  assertAbsent(
    JSON.stringify(body),
    [HUGE_HEAD, HUGE_MIDDLE, HUGE_TAIL, "KYB-709-HUGE", "hhhhhhhhhh", "tttttttttt"],
    "the relayed body",
  );
});

test("KYB-703 AC3: the relayed message names the server and says it exited", posixOnly, async () => {
  const { body } = await relayed("one-line");
  assert.equal(body.error.includes("Canary Server One"), true, `no server name in: ${body.error}`);
  assert.equal(/\bexited\b/.test(body.error), true, `does not say it exited: ${body.error}`);
  assert.equal(body.error, "Canary Server One exited (3) before answering.");
});

test("KYB-703 AC4: Test still shows the server's own last words", posixOnly, async () => {
  const result = await testServer("one-line");
  assert.equal(result.ok, false);
  assert.equal(typeof result.error, "string");
  assert.equal(result.error.includes(LINE_A), true, `Test shows: ${result.error}`);
});

test("KYB-709 AC2: Test shows the start of a 200,000-byte stderr line", posixOnly, async () => {
  const result = await testServer("huge");
  assert.equal(result.ok, false);
  assert.equal(typeof result.error, "string");
  assert.equal(result.error.includes(HUGE_HEAD), true, `Test shows: ${result.error.slice(0, 120)}`);
});

test("KYB-709 AC3: Test still shows stderr that ends with no newline", posixOnly, async () => {
  const result = await testServer("bare");
  assert.equal(result.ok, false);
  assert.equal(typeof result.error, "string");
  assert.equal(result.error.includes(BARE), true, `Test shows: ${result.error}`);
});

test("KYB-703 AC4: Connect still shows the server's own last words", posixOnly, async () => {
  const result = await authenticate("one-line");
  assert.equal(result.ok, false);
  assert.equal(result.message.includes(LINE_A), true, `Connect shows: ${result.message}`);
});

test("KYB-703 AC4: with nothing on stderr, Test and Connect fall back to the sentence", posixOnly, async () => {
  assert.equal((await testServer("plain")).error, "Plain Server exited (3) before answering.");
  assert.equal((await authenticate("plain")).message, "Plain Server exited (3) before answering.");
});

test("KYB-703 AC5: a spawn error names no path, the shell's included", posixOnly, async () => {
  const { body } = await withShell(MISSING_SHELL, () => relayed("no-folder-shell"));
  assertAbsent(JSON.stringify(body), [MISSING_SHELL, ...partsBelowTmp(MISSING_SHELL)], "the relayed body");
  assert.equal(body.error, "No Folder Shell could not start.");
});

test("KYB-703 fix: the panel still says why the shell could not start", posixOnly, async () => {
  const result = await withShell(MISSING_SHELL, () => authenticate("no-folder-shell"));
  assert.equal(result.message.includes("ENOENT"), true, `Connect shows: ${result.message}`);
});

test("KYB-703 AC6: a command that is a missing path does not put the path on the wire", posixOnly, async () => {
  const { body } = await relayed("missing-command");
  assertAbsent(JSON.stringify(body), [MISSING_COMMAND, ...partsBelowTmp(MISSING_COMMAND)], "the relayed body");
});

test("KYB-703 AC6: a stored command that is itself a missing path does not put the path on the wire", posixOnly, async () => {
  const { body } = await relayed("missing-command-bare");
  assertAbsent(JSON.stringify(body), [MISSING_COMMAND, ...partsBelowTmp(MISSING_COMMAND)], "the relayed body");
});

test("KYB-703 AC6: a working folder the server prints does not reach the wire", posixOnly, async () => {
  const { body } = await relayed("prints-folder");
  assertAbsent(JSON.stringify(body), [PRINTED_FOLDER, ...partsBelowTmp(PRINTED_FOLDER)], "the relayed body");
});

// ── KYB-702 ─────────────────────────────────────────────────────────────────

test("KYB-702 AC1: a missing working folder is reported as one", posixOnly, async () => {
  const { error, body } = await relayed("gone-folder");
  assert.equal(error.message, "Gone Folder could not start: its working folder does not exist.");
  assert.equal(error.message.includes("ENOENT"), false);
  // The same sentence reaches the agent and the panel.
  assert.equal(body.error, error.message);
  const connect = await authenticate("gone-folder");
  assert.equal(connect.message, "Gone Folder could not start: its working folder does not exist.");
});

test("KYB-702 AC2: a working folder that is a file is reported as not a folder", posixOnly, async () => {
  const rejection = await callServer({ serverId: "file-folder", method: "tools/list" }).then(
    () => assert.fail("a server whose working folder is a file started"),
    (error) => error,
  );
  assert.equal(rejection.message.includes("ENOTDIR"), false, `rejected with: ${rejection.message}`);
  assert.equal(rejection.message, "File Folder could not start: its working folder is not a folder.");
  const connect = await authenticate("file-folder");
  assert.equal(connect.message, "File Folder could not start: its working folder is not a folder.");
});

test("KYB-702 AC3: the folder path is never in the message, Connect's text or the relayed body", posixOnly, async () => {
  for (const [id, folder] of [
    ["gone-folder", GONE_FOLDER],
    ["file-folder", FILE_FOLDER],
  ]) {
    const forbidden = [folder, ...partsBelowTmp(folder)];
    const { error, body } = await relayed(id);
    assertAbsent(error.message, forbidden, `${id}: the rejection message`);
    assertAbsent(JSON.stringify(body), forbidden, `${id}: the relayed body`);
    const connect = await authenticate(id);
    assertAbsent(connect.message, forbidden, `${id}: Connect`);
  }
});

test("KYB-702 AC4: a command the shell cannot run is not called a folder problem", posixOnly, async () => {
  for (const id of ["good-folder-bad-command", "no-folder-bad-command"]) {
    const { error } = await relayed(id);
    // Only the folder is this criterion's business. What the sentence says
    // instead is KYB-703 AC3's, and is tested there.
    assert.equal(/working folder/i.test(error.message), false, `${id} rejected with: ${error.message}`);
  }
});

test("KYB-702 AC4: a missing shell with a good folder is not called a folder problem", posixOnly, async () => {
  for (const id of ["good-folder-shell", "no-folder-shell"]) {
    const { error } = await withShell(MISSING_SHELL, () => relayed(id));
    assert.equal(/working folder/i.test(error.message), false, `${id} rejected with: ${error.message}`);
    const connect = await withShell(MISSING_SHELL, () => authenticate(id));
    assert.equal(/working folder/i.test(connect.message), false, `${id} Connect shows: ${connect.message}`);
  }
});

// ── entered from a macrotask, as the IPC handlers enter ──────────────────────
//
// Node reports a spawn `ENOENT` on the next tick. If the handshake's pending
// call is registered any later than the spawn's own tick, a call entered from a
// macrotask finds nothing to reject it and waits out its 180-second timeout.
// Every test above enters from an async test body, a microtask, and cannot see
// that. These map to KYB-702 AC1 and KYB-703 AC5: a call that hangs has not
// "failed to start with a message".

test("KYB-702 AC1, KYB-703 AC5: from a macrotask, a missing working folder fails at once with its sentence", posixOnly, async () => {
  const call = await fromMacrotask(() => callServer({ serverId: "gone-folder", method: "tools/list" }));
  assert.equal(call.hung, false, "callServer did not settle within 5 s");
  assert.ok(call.error, "callServer resolved for a server that cannot start");
  assert.equal(call.error.message, "Gone Folder could not start: its working folder does not exist.");

  const tested = await fromMacrotask(() => testServer("gone-folder"));
  assert.equal(tested.hung, false, "testServer did not return within 5 s");
  assert.equal(tested.value?.ok, false);
  assert.equal(tested.value?.error, "Gone Folder could not start: its working folder does not exist.");
});

test("KYB-702 AC1, KYB-703 AC5: from a macrotask, a missing shell with a good folder fails at once", posixOnly, async () => {
  const call = await withShell(MISSING_SHELL, () =>
    fromMacrotask(() => callServer({ serverId: "good-folder-shell", method: "tools/list" })),
  );
  assert.equal(call.hung, false, "callServer did not settle within 5 s");
  assert.ok(call.error, "callServer resolved for a server whose shell is missing");
  assert.equal(call.error.message, "Good Folder Shell could not start.");

  const tested = await withShell(MISSING_SHELL, () => fromMacrotask(() => testServer("good-folder-shell")));
  assert.equal(tested.hung, false, "testServer did not return within 5 s");
  assert.equal(tested.value?.ok, false);
  assert.equal(tested.value?.error.includes("ENOENT"), true, `Test shows: ${tested.value?.error}`);
});
