import { test, mock, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * `saveState` writes the state files owner-only, and creates userData
 * owner-only when it has to (KYB-639).
 *
 * `conversations.json` and `workspaces.json` hold conversations. Electron
 * already creates userData as 0700, so another account cannot reach them
 * today, but the files themselves came out 0644 and stayed 0644 when copied or
 * moved out. The app's other files were already 0600.
 *
 * **The umask is set here, to 022, on purpose.** Under umask 077, which some
 * machines and CI runners have, the code without the fix already produces 0600
 * files and 0700 directories, so these tests would pass whether or not the fix
 * was there. 022 is the common default, and it is what makes the missing mode
 * visible: without the fix the file stays 644 and the directory comes out 755.
 *
 * The cross-platform test reads the file back rather than checking that
 * nothing threw, because `saveState` catches and logs every error. A save
 * that failed would otherwise look exactly like one that worked.
 */

const root = mkdtempSync(join(tmpdir(), "kyb-state-mode-"));
let userData = root;
let caseNo = 0;

mock.module("electron", {
  exports: {
    app: { getPath: () => userData },
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
  },
});

const { saveState } = await import("../src/main/store.ts");

const posix = process.platform !== "win32";
const mode = (path) => (statSync(path).mode & 0o777).toString(8);

let savedUmask;
let error;
beforeEach(() => {
  // A fresh userData path per test, so no test sees another's files.
  caseNo += 1;
  userData = join(root, `case-${caseNo}`, "userData");
  if (posix) savedUmask = process.umask(0o022);
  error = mock.method(console, "error", () => {});
});

afterEach(() => {
  if (posix) process.umask(savedUmask);
  error.mock.restore();
});

function assertNoErrorLogged() {
  assert.equal(
    error.mock.callCount(),
    0,
    `saveState logged a failed save: ${error.mock.calls.map((c) => c.arguments.join(" ")).join(" | ")}`,
  );
}

test("an existing 0644 state file is narrowed to 0600 on its next save, with the new content", (t) => {
  if (!posix) {
    t.skip("POSIX modes are not reported on win32");
    return;
  }
  // userData exists, as Electron leaves it, and holds a file an older version
  // wrote at 0644.
  mkdirSync(userData, { recursive: true, mode: 0o700 });
  const target = join(userData, "conversations.json");
  writeFileSync(target, '{"conversations":["old"]}', "utf8");
  chmodSync(target, 0o644);
  assert.equal(mode(target), "644", "precondition: the file starts at 644");

  saveState("conversations.json", { conversations: ["new"] });

  assertNoErrorLogged();
  assert.equal(readFileSync(target, "utf8"), '{"conversations":["new"]}');
  assert.equal(mode(target), "600", "without { mode: 0o600 } the file stays 644 under umask 022");
});

test("when userData is absent, saveState creates it 0700 and writes the file 0600", (t) => {
  if (!posix) {
    t.skip("POSIX modes are not reported on win32");
    return;
  }
  assert.equal(existsSync(userData), false, "precondition: userData does not exist yet");

  saveState("conversations.json", { conversations: [] });

  assertNoErrorLogged();
  assert.equal(mode(userData), "700", "without mode: 0o700 the directory comes out 755 under umask 022");
  const target = join(userData, "conversations.json");
  assert.equal(readFileSync(target, "utf8"), '{"conversations":[]}');
  assert.equal(mode(target), "600");
});

test("two consecutive saves leave the second value on disk, on every platform", () => {
  // The Windows arm is what this is for: there a mode only toggles read-only,
  // and the save must still succeed when the file already exists.
  saveState("conversations.json", { conversations: ["first"] });
  saveState("conversations.json", { conversations: ["second"] });

  assertNoErrorLogged();
  const target = join(userData, "conversations.json");
  assert.equal(readFileSync(target, "utf8"), '{"conversations":["second"]}');
  assert.equal(existsSync(`${target}.tmp`), false, "no temporary file may be left behind");
});
