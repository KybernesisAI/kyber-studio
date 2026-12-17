import { app, ipcMain, type BrowserWindow } from "electron";
// Default import, then destructure: electron-updater is CommonJS and this
// bundle is ESM ("type": "module"), so a named import compiles to a live
// binding the package cannot provide. It works in dev — where the module is
// bundled — and throws on launch once packaged, where it stays external. Eve
// Studio does not hit this only because its main process is CommonJS.
import electronUpdater from "electron-updater";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { installDebUpdate, notInstalledMessage, systemRun } from "./debInstall";
import { CHECK_FAILURES_FILE, checkSucceeded, scheduledCheckFailed } from "./updateFailures";

const { autoUpdater, DebUpdater } = electronUpdater;

/**
 * In-app updates, the same shape Eve Studio uses.
 *
 * A desktop app that people have to re-download by hand is a desktop app that
 * stays on the version it was installed at, which matters more here than usual:
 * every fix in this app so far has been to a failure the user experienced
 * directly, and they should not have to hear about a release to get it.
 *
 * Downloads are not automatic. Pulling a hundred megabytes down someone's
 * tether without asking is rude, and an update that installs itself mid-turn is
 * worse — it takes the conversation with it. The renderer offers it; the person
 * decides when.
 */

import type { UpdateState } from "@shared/ipc";

const state: UpdateState = { status: "idle", version: null };
let getWindow: (() => BrowserWindow | null) | null = null;

/**
 * KYB-606: which failures reach the row (rules in `updateFailures.ts`).
 *
 * electron-updater 6.8.9 emits `error` for a failed check and a failed
 * download and then rejects the call (`AppUpdater.checkForUpdates` and
 * `AppUpdater.downloadUpdate`).
 * The event does not say which call it belongs to, and a 6-hourly check can
 * fire in the middle of a long download, so each check and download decides
 * its own failure from its own rejection, which cannot be confused with
 * another call's. While any of them is in flight the `error` event leaves the
 * state alone. An install reports failure only through the event. On Linux
 * (`BaseUpdater.install`, the `.deb` and AppImage install steps) it does so
 * before `quitAndInstall` returns, so `installing` is enough to claim it. Two
 * exceptions arrive later and are handled as before KYB-606 (logged, `idle`):
 * macOS, whose Squirrel updater reports asynchronously (the native updater's
 * `error` listener in the `MacUpdater` constructor), and Windows elevate/spawn
 * failures from a `.catch` in `NsisUpdater.doInstall`, by which time the app
 * is quitting.
 */
let pending = 0;
let installing = false;
let failuresPath = "";

async function tracked<T>(work: () => Promise<T>): Promise<T> {
  pending += 1;
  try {
    return await work();
  } finally {
    pending -= 1;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A scheduled check failed. Below the threshold nothing changes on screen, except that "checking" ends. */
function onScheduledCheckFailed(error: unknown): void {
  if (scheduledCheckFailed(failuresPath)) {
    push({ status: "error", failure: "check", error: messageOf(error) });
  } else if (state.status === "checking") {
    push({ status: "idle", error: messageOf(error) });
  }
}

function push(next: Partial<UpdateState>): void {
  // `failure` belongs to the push that set it. Anything else that pushes,
  // including KYB-670's "not installed", starts without one, so an old
  // failing-check message cannot outlive the state it described.
  Object.assign(state, { failure: undefined }, next);
  const win = getWindow?.();
  if (win && !win.isDestroyed()) win.webContents.send("studio:updater", state);
}

export function registerUpdater(window: () => BrowserWindow | null): void {
  getWindow = window;
  failuresPath = join(app.getPath("userData"), CHECK_FAILURES_FILE);
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;

  replaceDebInstall();

  ipcMain.handle("studio:updaterState", () => state);

  ipcMain.handle("studio:updaterCheck", async () => {
    // An unpackaged build has no release to compare against, and saying so is
    // better than a confusing "up to date" during development.
    if (!app.isPackaged) return { ok: false, error: "Updates only run in packaged builds." };
    try {
      await tracked(() => autoUpdater.checkForUpdates());
      return { ok: true };
    } catch (error) {
      // A person pressed Retry and is waiting: said on the first failure.
      push({ status: "error", failure: "check", error: messageOf(error) });
      return { ok: false, error: String(error) };
    }
  });

  ipcMain.handle("studio:updaterDownload", async () => {
    if (state.status !== "available") return { ok: false, error: "No update available." };
    try {
      push({ status: "downloading", percent: 0 });
      await tracked(() => autoUpdater.downloadUpdate());
      return { ok: true };
    } catch (error) {
      push({ status: "error", failure: "download", error: String(error) });
      return { ok: false, error: String(error) };
    }
  });

  ipcMain.handle("studio:updaterInstall", () => {
    // Show progress, and relaunch afterwards: a silent quit reads as a crash.
    // On Linux, electron-updater installs (and reports a failure) before
    // `quitAndInstall` returns; see `installing` above for the exceptions.
    installing = true;
    try {
      autoUpdater.quitAndInstall(false, true);
    } finally {
      installing = false;
    }
  });

  autoUpdater.on("checking-for-update", () => push({ status: "checking" }));
  autoUpdater.on("update-available", (info) => {
    checkSucceeded(failuresPath);
    push({ status: "available", version: info.version });
  });
  autoUpdater.on("update-not-available", () => {
    checkSucceeded(failuresPath);
    push({ status: "idle", version: null, percent: undefined });
  });
  autoUpdater.on("download-progress", (p) =>
    push({ status: "downloading", percent: Math.round(p.percent) }),
  );
  autoUpdater.on("update-downloaded", (info) =>
    push({ status: "downloaded", version: info.version }),
  );
  autoUpdater.on("error", (error) => {
    console.warn("[updater]", error.message);
    if (installing) {
      push({ status: "error", failure: "install", error: error.message });
      return;
    }
    // A check or download Studio started reports its own failure when it
    // rejects (see `tracked` above).
    if (pending > 0) return;
    // Nothing Studio asked for, such as electron-updater's install on quit:
    // logged, not surfaced, as before KYB-606.
    push({ status: "idle", error: error.message });
  });

  if (app.isPackaged) {
    const scheduledCheck = (): void =>
      void tracked(() => autoUpdater.checkForUpdates()).catch(onScheduledCheckFailed);
    // Not at launch: the first seconds belong to the window opening.
    setTimeout(scheduledCheck, 8_000);
    setInterval(scheduledCheck, 6 * 60 * 60 * 1000);
  }
}

/**
 * The pieces of electron-updater 6.8.9's `DebUpdater` that the replacement
 * install step reaches. All are `protected` in its typings, which is why this
 * is a structural cast rather than a subclass: `autoUpdater` is constructed by
 * electron-updater itself, which also decides (from `resources/package-type`)
 * that this is a `.deb` install. Re-implementing that detection to construct a
 * subclass would be a second copy of it that could drift.
 */
interface DebInternals {
  doInstall(options: { isSilent: boolean; isForceRunAfter: boolean }): boolean;
  downloadedUpdateHelper: { file: string | null } | null;
  autoInstallOnAppQuit: boolean;
  app: { relaunch(): void };
  _logger: { info(message: string): void; warn(message: string): void; error(message: string): void };
}

/**
 * KYB-670: on a `.deb` install, replace electron-updater's install step with
 * `installDebUpdate` (see `debInstall.ts` for why). Does nothing for the
 * AppImage, macOS or Windows, whose updaters are not `DebUpdater`.
 *
 * Two behaviours belong here rather than in `debInstall.ts`, because they are
 * about the updater's state, not about installing:
 *
 * - **Not installed means not installed.** Returning `false` makes
 *   `quitAndInstall` stay open instead of quitting, and the row says the update
 *   was not installed. No `error` event is dispatched: the push below carries
 *   the reason, and an `error` would replace it with the raw message.
 * - **A failed install stops install-on-quit for the rest of the session.**
 *   electron-updater re-arms it after a failed install (6.8.9,
 *   `BaseUpdater.quitAndInstall` resets `quitAndInstallCalled`), so
 *   quitting after a cancel asked again, twice, with no window on screen. The
 *   quit handler checks `autoInstallOnAppQuit` at quit time, so clearing it is
 *   enough. The row's **Retry** checks again, and the next **Restart to
 *   update** installs as normal. *Reasoned, not tried:* the download is reused,
 *   because electron-updater keeps a verified download in its cache.
 */
function replaceDebInstall(): void {
  if (!(autoUpdater instanceof DebUpdater)) return;
  const updater = autoUpdater as unknown as DebInternals;

  updater.doInstall = (options) => {
    const debPath = updater.downloadedUpdateHelper?.file ?? null;
    if (!debPath) {
      updater._logger.error("[updater] no downloaded .deb to install");
      push({ status: "error", error: "The update was not installed: the download is missing." });
      return false;
    }
    updater._logger.info(`[updater] installing ${debPath}`);
    const result = installDebUpdate({
      debPath,
      isRoot: process.getuid?.() === 0,
      run: systemRun,
      exists: existsSync,
    });

    if (result.installed) {
      updater._logger.info(`[updater] installed ${result.version}`);
      if (options.isForceRunAfter) updater.app.relaunch();
      return true;
    }

    updater._logger.warn(
      `[updater] not installed (${result.reason}): expected ${result.expected ?? "?"}, ` +
        `dpkg reports ${result.found ?? "nothing"}; ${result.detail}`,
    );
    updater.autoInstallOnAppQuit = false;
    push({ status: "error", error: notInstalledMessage(result) });
    return false;
  };
}
