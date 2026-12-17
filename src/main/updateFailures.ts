/**
 * When a failed update is worth telling someone about (KYB-606).
 *
 * electron-updater reports every failure through one `error` event, whatever
 * caused it: the check Studio runs on a timer, the check a person asked for
 * with **Retry**, a download, an install. Until KYB-606 every one of them
 * became `idle`, which `UpdateRow` renders as nothing, so a feed that would
 * never work looked exactly like "up to date".
 *
 * Saying every failure at once would be wrong the other way: being offline,
 * or a repository with no release yet, is routine, and an app that nags about
 * it is worse than one that stays quiet. The code cannot tell a routine
 * failure from a permanent one by looking at it (which error codes
 * electron-updater really emits in the field has not been observed), so it
 * counts instead:
 *
 * - **A scheduled check** that fails adds one to a count of consecutive
 *   failures. Below `CHECK_FAILURES_BEFORE_SHOWING` nothing is shown, as
 *   before. At or above it, the row says the check is failing.
 * - **A successful check** of either kind resets the count to 0.
 * - **Anything a person started** (a Retry, a download, an install) is said on
 *   the first failure, and does not touch the count: they pressed a button and
 *   are waiting for the answer.
 * - **An error outside all of those**, such as electron-updater's own install
 *   on quit, is handled as before (logged, not shown) and does not touch the
 *   count either, so it cannot make a working feed look broken.
 *
 * The count is kept on disk. Studio checks 8 seconds after launch and every 6
 * hours after that, so a session shorter than 6 hours runs one check, and a
 * count held in memory would never reach the threshold for someone who quits
 * Studio every day.
 *
 * Nothing here imports Electron, so it can be driven directly from a test.
 */

import { readFileSync } from "node:fs";
import { writeAtomic } from "./atomicWrite";

/** Consecutive failed scheduled checks before the row says so. At least 2, so one failure followed by a success never shows. */
export const CHECK_FAILURES_BEFORE_SHOWING = 3;

/** The file, under `userData`, that holds the count. */
export const CHECK_FAILURES_FILE = "update-check-failures.json";

/** What the updater was doing when it reported an error; `null` when Studio had not asked it for anything. */
export type UpdaterAction = "scheduled-check" | "manual-check" | "download" | "install";

/** Which thing failed, as the row tells it. */
export type UpdateFailure = "check" | "download" | "install";

/** The count held at `path`. A missing, unreadable or malformed file counts as 0. */
export function readCheckFailures(path: string): number {
  try {
    const held = JSON.parse(readFileSync(path, "utf8")) as { consecutive?: unknown };
    const n = held.consecutive;
    return typeof n === "number" && Number.isInteger(n) && n >= 0 ? n : 0;
  } catch {
    return 0;
  }
}

/** Store the count. A failed write is not reported: the count only decides when to speak, and losing it means staying quiet a little longer. */
export function writeCheckFailures(path: string, consecutive: number): void {
  try {
    writeAtomic(path, `${JSON.stringify({ consecutive })}\n`);
  } catch {
    /* advisory; see above */
  }
}

/** A check succeeded: reset the count, writing only when there is something to reset. */
export function checkSucceeded(path: string): void {
  if (readCheckFailures(path) !== 0) writeCheckFailures(path, 0);
}

/**
 * An `error` arrived while `action` was in flight. Returns the failure to show,
 * or `null` to stay quiet, and updates the stored count for a scheduled check.
 */
export function failureToShow(action: UpdaterAction | null, path: string): UpdateFailure | null {
  switch (action) {
    case "scheduled-check": {
      const consecutive = readCheckFailures(path) + 1;
      writeCheckFailures(path, consecutive);
      return consecutive >= CHECK_FAILURES_BEFORE_SHOWING ? "check" : null;
    }
    case "manual-check":
      return "check";
    case "download":
      return "download";
    case "install":
      return "install";
    default:
      return null;
  }
}
