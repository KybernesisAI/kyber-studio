import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { app, dialog } from "electron";

import { writeAtomic } from "./atomicWrite";

/**
 * Durable state for the desktop.
 *
 * A coding session that vanishes when the app restarts is not a working session.
 * The agent keeps its own memory, but the transcript, the eve session ids, and
 * the project you were in all live here so reopening Studio resumes rather than
 * starts over.
 *
 * Written atomically-ish and read defensively: a corrupt file must degrade to an
 * empty history, never to an app that will not start.
 */

function file(name: string): string {
  const dir = app.getPath("userData");
  // Electron normally creates userData itself, as 0700. If it has not, create
  // it the same way rather than at whatever the umask allows (0755 under 022).
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  return join(dir, name);
}

export function loadState<T>(name: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(file(name), "utf8")) as T;
  } catch {
    return fallback;
  }
}

export function saveState(name: string, value: unknown): void {
  try {
    // Atomic, and it tidies up after itself when it cannot be — see
    // ./atomicWrite for why the rename matters and what a failure leaves.
    // 0600: the state files hold conversations, so they are owner-only like
    // the app's other files, not just inside an owner-only directory (KYB-639).
    // Every save republishes the mode, so a file left at 0644 by an older
    // version is narrowed on its next save.
    writeAtomic(file(name), JSON.stringify(value), { mode: 0o600 });
  } catch (error) {
    // Losing a save is survivable; crashing on one is not. But a lost save
    // must at least be visible to whoever reads the log (KYB-621).
    console.error(`[state] could not save ${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Ask the OS for a folder. Returns null when the user cancels. */
export async function pickFolder(): Promise<string | null> {
  const res = await dialog.showOpenDialog({
    properties: ["openDirectory", "createDirectory"],
    title: "Choose a project folder",
    buttonLabel: "Use this folder",
  });
  return res.canceled || !res.filePaths[0] ? null : res.filePaths[0];
}
