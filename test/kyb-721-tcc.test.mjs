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

/** Make reading `file` fail with `code`, as the operating system would, for the length of one test. */
function refuseReading(t, code) {
  const real = fs.readFileSync;
  t.mock.method(fs, "readFileSync", function (path, ...rest) {
    if (String(path) === file) {
      const error = new Error(`${code}: operation not permitted, open '${file}'`);
      error.code = code;
      throw error;
    }
    return real.call(this, path, ...rest);
  });
  syncBuiltinESMExports();
  t.after(() => syncBuiltinESMExports());
}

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

test("KYB-721 AC: on macOS, a TCC refusal is relayed as an operating system refusal naming System Settings, not as denied", async (t) => {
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
  const response = await onPlatform("linux", readUnderGrant);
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
