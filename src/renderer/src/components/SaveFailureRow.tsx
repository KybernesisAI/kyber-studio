import type { ReactNode } from "react";
import { type SavedFile, useStore } from "../lib/store";
import { Icon } from "./primitives";

/** What each state file holds, as the person knows it. */
const WHAT: Record<SavedFile, string> = {
  "conversations.json": "Conversations",
  "workspaces.json": "Workspaces",
};

/** The row's label for the files whose saves are failing, exported for its test. */
export function saveFailureLabel(files: SavedFile[]): string {
  const names = files.map((f) => WHAT[f]);
  const subject = names.length > 1 ? `${names[0]} and ${names.slice(1).join(" and ").toLowerCase()}` : names[0];
  return `${subject} aren't being saved`;
}

/**
 * Says, in the sidebar footer, that Studio cannot write its state (KYB-638).
 *
 * A failed save used to be logged and nothing else, and a packaged build has
 * no console, so the person found out only when their changes were missing at
 * the next launch. This row stands while a file's saves are failing and goes
 * on the next good save of it. It is one standing row, not a message per
 * save, because some saves run on every keystroke.
 *
 * It names the data, and the tooltip gives the reason: a read-only file, a
 * full disk or a folder Studio may not write are each something the person can
 * act on. Nothing else stops: sending and typing carry on, only unsaved.
 */
export function SaveFailureRow(): ReactNode {
  const failures = useStore((s) => s.saveFailures);
  const files = (Object.keys(WHAT) as SavedFile[]).filter((f) => failures[f] !== undefined);
  if (files.length === 0) return null;
  const detail = files
    .map((f) => `Studio can't write ${f}: ${failures[f]}`)
    .concat("Changes since then may be lost when Studio closes, unless a later save succeeds.")
    .join("\n");
  return (
    <div className="foot-row" role="status" title={detail} data-testid="save-failure">
      <Icon name="alert" size={15} />
      <span className="foot-row__label">{saveFailureLabel(files)}</span>
    </div>
  );
}
