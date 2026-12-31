import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { relayHarness } from "./helpers/relay-harness.mjs";

/**
 * KYB-722 (KYB-596 lane B): the `run-command` consent card names the directory
 * the command runs in, and a request no card can describe honestly is refused
 * before any card.
 *
 * Every folder here goes through `realpathSync.native`, so the directory the
 * card names and the one the shell prints are spelled alike: on macOS the temp
 * folder is reached through `/var -> /private/var`, and on Windows through a
 * possible 8.3 short name, and a shell prints the physical path.
 *
 * Studio's working directory is moved to a folder distinct from the mocked home
 * directory, so a relative `cwd` and the home fallback land in different places.
 */

const relay = await relayHarness();
const { executeLocalAction, commandRefusal } = relay.localExec;

const WIN = process.platform === "win32";
/** Prints the working directory: `pwd` in a POSIX login shell, `cd` in cmd.exe. */
const PWD = WIN ? "cd" : "pwd";

const real = (p) => realpathSync.native(p);
const work = real(mkdtempSync(join(tmpdir(), "kyb-722-cwd-")));
mkdirSync(join(work, "src"));
const elsewhere = real(mkdtempSync(join(tmpdir(), "kyb-722-dir-")));
const aFile = join(elsewhere, "notes.txt");
writeFileSync(aFile, "kyb-722\n", "utf8");
const missing = join(elsewhere, "does-not-exist");
const home = real(relay.dir);
const originalCwd = process.cwd();

before(() => process.chdir(work));
after(() => {
  process.chdir(originalCwd);
  for (const d of [work, elsewhere]) rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});
beforeEach(() => relay.reset());

/** Paths compare as the platform compares them: case-insensitively on Windows. */
const same = (a, b) => (WIN ? a.toLowerCase() === b.toLowerCase() : a === b);
/** The last non-empty line a command printed: a login shell's profile may print before it. */
const printed = (result) => String(result.stdout).split(/\r?\n/).map((l) => l.trim()).filter(Boolean).at(-1) ?? "";

/** An absolute POSIX path, a drive-letter path or a UNC path anywhere in the text. */
const ABSOLUTE = /(?:^|[\s'"`(=:])\/[^\s/]|[A-Za-z]:[\\/]|\\\\[^\\\s]/;

/** Send one request, answer its card Allow once, and return the card and the response. */
async function allowedOnce(payload) {
  const r = relay.request("run-command", payload);
  const first = await r.first;
  assert.ok(first.card, `a card was expected for ${JSON.stringify(payload)}, got ${JSON.stringify(first.response)}`);
  relay.localExec.answerAsk(r.id, true, false);
  return { card: first.card, response: await r.response };
}

/** Send one request that must be refused before any card, and return the posted error. */
async function refusedBeforeAnyCard(payload, what) {
  const r = relay.request("run-command", payload);
  const first = await r.first;
  if (first.card) relay.localExec.answerAsk(r.id, false, false);
  assert.equal(first.card, undefined, `${what}: a card was drawn: ${JSON.stringify(first.card)}`);
  const response = first.response;
  assert.equal(response.result, undefined, `${what}: answered as a result, so it ran: ${JSON.stringify(response)}`);
  assert.equal(response.denied, undefined, `${what}: answered as a refusal by the person, which nobody gave`);
  assert.equal(typeof response.error, "string", `${what}: not answered as an error: ${JSON.stringify(response)}`);
  return response.error;
}

function assertNamesNoLocation(text, what) {
  for (const p of [missing, aFile, elsewhere, work, home]) assert.ok(!text.includes(p), `${what} carries ${p}: ${text}`);
  assert.doesNotMatch(text, ABSOLUTE, `${what} carries an absolute path: ${text}`);
}

// ---- AC: the card names the directory, and it is where the command runs ----------

const NAMED = [
  { how: "no cwd", payload: { command: PWD }, dir: () => home },
  { how: 'cwd: ""', payload: { command: PWD, cwd: "" }, dir: () => home },
  { how: "an absolute existing cwd", payload: { command: PWD, cwd: elsewhere }, dir: () => elsewhere },
  { how: "a relative cwd naming an existing folder", payload: { command: PWD, cwd: "src" }, dir: () => join(work, "src") },
];

for (const c of NAMED) {
  test(`KYB-722 AC: the card names the directory, and it is where the command runs (${c.how})`, async () => {
    const { card, response } = await allowedOnce(c.payload);
    const dir = c.dir();
    assert.ok(
      WIN ? card.detail.toLowerCase().includes(dir.toLowerCase()) : card.detail.includes(dir),
      `the card does not name ${dir}: ${card.detail}`,
    );
    assert.ok(response.result, `the command did not run: ${JSON.stringify(response)}`);
    assert.equal(response.result.exitCode, 0, `the command failed: ${JSON.stringify(response.result)}`);
    assert.ok(same(printed(response.result), dir), `the card named ${dir}; the command ran in ${printed(response.result)}`);
  });
}

test("KYB-722 AC: Windows, the card names a drive-letter directory and the command runs there", { skip: !WIN && "drive letters exist on Windows only" }, async () => {
  assert.match(elsewhere, /^[A-Za-z]:\\/, `the fixture is not a drive-letter path: ${elsewhere}`);
  const { card, response } = await allowedOnce({ command: "cd", cwd: elsewhere });
  assert.ok(card.detail.toLowerCase().includes(elsewhere.toLowerCase()), `the card does not name ${elsewhere}: ${card.detail}`);
  assert.ok(same(printed(response.result), elsewhere), `the command ran in ${printed(response.result)}`);
});

test("KYB-722: a directory removed while its card waits is not swapped for the home directory", async () => {
  const doomed = real(mkdtempSync(join(tmpdir(), "kyb-722-doomed-")));
  const r = relay.request("run-command", { command: PWD, cwd: doomed });
  const first = await r.first;
  assert.ok(first.card, "a card was expected for an existing directory");
  rmSync(doomed, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  relay.localExec.answerAsk(r.id, true, false);
  const response = await r.response;
  const ranAt = response.result && response.result.exitCode === 0 ? printed(response.result) : "";
  assert.ok(!same(ranAt, home), `the card named ${doomed}; the command ran in the home directory`);
});

// ---- AC: a missing directory is refused before any card -------------------------

test("KYB-722 AC: a cwd that does not exist is refused before any card, naming the field and not the location", async () => {
  const error = await refusedBeforeAnyCard({ command: PWD, cwd: missing }, "a missing cwd");
  assert.match(error, /\bcwd\b/, `the error does not name the field: ${error}`);
  assertNamesNoLocation(error, "the error");
});

// ---- AC: a file is refused before any card -------------------------------------

test("KYB-722 AC: a cwd that is a file is refused before any card, naming the field and not the location", async () => {
  const error = await refusedBeforeAnyCard({ command: PWD, cwd: aFile }, "a file cwd");
  assert.match(error, /\bcwd\b/, `the error does not name the field: ${error}`);
  assertNamesNoLocation(error, "the error");
});

test("KYB-722 AC: a cwd that is a link to an existing folder is accepted", async () => {
  const link = join(work, "link-to-elsewhere");
  // A junction on Windows: it needs no privilege, and `statSync` follows it as a link.
  symlinkSync(elsewhere, link, WIN ? "junction" : "dir");
  try {
    const { card, response } = await allowedOnce({ command: PWD, cwd: link });
    assert.ok(card.detail.length > 0);
    assert.ok(response.result, `the link to a folder was not run: ${JSON.stringify(response)}`);
    assert.equal(response.result.exitCode, 0);
    assert.ok(same(real(printed(response.result)), elsewhere), `ran in ${printed(response.result)}`);
  } finally {
    rmSync(link, { force: true, recursive: false });
  }
});

// ---- AC: an empty command is refused before any card -----------------------------

const EMPTY_COMMANDS = [
  { how: 'command: ""', payload: { command: "" } },
  { how: 'command: "   "', payload: { command: "   " } },
  { how: "no command field", payload: {} },
];

for (const c of EMPTY_COMMANDS) {
  test(`KYB-722 AC: an empty command is refused before any card (${c.how})`, async () => {
    const error = await refusedBeforeAnyCard(c.payload, c.how);
    // Not `/\bcommand\b/`: that matches inside "run-command", so any message would pass.
    assert.match(error, /needs a command\b/, `the error does not name the field: ${error}`);
    assertNamesNoLocation(error, "the error");
  });
}

// ---- AC: a direct caller is held to both refusals ---------------------------------

const REFUSED = [
  { how: "a cwd that does not exist", payload: { command: PWD, cwd: missing } },
  { how: "a cwd that is a file", payload: { command: PWD, cwd: aFile } },
  ...EMPTY_COMMANDS,
];

for (const c of REFUSED) {
  test(`KYB-722 AC: a direct caller of executeLocalAction is held to the refusal (${c.how})`, async () => {
    const expected = commandRefusal("run-command", c.payload);
    assert.equal(typeof expected, "string", `commandRefusal does not refuse ${c.how}`);
    await assert.rejects(executeLocalAction("run-command", c.payload), (e) => {
      assert.equal(e.message, expected);
      return true;
    });
  });
}

// ---- AC: no card without a target, for any effect -----------------------------------

test("KYB-722 AC: no card is drawn without a target, for any of the five effects", async () => {
  const existing = join(elsewhere, "notes.txt");
  const shapes = [
    ["run-command", {}],
    ["run-command", { command: "" }],
    ["run-command", { command: "   " }],
    ["run-command", { command: PWD }],
    ["run-command", { command: PWD, cwd: "" }],
    ["read-file", {}],
    ["read-file", { path: "" }],
    ["read-file", { path: existing }],
    ["read-file", { op: "search", pattern: "kyb", path: "" }],
    ["read-file", { op: "search", pattern: "kyb", path: elsewhere }],
    ["write-file", {}],
    ["write-file", { path: "", content: "x" }],
    ["write-file", { path: join(elsewhere, "new.txt"), content: "x" }],
    ["list-directory", {}],
    ["list-directory", { path: "" }],
    ["list-directory", { path: elsewhere }],
    ["local-mcp", { method: "tools/list" }],
    ["local-mcp", { server: "", method: "tools/list" }],
    ["local-mcp", { server: relay.SERVER_ID, method: "tools/list" }],
  ];
  let drawn = 0;
  for (const [action, payload] of shapes) {
    const r = relay.request(action, payload);
    const first = await r.first;
    if (!first.card) continue;
    drawn += 1;
    relay.localExec.answerAsk(r.id, false, false);
    await r.response;
    assert.ok(
      typeof first.card.detail === "string" && first.card.detail.trim() !== "",
      `${action} ${JSON.stringify(payload)} drew a card with no target: ${JSON.stringify(first.card.detail)}`,
    );
  }
  // The valid shapes draw cards: a test that drew none would pass by asking nothing.
  // Seven valid shapes: two commands, two reads, a write, a list and a stored server.
  assert.equal(drawn, 7, `${drawn} cards were drawn, not 7`);
});

test("KYB-722 AC: a direct caller of authorizeRequest is held to the refusals, and no card is drawn", async () => {
  for (const c of REFUSED) {
    const sent = [];
    // Answers any card on the next turn, once `waitForAnswer` is listening for
    // it, so a regression fails here rather than waiting out the two minutes.
    const sender = {
      isDestroyed: () => false,
      send: (channel, payload) => {
        if (channel !== "studio:local-ask") return;
        sent.push(payload);
        setTimeout(() => relay.localExec.answerAsk(payload.id, false, false), 0);
      },
    };
    const decision = await relay.localExec.authorizeRequest(sender, {
      id: `kyb722-direct-${c.how}`,
      agent: "agent-kyb-722",
      action: "run-command",
      payload: c.payload,
    });
    assert.equal(sent.length, 0, `${c.how}: a card was drawn`);
    assert.deepEqual(decision, { outcome: "error", message: commandRefusal("run-command", c.payload) }, c.how);
  }
});
