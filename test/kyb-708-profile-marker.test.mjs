import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * KYB-708: a login profile's stderr is not the server's.
 *
 * Local MCP servers start through `$SHELL -lc`, so the user's profile runs
 * first on the same stderr pipe as the server. These tests give the shell a
 * noisy profile the way a person's machine does: `HOME` points at a temporary
 * folder holding a `.profile` (bash, sh) or `.zprofile` (zsh) that writes to
 * stderr, and `ensure` passes `process.env` to the child. Bash reads
 * `.bash_profile` before `.profile`, so none is created, except by AC11, which
 * needs bash to read a silent one and a noisy `.bashrc`.
 *
 * Everything is driven through real children and the public functions the
 * panel and the relay call: `testServer`, `authenticate`, `serverStatus`,
 * `executeLocalAction` and `relayErrorPayload`. Nothing here imports the new
 * invocation function, so this file also runs against the merge base's `src`,
 * where AC1, AC2 and AC3 fail. The spawned argv, the marker's randomness and
 * the child's environment are in kyb-708-marker-wiring.test.mjs, which mocks
 * `child_process`.
 *
 * POSIX only: on Windows the shell is `cmd.exe` and `SHELL` is not read. The
 * zsh cases run only where `/bin/zsh` exists, which is the macOS CI host.
 */

const posixOnly = process.platform === "win32" ? "POSIX shells; Windows runs cmd.exe" : false;
const zshSkip = existsSync("/bin/zsh") ? false : "/bin/zsh is not installed here; the zsh cases run where it is";

const dir = mkdtempSync(join(tmpdir(), "kyb-708-profile-"));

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
const { authenticate, saveServers, serverStatus, stopAll, testServer } = await import("../src/main/localMcp.ts");

// ── fixtures ────────────────────────────────────────────────────────────────

// Each line is distinctive, so finding any of them anywhere is unambiguous.
const PROFILE_ONE = "KYB-708-PROFILE-ONE-w4k9";
const PROFILE_TWO = "KYB-708-PROFILE-TWO-w4k9";
const PROFILE_URL = "https://profile.example.test/kyb-708-w4k9";
const PROFILE_URL_LINE = `KYB-708-PROFILE-URL-w4k9 ${PROFILE_URL}`;
const PROFILE_EARLY = "KYB-708-PROFILE-EARLY-EXIT-w4k9";
const SERVER_LINE = "KYB-708-SERVER-LINE-w4k9";
const SERVER_URL = "https://server.example.test/kyb-708-signin-w4k9";
// The prefix of every marker `localMcp.ts` generates. Searching for the
// prefix, not one marker, catches any marker however it was made.
const MARKER_PREFIX = "KYB-SHELL-READY";

// What the profile says, as shell lines.
const say = (...lines) => lines.map((l) => `echo ${l} >&2`).join("\n") + "\n";
const ONE_LINE_PROFILE = say(PROFILE_ONE);
const TWO_LINE_PROFILE = say(PROFILE_ONE, PROFILE_TWO);
const URL_PROFILE = say(PROFILE_URL_LINE);
const EARLY_EXIT_PROFILE = `${say(PROFILE_EARLY)}exit 4\n`;

// A server that speaks just enough MCP to stay up, written for node and run
// by its full path, because the login shell's PATH may not have node on it.
// `--url` prints a sign-in link on stderr at start; `--pid` records its pid
// and keeps the server running until it is stopped.
// It answers `initialize` after 200 ms, so that its stderr has been read
// before anything it answers can be: they are two pipes, and a reply read
// first would let `authenticate` look at the log before the link is in it.
const MCP_SCRIPT = join(dir, "kyb-708-mcp-server.cjs");
writeFileSync(
  MCP_SCRIPT,
  `const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i === -1 ? undefined : args[i + 1]; };
if (opt("--pid")) {
  require("node:fs").writeFileSync(opt("--pid"), String(process.pid));
  // Runs until it is stopped, not until its stdin closes: node closes the
  // pipe when the shell it spawned exits, and a server that left on that
  // would hide a shell that was killed while the server was not.
  setInterval(() => {}, 1_000);
}
if (opt("--url")) process.stderr.write("To sign in, visit " + opt("--url") + "\\n");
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
    const reply = JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n";
    if (message.method === "initialize") setTimeout(() => process.stdout.write(reply), 200);
    else process.stdout.write(reply);
  }
});
`,
);
const PID_FILE = join(dir, "kyb-708-server.pid");

/** The command line split as the form splits it. */
const asForm = (line) => {
  const [command, ...args] = line.trim().split(/\s+/);
  return { command, args };
};
const server = (id, name, line) => ({ id, name, ...asForm(line), enabled: true });

saveServers([
  // Each reads one line first, so it is still running when the handshake is
  // written to its stdin.
  server("silent", "Silent Server", "read x; exit 3"),
  server("one-line", "One Line Server", `read x; echo ${SERVER_LINE} >&2; exit 3`),
  server("early", "Early Server", "read x; exit 3"),
  server("sign-in", "Sign In Server", `${process.execPath} ${MCP_SCRIPT} --url ${SERVER_URL}`),
  server("pid", "Pid Server", `${process.execPath} ${MCP_SCRIPT} --pid ${PID_FILE}`),
]);

const SHELLS = [
  { name: "bash", path: "/bin/bash", profile: ".profile", skip: posixOnly },
  { name: "sh", path: "/bin/sh", profile: ".profile", skip: posixOnly },
  { name: "zsh", path: "/bin/zsh", profile: ".zprofile", skip: posixOnly || zshSkip },
];

// A shell outside the allow-list (AC5): `/bin/sh` under a name that is not on
// it. It still reads `.profile`, as `sh` does.
const OUTSIDE_SHELL = join(dir, "kyb-708-bin", "kybsh");
if (!posixOnly) {
  mkdirSync(join(dir, "kyb-708-bin"), { recursive: true });
  symlinkSync("/bin/sh", OUTSIDE_SHELL);
}

let homes = 0;

/**
 * Run `fn` with `SHELL` set to `shell` and `HOME` pointed at a fresh folder
 * whose profile file is `profile`, putting both back afterwards.
 */
async function withProfile({ path, profile }, text, fn) {
  const home = join(dir, `home-${++homes}`);
  mkdirSync(home);
  writeFileSync(join(home, profile), text);
  const saved = { HOME: process.env.HOME, SHELL: process.env.SHELL };
  const had = { HOME: "HOME" in process.env, SHELL: "SHELL" in process.env };
  process.env.HOME = home;
  process.env.SHELL = path;
  try {
    return await fn();
  } finally {
    for (const key of ["HOME", "SHELL"]) {
      if (had[key]) process.env[key] = saved[key];
      else delete process.env[key];
    }
  }
}

function assertAbsent(text, forbidden, where) {
  for (const part of forbidden) {
    assert.equal(text.includes(part), false, `${where} carries \`${part}\`: ${text.slice(0, 300)}`);
  }
}

const PROFILE_LINES = [PROFILE_ONE, PROFILE_TWO, PROFILE_URL, PROFILE_URL_LINE, PROFILE_EARLY, "KYB-708-PROFILE"];

/** Call a server exactly as the relay does, and return the body it would post. */
async function relayed(serverId) {
  try {
    await executeLocalAction("local-mcp", { server: serverId, method: "tools/list" });
  } catch (error) {
    return relayErrorPayload("req-708", error);
  }
  assert.fail(`${serverId} answered, and it is built to fail`);
}

// ── AC1, AC2, AC4: what Check again shows ──────────────────────────────────

for (const shell of SHELLS) {
  test(`KYB-708 AC1, AC6 (${shell.name}): a silent server still falls back to the sentence`, { skip: shell.skip }, async () => {
    await withProfile(shell, ONE_LINE_PROFILE, async () => {
      const checked = await testServer("silent");
      assert.equal(checked.error, "Silent Server exited (3) before answering.");
      const connect = await authenticate("silent");
      assert.equal(connect.message, "Silent Server exited (3) before answering.");
    });
  });

  test(`KYB-708 AC2, AC6 (${shell.name}): only the server's own line is shown`, { skip: shell.skip }, async () => {
    await withProfile(shell, TWO_LINE_PROFILE, async () => {
      const checked = await testServer("one-line");
      assert.equal(checked.ok, false);
      assert.equal(checked.error.includes(SERVER_LINE), true, `Check again shows: ${checked.error}`);
      assertAbsent(checked.error, [PROFILE_ONE, PROFILE_TWO, MARKER_PREFIX], "Check again");
    });
  });

  test(`KYB-708 AC4 (${shell.name}): a profile that exits before the marker keeps what it said`, { skip: shell.skip }, async () => {
    await withProfile(shell, EARLY_EXIT_PROFILE, async () => {
      const checked = await testServer("early");
      assert.equal(checked.ok, false);
      assert.equal(checked.error.includes(PROFILE_EARLY), true, `Check again shows: ${checked.error}`);
      assertAbsent(checked.error, [MARKER_PREFIX], "Check again");
    });
  });

  // ── AC3: Connect's link ──────────────────────────────────────────────────

  test(`KYB-708 AC3, AC6 (${shell.name}): Connect opens the server's sign-in link, not the profile's`, { skip: shell.skip }, async () => {
    await withProfile(shell, URL_PROFILE, async () => {
      try {
        const connect = await authenticate("sign-in");
        assert.equal(connect.signInUrl, SERVER_URL, `Connect returned ${JSON.stringify(connect)}`);
        const status = serverStatus("sign-in");
        const shown = status.log.join("\n");
        assert.equal(shown.includes(SERVER_URL), true, `serverStatus log: ${shown}`);
        assertAbsent(shown, [PROFILE_URL, PROFILE_URL_LINE, "KYB-708-PROFILE", MARKER_PREFIX], "the serverStatus log");
      } finally {
        stopAll();
      }
    });
  });

  // ── AC8: the wire ────────────────────────────────────────────────────────

  test(`KYB-708 AC8 (${shell.name}): no relayed body carries a profile line, a marker or the shell's path`, { skip: shell.skip }, async () => {
    for (const [id, profile] of [
      ["silent", ONE_LINE_PROFILE],
      ["one-line", TWO_LINE_PROFILE],
      ["early", EARLY_EXIT_PROFILE],
    ]) {
      await withProfile(shell, profile, async () => {
        const body = JSON.stringify(await relayed(id));
        assertAbsent(body, [...PROFILE_LINES, MARKER_PREFIX, shell.path], `${id}: the relayed body`);
      });
    }
  });
}

// ── AC5: a shell outside the allow-list ─────────────────────────────────────

test("KYB-708 AC5: a shell outside the allow-list is started as today, so the profile's line stays", { skip: posixOnly }, async () => {
  await withProfile({ path: OUTSIDE_SHELL, profile: ".profile" }, ONE_LINE_PROFILE, async () => {
    const checked = await testServer("one-line");
    assert.equal(checked.ok, false);
    assert.equal(checked.error.includes(SERVER_LINE), true, `Check again shows: ${checked.error}`);
    // Today's behaviour, kept on purpose for a shell the marker script may not
    // run under: no marker is printed, so nothing is dropped.
    assert.equal(checked.error.includes(PROFILE_ONE), true, `Check again shows: ${checked.error}`);
    assertAbsent(checked.error, [MARKER_PREFIX], "Check again");
  });
});

test("KYB-708 AC8: outside the allow-list, the relayed body carries no profile line or shell path", { skip: posixOnly }, async () => {
  await withProfile({ path: OUTSIDE_SHELL, profile: ".profile" }, ONE_LINE_PROFILE, async () => {
    const body = JSON.stringify(await relayed("one-line"));
    assertAbsent(body, [...PROFILE_LINES, MARKER_PREFIX, OUTSIDE_SHELL, "kybsh"], "the relayed body");
  });
});

// ── AC10: stopping a server ends its process ────────────────────────────────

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

const AC10_SHELLS = SHELLS.map((shell) =>
  shell.name === "sh"
    ? {
        ...shell,
        skip: "not run under /bin/sh: dash already leaves a stopped server running on main, which is a separate ticket",
      }
    : shell,
);

for (const shell of AC10_SHELLS) {
  test(`KYB-708 AC10 (${shell.name}): a stopped server is gone within 2 seconds`, { skip: shell.skip }, async () => {
    let pid;
    try {
      await withProfile(shell, TWO_LINE_PROFILE, async () => {
        const checked = await testServer("pid");
        assert.deepEqual(checked, { ok: true, tools: ["ping"] }, "the server should have answered and stayed up");
      });
      pid = Number(readFileSync(PID_FILE, "utf8"));
      assert.equal(Number.isInteger(pid) && pid > 0, true, `no pid recorded: ${pid}`);
      assert.equal(alive(pid), true, "the server was not running before it was stopped");

      stopAll();

      const deadline = Date.now() + 2_000;
      while (alive(pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      assert.equal(alive(pid), false, `server pid ${pid} is still alive 2 s after stopAll()`);
    } finally {
      // Never leave a server behind, whatever the assertions said.
      if (pid && alive(pid)) process.kill(pid, "SIGKILL");
      stopAll();
    }
  });
}

// ── AC11: bash does not read ~/.bashrc after the marker ─────────────────────

const BASHRC_URL = "https://bashrc.example.test/kyb-708-w4k9";
const BASHRC_LINE = `KYB-708-BASHRC-w4k9 ${BASHRC_URL}`;

/**
 * Run `fn` under `/bin/bash` with `HOME` holding an empty `.bash_profile` and
 * a `.bashrc` that writes `BASHRC_LINE` to stderr, and with `SHLVL` removed.
 *
 * A non-login `bash -c` whose stdin is a socket reads `.bashrc` when the
 * `SHLVL` it inherits is unset or 0. A terminal or CI runner sets it, which is why the
 * other tests never saw this; an app started from a desktop session may not.
 * The `.bash_profile` exists so that bash reads it rather than `.profile`,
 * and is empty so that every line in the log after the marker is either the
 * server's or `.bashrc`'s.
 */
async function withBashrc(fn) {
  const home = join(dir, `home-${++homes}`);
  mkdirSync(home);
  writeFileSync(join(home, ".bash_profile"), "");
  writeFileSync(join(home, ".bashrc"), say(BASHRC_LINE));
  const keys = ["HOME", "SHELL", "SHLVL"];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const had = Object.fromEntries(keys.map((key) => [key, key in process.env]));
  process.env.HOME = home;
  process.env.SHELL = "/bin/bash";
  delete process.env.SHLVL;
  try {
    return await fn();
  } finally {
    for (const key of keys) {
      if (had[key]) process.env[key] = saved[key];
      else delete process.env[key];
    }
  }
}

test("KYB-708 AC11 (bash, no SHLVL): a silent server still falls back to the sentence, with no .bashrc line", { skip: posixOnly }, async () => {
  await withBashrc(async () => {
    const checked = await testServer("silent");
    assertAbsent(checked.error ?? "", [BASHRC_LINE, BASHRC_URL, "KYB-708-BASHRC", MARKER_PREFIX], "Check again");
    assert.equal(checked.error, "Silent Server exited (3) before answering.");
  });
});

test("KYB-708 AC11 (bash, no SHLVL): Connect opens the server's sign-in link, and the log has no .bashrc line", { skip: posixOnly }, async () => {
  await withBashrc(async () => {
    try {
      const connect = await authenticate("sign-in");
      const shown = serverStatus("sign-in").log.join("\n");
      assertAbsent(shown, [BASHRC_LINE, BASHRC_URL, "KYB-708-BASHRC", MARKER_PREFIX], "the serverStatus log");
      assert.equal(connect.signInUrl, SERVER_URL, `Connect returned ${JSON.stringify(connect)}`);
      assert.equal(shown.includes(SERVER_URL), true, `serverStatus log: ${shown}`);
    } finally {
      stopAll();
    }
  });
});
