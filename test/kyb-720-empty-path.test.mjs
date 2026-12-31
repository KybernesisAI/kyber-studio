import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { relayHarness } from "./helpers/relay-harness.mjs";

/**
 * KYB-720: an empty or absent `path` is refused before consent and before the
 * filesystem.
 *
 * `resolve("")` is `process.cwd()`, which for a packaged Studio launched from
 * a desktop menu is the user's home directory. So each test here runs with the
 * process's working directory moved to a folder holding a sentinel file: a call
 * that reaches the filesystem through an empty path lands there, and anything
 * it returns or throws carries the folder or the sentinel.
 *
 * The harness mocks every `app.getPath` name, "home" included, to its own temp
 * folder, which is NOT the working directory. Asserting only "not the home
 * directory" would therefore pass with no fix at all, so the assertions here
 * are on the working directory and on the shape of the answer.
 */

const relay = await relayHarness();
const { executeLocalAction, missingPathRefusal } = relay.localExec;

const SENTINEL = "KYB720_SENTINEL_CONTENT";
const work = realpathSync(mkdtempSync(join(tmpdir(), "kyb-720-cwd-")));
writeFileSync(join(work, "kyb720-sentinel.txt"), `${SENTINEL}\n`, "utf8");
const originalCwd = process.cwd();

before(() => process.chdir(work));
after(() => {
  process.chdir(originalCwd);
  rmSync(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});
beforeEach(() => relay.reset());

const givenPerms = (perms) => writeFileSync(relay.permsPath, JSON.stringify(perms, null, 2), "utf8");

/**
 * The five path-taking operations, each with whatever else it needs so that,
 * without the refusal, an empty path would either be served or fail at the
 * filesystem. `search` matches the sentinel, so a served search returns it.
 */
const OPERATIONS = [
  { label: "list-directory", action: "list-directory", extra: {} },
  { label: "read-file", action: "read-file", extra: {} },
  { label: "read-file (search)", action: "read-file", extra: { op: "search", pattern: SENTINEL } },
  { label: "write-file", action: "write-file", extra: { content: "kyb720 write" } },
  { label: "write-file (edit)", action: "write-file", extra: { op: "edit", oldString: SENTINEL, newString: "kyb720 edit" } },
];

/** Both ways a request names no location: the empty string, and no field at all. */
const EMPTIES = [
  { how: 'path: ""', path: (extra) => ({ ...extra, path: "" }) },
  { how: "no path", path: (extra) => ({ ...extra }) },
];

const refusalFor = (label) => `${label} needs a path; an empty path is not accepted.`;

/** An absolute POSIX path, a drive-letter path or a UNC path anywhere in the text. */
const ABSOLUTE = /(?:^|[\s'"`(=:])\/[^\s/]|[A-Za-z]:[\\/]|\\\\[^\\\s]/;

function assertNamesNoLocation(text, what) {
  assert.ok(!text.includes(work), `${what} carries the working directory: ${text}`);
  assert.ok(!text.includes(relay.dir), `${what} carries the mocked home directory: ${text}`);
  assert.ok(!text.includes(SENTINEL), `${what} carries the sentinel: ${text}`);
  assert.doesNotMatch(text, ABSOLUTE, `${what} carries an absolute path: ${text}`);
}

/** The sentinel folder holds the sentinel and nothing else, as the test left it. */
function assertWorkUntouched(what) {
  assert.equal(readFileSync(join(work, "kyb720-sentinel.txt"), "utf8"), `${SENTINEL}\n`, `${what} changed the sentinel`);
}

// ---- level 1: executeLocalAction, no relay -------------------------------------

for (const op of OPERATIONS) {
  for (const empty of EMPTIES) {
    test(`${op.label} with ${empty.how} is refused without touching the filesystem`, async () => {
      let outcome;
      try {
        outcome = { resolved: await executeLocalAction(op.action, empty.path(op.extra)) };
      } catch (error) {
        outcome = { error };
      }
      assert.ok(!("resolved" in outcome), `it was served: ${JSON.stringify(outcome.resolved)}`);
      const message = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
      assert.doesNotMatch(message, /EISDIR|is a directory|No such/, `it reached the filesystem: ${message}`);
      assert.equal(message, refusalFor(op.label));
      assertNamesNoLocation(message, "the refusal");
      assertWorkUntouched(op.label);
    });
  }
}

test("a path that coerces to the empty string is refused the same way", async () => {
  // The executors resolve `String(payload.path ?? "")`, and `String([])` is "".
  for (const path of [[], [""], null]) {
    await assert.rejects(
      executeLocalAction("list-directory", { path }),
      { message: refusalFor("list-directory") },
      `path ${JSON.stringify(path)} was not refused`,
    );
  }
  assertWorkUntouched("a coerced path");
});

// ---- level 2: the real relay handler --------------------------------------------

for (const setting of ["ask", "always"]) {
  for (const op of OPERATIONS) {
    test(`through the relay, ${op.label} with path "" under ${setting} draws no card and is answered as an error`, async () => {
      givenPerms({ [op.action]: setting });
      const pending = relay.request(op.action, { ...op.extra, path: "" });
      const first = await pending.first;
      if (first.card) relay.localExec.answerAsk(first.card.id, false, false);
      assert.ok(!first.card, `a card was drawn: ${JSON.stringify(first.card)}`);
      assert.deepEqual(first.response, { id: pending.id, error: refusalFor(op.label) });
      assertNamesNoLocation(JSON.stringify(first.response), "the posted body");
      assertWorkUntouched(op.label);
    });
  }
}

test("through the relay, an absent path is answered the same way", async () => {
  givenPerms({ "list-directory": "always" });
  const pending = relay.request("list-directory", {});
  const first = await pending.first;
  if (first.card) relay.localExec.answerAsk(first.card.id, false, false);
  assert.ok(!first.card, "a card was drawn");
  assert.deepEqual(first.response, { id: pending.id, error: refusalFor("list-directory") });
});

// ---- a named path is unaffected -------------------------------------------------

test("a named path under ask still draws a card naming it, and is served once allowed", async () => {
  const named = join(relay.dir, "kyb720-named");
  mkdirSync(named, { recursive: true });
  writeFileSync(join(named, "inside.txt"), "x", "utf8");
  givenPerms({ "list-directory": "ask" });
  const pending = relay.request("list-directory", { path: named });
  const first = await pending.first;
  assert.ok(first.card, `no card was drawn: ${JSON.stringify(first.response)}`);
  assert.equal(first.card.detail, named);
  relay.localExec.answerAsk(first.card.id, true, false);
  const response = await pending.response;
  assert.equal(response.result?.root, named, JSON.stringify(response));
  assert.equal(response.result?.count, 1);
});

// Since KYB-721 a standing approval for list-directory is a grant on a
// location, not an effect-wide always, so the grant names the path.
test("a named path under a standing grant is served without a card", async () => {
  const named = join(relay.dir, "kyb720-named-always");
  mkdirSync(named, { recursive: true });
  givenPerms({ grants: [{ action: "list-directory", path: named, kind: "dir" }] });
  const pending = relay.request("list-directory", { path: named });
  const first = await pending.first;
  if (first.card) relay.localExec.answerAsk(first.card.id, false, false);
  assert.ok(!first.card, "a card was drawn");
  assert.equal(first.response.result?.root, named, JSON.stringify(first.response));
});

test("every path-taking operation still runs on a named path", async () => {
  const named = join(relay.dir, "kyb720-ops");
  mkdirSync(named, { recursive: true });
  const file = join(named, "file.txt");
  writeFileSync(file, "before NAMED_720", "utf8");

  assert.equal((await executeLocalAction("list-directory", { path: named })).root, named);
  assert.equal((await executeLocalAction("read-file", { path: file })).content, "before NAMED_720");
  assert.equal((await executeLocalAction("read-file", { op: "search", path: named, pattern: "NAMED_720" })).count, 1);
  await executeLocalAction("write-file", { op: "edit", path: file, oldString: "before", newString: "after" });
  assert.equal(readFileSync(file, "utf8"), "after NAMED_720");
  await executeLocalAction("write-file", { path: join(named, "new.txt"), content: "new" });
  assert.equal(readFileSync(join(named, "new.txt"), "utf8"), "new");
});

// ---- what the check does not touch ----------------------------------------------

test("only the three path-taking effects are checked", () => {
  assert.equal(missingPathRefusal("run-command", { command: "true" }), null);
  assert.equal(missingPathRefusal("local-mcp", { server: "x", method: "tools/list" }), null);
  assert.equal(missingPathRefusal("list-directory", { path: "relative/is/not/this/ticket" }), null);
});
