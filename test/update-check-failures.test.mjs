import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * KYB-606: which updater failures reach the row, driven through the real
 * `registerUpdater` with Electron and electron-updater replaced.
 *
 * The fake updater behaves like electron-updater 6.8.9 where it matters here:
 * a check or a download emits `error` (after an `await`, as a network call
 * would) and then rejects (`AppUpdater.checkForUpdates` and
 * `AppUpdater.downloadUpdate`); two overlapping checks share one in-flight
 * promise (`checkForUpdatesPromise` in `AppUpdater.checkForUpdates`); an
 * install reports failure only through `error`, before `quitAndInstall`
 * returns (`BaseUpdater.install`, when there is no downloaded file and when
 * `doInstall` throws). The event never says which call it
 * belongs to, which is why the overlap tests below exist.
 *
 * A "launch" imports a fresh copy of `updater.ts` (a query string makes it a
 * new module instance) with a fresh fake updater, against the same `userData`
 * directory, so a count that survives a restart is read back from disk rather
 * than from a variable the previous instance left behind.
 *
 * What this does not show: what electron-updater really emits on a real
 * network failure. That is the UAT's job.
 */

const dir = mkdtempSync(join(tmpdir(), "kyb-606-"));
const COUNT_FILE = join(dir, "update-check-failures.json");

const handlers = new Map();
let packaged = true;

mock.module("electron", {
  exports: {
    app: {
      getPath: () => dir,
      get isPackaged() {
        return packaged;
      },
    },
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
  },
});

class FakeDebUpdater extends EventEmitter {}

/** The updater the next imported instance of `updater.ts` will destructure. */
let current = null;

mock.module("electron-updater", {
  exports: {
    default: {
      get autoUpdater() {
        return current;
      },
      DebUpdater: FakeDebUpdater,
    },
  },
});

const tick = () => new Promise((resolve) => setImmediate(resolve));

/**
 * A fake updater. `checks` is consumed one entry per check: `"fail"`,
 * `"none"` (no update) or a version string (an update is available).
 */
function fakeUpdater({ deb = false } = {}) {
  const updater = deb ? new FakeDebUpdater() : new EventEmitter();
  updater.checks = [];
  updater.download = "fail";
  updater.install = "error";
  updater.inFlight = null;
  updater.checkForUpdates = function () {
    if (this.inFlight) return this.inFlight;
    this.emit("checking-for-update");
    this.inFlight = (async () => {
      await (this.checkGate ?? tick());
      this.inFlight = null;
      const next = this.checks.shift() ?? "none";
      if (next === "fail") {
        const error = new Error("net::ERR_NAME_NOT_RESOLVED");
        this.emit("error", error);
        throw error;
      }
      if (next === "none") this.emit("update-not-available", {});
      else this.emit("update-available", { version: next });
      return {};
    })();
    return this.inFlight;
  };
  /** Set `downloadGate` to a promise to hold a download open until it settles. */
  updater.downloadUpdate = async function () {
    await (this.downloadGate ?? tick());
    const error = new Error("Cannot download: 404");
    this.emit("error", error);
    throw error;
  };
  updater.quitAndInstall = function () {
    if (this.doInstall) {
      // KYB-670's replacement install step, as BaseUpdater.install calls it.
      this.doInstall({ isSilent: false, isForceRunAfter: true });
      return;
    }
    // BaseUpdater.install (6.8.9) dispatches `error` when the install fails.
    this.emit("error", new Error("install failed"));
  };
  if (deb) {
    updater.downloadedUpdateHelper = null;
    updater._logger = { info() {}, warn() {}, error() {} };
    updater.app = { relaunch() {} };
  }
  return updater;
}

let instance = 0;

/** Start Studio: a fresh `updater.ts` with a fresh fake updater, timers mocked. Returns what the window was sent. */
async function launch(options = {}) {
  current = fakeUpdater(options);
  const sent = [];
  const window = {
    isDestroyed: () => false,
    webContents: { send: (channel, state) => channel === "studio:updater" && sent.push({ ...state }) },
  };
  handlers.clear();
  mock.timers.reset();
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  instance += 1;
  const { registerUpdater } = await import(`../src/main/updater.ts?launch=${instance}`);
  registerUpdater(() => window);
  return { updater: current, sent };
}

/** Run the launch check (8 s after registration) or a later scheduled one (every 6 h), and let it finish. */
async function scheduledCheck(ms = 8_000) {
  mock.timers.tick(ms);
  for (let i = 0; i < 5; i += 1) await tick();
}

const failureRows = (sent) => sent.filter((s) => s.status === "error");
const last = (sent) => sent.at(-1);
const storedCount = () => (existsSync(COUNT_FILE) ? JSON.parse(readFileSync(COUNT_FILE, "utf8")).consecutive : 0);

function fresh() {
  rmSync(COUNT_FILE, { force: true });
}

test("a scheduled check that fails stays quiet until the third launch in a row, then says the check is failing", async () => {
  fresh();
  for (let n = 1; n <= 2; n += 1) {
    const { updater, sent } = await launch();
    updater.checks = ["fail"];
    await scheduledCheck();
    assert.deepEqual(failureRows(sent), [], `launch ${n} showed a failure row`);
    assert.equal(last(sent).status, "idle");
    assert.equal(storedCount(), n);
  }
  const { updater, sent } = await launch();
  updater.checks = ["fail"];
  await scheduledCheck();
  // Straight from checking to the failure row: no idle in between, which
  // would draw nothing for a moment.
  assert.deepEqual(
    sent.map((s) => [s.status, s.failure]),
    [
      ["checking", undefined],
      ["error", "check"],
    ],
  );
  assert.equal(storedCount(), 3);
});

test("the count also builds within one session, from the 6-hourly checks", async () => {
  fresh();
  const { updater, sent } = await launch();
  updater.checks = ["fail", "fail", "fail"];
  await scheduledCheck(8_000);
  await scheduledCheck(6 * 60 * 60 * 1000 - 8_000);
  assert.deepEqual(failureRows(sent), []);
  await scheduledCheck(6 * 60 * 60 * 1000);
  assert.equal(last(sent).failure, "check");
});

test("a success resets the count: two failures, a success, two more failures show nothing", async () => {
  fresh();
  const runs = ["fail", "fail", "none", "fail", "fail"];
  const everything = [];
  for (const outcome of runs) {
    const { updater, sent } = await launch();
    updater.checks = [outcome];
    await scheduledCheck();
    everything.push(...sent);
  }
  assert.deepEqual(failureRows(everything), []);
  assert.equal(storedCount(), 2);
});

test("a success that finds an update resets the count too, and shows Update available", async () => {
  fresh();
  writeFileSync(COUNT_FILE, JSON.stringify({ consecutive: 2 }));
  const { updater, sent } = await launch();
  updater.checks = ["0.9.0"];
  await scheduledCheck();
  assert.equal(last(sent).status, "available");
  assert.equal(storedCount(), 0);
});

test("a failed manual check (Retry) is said on the first failure, and leaves the count alone", async () => {
  fresh();
  const { updater, sent } = await launch();
  updater.checks = ["fail"];
  const result = await handlers.get("studio:updaterCheck")();
  assert.equal(result.ok, false);
  assert.equal(last(sent).status, "error");
  assert.equal(last(sent).failure, "check");
  assert.equal(storedCount(), 0);
});

test("Retry from a failing-check row, while the check still fails, ends on a failure row", async () => {
  fresh();
  writeFileSync(COUNT_FILE, JSON.stringify({ consecutive: 2 }));
  const { updater, sent } = await launch();
  updater.checks = ["fail", "fail"];
  await scheduledCheck();
  assert.equal(last(sent).failure, "check");
  await handlers.get("studio:updaterCheck")();
  assert.equal(last(sent).status, "error");
  assert.equal(last(sent).failure, "check");
});

test("a failed download goes straight from downloading to a failure row, with no idle in between", async () => {
  fresh();
  const { updater, sent } = await launch();
  updater.checks = ["0.9.0"];
  await scheduledCheck();
  sent.length = 0;
  const result = await handlers.get("studio:updaterDownload")();
  assert.equal(result.ok, false);
  assert.deepEqual(
    sent.map((s) => [s.status, s.failure]),
    [
      ["downloading", undefined],
      ["error", "download"],
    ],
  );
  assert.equal(storedCount(), 0);
});

function deferred() {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
}

test("a scheduled check that fails during a download counts once, and the download's own failure still reads as a download", async () => {
  fresh();
  const { updater, sent } = await launch();
  updater.checks = ["0.9.0", "fail"];
  await scheduledCheck();
  const gate = deferred();
  updater.downloadGate = gate.promise;
  const download = handlers.get("studio:updaterDownload")();
  await scheduledCheck(6 * 60 * 60 * 1000 - 8_000);
  assert.equal(storedCount(), 1, "the check's failure was not counted exactly once");
  sent.length = 0;
  gate.resolve();
  await download;
  assert.deepEqual(last(sent), { ...last(sent), status: "error", failure: "download" });
  assert.equal(storedCount(), 1, "the download's failure was counted as a check");
});

test("Retry joining a scheduled check that then fails ends on the failure row", async () => {
  fresh();
  const { updater, sent } = await launch();
  updater.checks = ["fail"];
  const gate = deferred();
  updater.checkGate = gate.promise;
  mock.timers.tick(8_000);
  const retry = handlers.get("studio:updaterCheck")();
  gate.resolve();
  await retry;
  for (let i = 0; i < 5; i += 1) await tick();
  assert.equal(last(sent).status, "error");
  assert.equal(last(sent).failure, "check");
  assert.equal(storedCount(), 1);
});

test("a scheduled check joining a Retry that then fails does not hide the failure row", async () => {
  fresh();
  const { updater, sent } = await launch();
  updater.checks = ["fail"];
  const gate = deferred();
  updater.checkGate = gate.promise;
  const retry = handlers.get("studio:updaterCheck")();
  mock.timers.tick(8_000);
  gate.resolve();
  await retry;
  for (let i = 0; i < 5; i += 1) await tick();
  assert.equal(last(sent).status, "error");
  assert.equal(last(sent).failure, "check");
  assert.equal(storedCount(), 1);
});

test("an install error reported through the error event is said at once", async () => {
  fresh();
  const { sent } = await launch();
  sent.length = 0;
  handlers.get("studio:updaterInstall")();
  assert.deepEqual(sent.map((s) => [s.status, s.failure]), [["error", "install"]]);
  assert.equal(storedCount(), 0);
});

test("KYB-670's not-installed message is not masked by an earlier failing-check row", async () => {
  fresh();
  const { updater, sent } = await launch({ deb: true });
  assert.equal(typeof updater.doInstall, "function", "updater.ts did not replace the .deb install step");
  updater.checks = ["fail"];
  await handlers.get("studio:updaterCheck")();
  assert.equal(last(sent).failure, "check");
  handlers.get("studio:updaterInstall")();
  assert.equal(last(sent).status, "error");
  assert.equal(last(sent).failure, undefined);
  assert.equal(last(sent).error, "The update was not installed: the download is missing.");
});

test("an error Studio did not ask for (such as install on quit) stays quiet and does not count", async () => {
  fresh();
  const { updater, sent } = await launch();
  updater.emit("error", new Error("install on quit failed"));
  assert.equal(last(sent).status, "idle");
  assert.equal(storedCount(), 0);
});

test("a missing or malformed count file counts as 0", async () => {
  fresh();
  writeFileSync(COUNT_FILE, "not json");
  const { updater, sent } = await launch();
  updater.checks = ["fail"];
  await scheduledCheck();
  assert.deepEqual(failureRows(sent), []);
  assert.equal(storedCount(), 1);
});

test("cleanup", () => {
  mock.timers.reset();
  rmSync(dir, { recursive: true, force: true });
});
