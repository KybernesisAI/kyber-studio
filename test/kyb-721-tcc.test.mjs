import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs, { mkdirSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { relayHarness } from "./helpers/relay-harness.mjs";

/**
 * KYB-721 I.5: macOS's own refusal (TCC) is reported as the operating
 * system's, not as the person's.
 *
 * TCC cannot be provoked on a Linux runner, so the filesystem's answer is
 * mocked: `fs.readFileSync` throws `EPERM` for one file, as macOS does when
 * Studio has not been allowed Files and Folders access, and
 * `syncBuiltinESMExports` carries the mock into the named import
 * `src/main/localExec.ts` uses. `process.platform` is pinned while each
 * request runs. The real refusal on a Mac is the macOS UAT on the ticket.
 */

const relay = await relayHarness();
const { localExec } = relay;
const folder = join(relay.dir, "Documents");
const file = join(folder, "private.txt");
mkdirSync(folder, { recursive: true });
writeFileSync(file, "tcc stand-in\n");

beforeEach(() => relay.reset());

/**
 * Make `fs[name]` throw `code` for every path `refuses(path)` accepts, as the
 * operating system would, for the length of one test. Restored, and the ESM
 * bindings synced again, when the test ends, so nothing leaks into the next.
 * `realpathSync.native` is a property of `realpathSync`, mocked on it.
 */
function refuse(t, name, code, refuses) {
  const owner = name === "realpathSync.native" ? fs.realpathSync : fs;
  const key = name === "realpathSync.native" ? "native" : name;
  const real = owner[key];
  const mocked = t.mock.method(owner, key, function (path, ...rest) {
    if (refuses(String(path))) {
      const error = new Error(`${code}: operation not permitted, ${name} '${path}'`);
      error.code = code;
      throw error;
    }
    return real.call(this, path, ...rest);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
}

/** Make reading `file` fail with `code`, for the length of one test. */
function refuseReading(t, code) {
  refuse(t, "readFileSync", code, (path) => path === file);
}

/**
 * The darwin-pinned relay tests below cannot run on the Windows runner. The
 * product chooses its path rules (separator, segments, case) from
 * `process.platform`, so pinning darwin there judges real Windows paths by POSIX
 * rules: a file inside a granted folder reads as outside it. They run on the
 * Linux runner pinned, and natively on the macOS runner. The off-macOS tests
 * pin the runner's own platform when it is Windows, so they still run there.
 */
const darwinPinned = {
  skip: process.platform === "win32" ? "pins darwin, whose POSIX path rules cannot judge this runner's Windows paths" : false,
};
const offMacOS = process.platform === "win32" ? "win32" : "linux";

async function onPlatform(value, fn) {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value, configurable: true });
  try {
    return await fn();
  } finally {
    Object.defineProperty(process, "platform", original);
  }
}

/** Read `file` under a grant on its folder, so no card is involved. */
async function readUnderGrant() {
  writeFileSync(relay.permsPath, JSON.stringify({ grants: [{ action: "read-file", path: folder, kind: "dir" }] }));
  const pending = relay.request("read-file", { path: file });
  const first = await pending.first;
  if (first.card) localExec.answerAsk(first.card.id, false, false);
  assert.ok(!first.card, "a card was drawn under a grant");
  return first.response;
}

test("KYB-721 AC: on macOS, a TCC refusal is relayed as an operating system refusal naming System Settings, not as denied", darwinPinned, async (t) => {
  refuseReading(t, "EPERM");
  const response = await onPlatform("darwin", readUnderGrant);
  assert.equal(response.denied, undefined, "relayed as denied, which says the person refused");
  assert.equal(typeof response.error, "string", JSON.stringify(response));
  assert.match(response.error, /macOS refused/);
  assert.match(response.error, /System Settings > Privacy & Security > Files and Folders/);
  assert.doesNotMatch(response.error, /^EPERM/, "relayed as a bare EPERM message");
});

test("KYB-721 AC: a TCC refusal is distinguishable from a Studio refusal", async () => {
  writeFileSync(relay.permsPath, JSON.stringify({ "read-file": "never" }));
  const response = await onPlatform("darwin", async () => {
    const pending = relay.request("read-file", { path: file });
    return (await pending.first).response;
  });
  assert.deepEqual(response, { id: response.id, denied: true }, "positive control: Studio's refusal is denied");
});

test("KYB-721 I.5: off macOS, EPERM is passed on as it is", async (t) => {
  refuseReading(t, "EPERM");
  const response = await onPlatform(offMacOS, readUnderGrant);
  assert.match(response.error ?? "", /^EPERM/);
  assert.doesNotMatch(response.error ?? "", /macOS/);
});

test("KYB-721 I.5: osRefusal names TCC for EPERM on darwin only, and leaves EACCES alone", () => {
  const eperm = Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
  const eacces = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
  assert.equal(localExec.osRefusal(eperm, "darwin").message, localExec.MACOS_REFUSAL);
  assert.equal(localExec.osRefusal(eperm, "linux"), eperm);
  assert.equal(localExec.osRefusal(eperm, "win32"), eperm);
  assert.equal(localExec.osRefusal(eacces, "darwin"), eacces);
});

// ---- B2: TCC refusals inside the walks, and on stat and realpath -------------------

const searchRoot = join(relay.dir, "SearchMe");
const locked = join(searchRoot, "Locked");
mkdirSync(locked, { recursive: true });
writeFileSync(join(searchRoot, "open.txt"), "KYB721_TCC open\n");
writeFileSync(join(locked, "inside.txt"), "KYB721_TCC inside\n");

/** Serve `action` on `payload` under a grant of that effect on `searchRoot` and `folder`. */
async function underGrant(action, payload) {
  writeFileSync(
    relay.permsPath,
    JSON.stringify({ grants: [{ action, path: searchRoot, kind: "dir" }, { action, path: folder, kind: "dir" }] }),
  );
  const pending = relay.request(action, payload);
  const first = await pending.first;
  if (first.card) localExec.answerAsk(first.card.id, false, false);
  assert.ok(!first.card, "a card was drawn under a grant");
  return first.response;
}

/** An error response that is TCC's, not `denied`, not an empty success. */
function isMacosRefusal(response) {
  assert.equal(response.denied, undefined, `relayed as denied: ${JSON.stringify(response)}`);
  assert.equal(response.result, undefined, `answered as a success: ${JSON.stringify(response)}`);
  assert.deepEqual(Object.keys(response).sort(), ["error", "id"]);
  assert.match(response.error, /macOS refused/);
  assert.match(response.error, /System Settings > Privacy & Security > Files and Folders/);
}

test("KYB-721 B2: on macOS, a search whose root macOS refuses is answered with the macOS refusal, not an empty success", darwinPinned, async (t) => {
  refuse(t, "readdirSync", "EPERM", (path) => path === searchRoot);
  const response = await onPlatform("darwin", () => underGrant("read-file", { op: "search", path: searchRoot, pattern: "KYB721_TCC" }));
  isMacosRefusal(response);
});

test("KYB-721 B2: on macOS, a list whose root macOS refuses is answered with the macOS refusal", darwinPinned, async (t) => {
  refuse(t, "readdirSync", "EPERM", (path) => path === searchRoot);
  isMacosRefusal(await onPlatform("darwin", () => underGrant("list-directory", { path: searchRoot })));
});

test("KYB-721 B2: on macOS, a refused subfolder is named in refused while the other hits still come back", darwinPinned, async (t) => {
  refuse(t, "readdirSync", "EPERM", (path) => path === locked);
  const response = await onPlatform("darwin", () => underGrant("read-file", { op: "search", path: searchRoot, pattern: "KYB721_TCC" }));
  assert.ok(response.result, `not served: ${JSON.stringify(response)}`);
  assert.deepEqual(response.result.hits.map((h) => h.path), [join(searchRoot, "open.txt")]);
  assert.deepEqual(response.result.refused, [locked]);
  assert.equal(response.result.refusedBecause, localExec.MACOS_REFUSAL);
});

test("KYB-721 B2: on macOS, a refused subfolder of a list is named in refused, and the rest is listed", darwinPinned, async (t) => {
  refuse(t, "readdirSync", "EPERM", (path) => path === locked);
  const response = await onPlatform("darwin", () => underGrant("list-directory", { path: searchRoot, depth: 2 }));
  assert.ok(response.result, `not served: ${JSON.stringify(response)}`);
  const paths = response.result.entries.map((e) => e.path);
  assert.ok(paths.includes(join(searchRoot, "open.txt")) && paths.includes(locked), JSON.stringify(paths));
  assert.deepEqual(response.result.refused, [locked]);
  assert.equal(response.result.refusedBecause, localExec.MACOS_REFUSAL);
});

test("KYB-721 B2: off macOS, a deeper folder that cannot be read is skipped by search as before, with no refused", async (t) => {
  refuse(t, "readdirSync", "EPERM", (path) => path === locked);
  const response = await onPlatform(offMacOS, () => underGrant("read-file", { op: "search", path: searchRoot, pattern: "KYB721_TCC" }));
  assert.deepEqual(response.result.hits.map((h) => h.path), [join(searchRoot, "open.txt")]);
  assert.equal(response.result.refused, undefined);
});

test("KYB-721 B2: off macOS, a deeper folder that cannot be read fails the list, as it did before KYB-721", async (t) => {
  refuse(t, "readdirSync", "EPERM", (path) => path === locked);
  const response = await onPlatform(offMacOS, () => underGrant("list-directory", { path: searchRoot, depth: 2 }));
  assert.match(response.error ?? "", /^EPERM/, JSON.stringify(response));
});

test("KYB-721 B2: on macOS, a stat that macOS refuses on a read gives the macOS refusal, not No such file", darwinPinned, async (t) => {
  refuse(t, "statSync", "EPERM", (path) => path === file);
  // existsSync does not go through fs.statSync, and on macOS it answers false
  // for a file TCC refuses: so a read that asked it first would say "No such
  // file". Made to answer so here, or the test could not fail.
  const realExists = fs.existsSync;
  const exists = t.mock.method(fs, "existsSync", (path) => (String(path) === file ? false : realExists(path)));
  syncBuiltinESMExports();
  t.after(() => {
    exists.mock.restore();
    syncBuiltinESMExports();
  });
  const response = await onPlatform("darwin", readUnderGrant);
  isMacosRefusal(response);
  assert.doesNotMatch(response.error, /No such file/);
});

test("KYB-721 B2: on macOS, a realpath that macOS refuses is answered with the macOS refusal and no card, not resolved by spelling", darwinPinned, async (t) => {
  refuse(t, "realpathSync.native", "EPERM", (path) => path.startsWith(folder));
  const response = await onPlatform("darwin", async () => {
    const pending = relay.request("read-file", { path: file });
    const first = await pending.first;
    if (first.card) localExec.answerAsk(first.card.id, false, false);
    assert.ok(!first.card, "a card was drawn for a location that could not be resolved");
    return first.response;
  });
  assert.equal(response.denied, undefined);
  assert.match(response.error ?? "", /macOS refused/);
});
