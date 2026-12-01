/**
 * Agents that run on Claude Code rather than eve.
 *
 * Such an agent keeps one conversation of its own (its Claude session) and Studio is a
 * window onto it, like any other place its owner talks to it. It speaks a small protocol
 * instead of eve's session protocol:
 *
 *   GET  /claude/v1/health             no sign-in: { ok, kind: "claude-code", protocol: 1 }
 *   GET  /claude/v1/thread?limit&before
 *                                      { version, items, busy, approvals, more }
 *   GET  /claude/v1/thread/wait?version=N
 *                                      the same, once version moves past N (or after ~25 s)
 *   POST /claude/v1/messages           { text, clientId } → 202
 *   POST /claude/v1/approvals/:id      { allow } → 200, or 404 once answered elsewhere
 *
 * Every read is the whole latest window, so the conversation shown is simply replaced by
 * it; the only thing this side adds is the person's own message between sending it and
 * the agent recording it.
 *
 * Pure functions only, so the rules are tested without a window.
 */
import { parseCard, type Card } from "@kybernesis/cards";
import type { Block } from "./types";

export const CLAUDE_KIND = "claude-code";
export const CLAUDE_PROTOCOL = 1;

/** One thing said in the agent's conversation. */
export interface ClaudeItem {
  id: string;
  role: "person" | "agent";
  origin?: "app" | "studio" | "buzz" | "timer" | "thread" | "channel";
  label?: string;
  text: string;
  at: string;
  clientId?: string;
  /** Cards under an answer (its show and artifact tools), in the shared card format. */
  cards?: Card[];
}

/** A permission prompt the agent is waiting on. */
export interface ClaudeApproval {
  id: string;
  tool: string;
  description: string;
  preview: string;
  at: string;
}

export interface ClaudeThread {
  version: number;
  items: ClaudeItem[];
  busy: { since: string; activity?: string } | null;
  approvals: ClaudeApproval[];
  more: boolean;
}

/** Whether a health answer is a Claude Code agent this version can talk to. */
export function isClaudeHealth(data: unknown): boolean {
  const d = (data ?? {}) as { kind?: unknown; protocol?: unknown };
  return d.kind === CLAUDE_KIND && d.protocol === CLAUDE_PROTOCOL;
}

/** Read a thread answer; anything malformed is null. */
export function readClaudeThread(data: unknown): ClaudeThread | null {
  const d = (data ?? {}) as Partial<ClaudeThread>;
  if (typeof d.version !== "number" || !Array.isArray(d.items)) return null;
  const items = d.items
    .filter((i): i is ClaudeItem => !!i && typeof i.id === "string" && (i.role === "person" || i.role === "agent") && typeof i.text === "string")
    .map((i) => {
      // The agent's cards are its own data: each is read again by the shared reader, and one
      // that cannot be drawn is dropped.
      const cards = Array.isArray(i.cards) ? i.cards.slice(0, 6).flatMap((c) => parseCard(c) ?? []) : [];
      const { cards: _c, ...rest } = i;
      return cards.length ? { ...rest, cards } : rest;
    });
  const approvals = (Array.isArray(d.approvals) ? d.approvals : []).filter(
    (a): a is ClaudeApproval => !!a && typeof a.id === "string" && typeof a.tool === "string",
  );
  const busy = d.busy && typeof d.busy === "object" && typeof d.busy.since === "string" ? d.busy : null;
  return { version: d.version, items, busy, approvals, more: Boolean(d.more) };
}

const time = (iso: string): number => {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : 0;
};

/** Where a person's words came from, when it was not this app or the Claude app. */
function via(item: ClaudeItem): string | undefined {
  if (item.origin === "buzz") return "In Buzz";
  if (item.origin === "channel" && item.label) return `In ${item.label}`;
  return undefined;
}

/** The id of the question block for an approval, and the approval id back from it. */
export const approvalBlockId = (id: string): string => `claude-approval:${id}`;
export function approvalIdOf(blockId: string): string | null {
  return blockId.startsWith("claude-approval:") ? blockId.slice("claude-approval:".length) : null;
}

/** The text block for a message this device sent and the agent has not recorded yet. */
export const pendingBlockId = (clientId: string): string => `claude-pending:${clientId}`;
export function pendingClientId(blockId: string): string | null {
  return blockId.startsWith("claude-pending:") ? blockId.slice("claude-pending:".length) : null;
}

/** A new client id for a message: letters and digits only, as the agent accepts. */
export function newClientId(now = Date.now(), random = Math.random()): string {
  return `s${now.toString(36)}${Math.floor(random * 1e9).toString(36)}`;
}

/**
 * The conversation as blocks: what the agent holds, then this device's messages it has
 * not recorded yet, then the prompts it is waiting on.
 *
 * A timer or a work thread's report is named, not quoted: it shows as a line across the
 * thread above the answer it produced. Words that came through another channel say where.
 */
export function claudeBlocks(thread: ClaudeThread, shown: Block[] = [], now = Date.now()): Block[] {
  const out: Block[] = [];
  const recorded = new Set<string>();
  for (const item of thread.items) {
    if (item.clientId) recorded.add(item.clientId);
    const at = time(item.at);
    if (item.role === "agent") {
      // Cards travel as a turn's work, so they are drawn under the reply like an eve agent's.
      if (item.cards?.length) {
        out.push({
          kind: "work",
          id: `claude-work:${item.id}`,
          at,
          steps: [{ callId: item.id, tool: "show", chip: "", label: "", status: "done", cards: item.cards }],
        });
      }
      out.push({ kind: "text", id: `claude:${item.id}`, role: "agent", text: item.text, at });
      continue;
    }
    if (!item.text) {
      out.push({ kind: "divider", id: `claude:${item.id}`, at, label: item.label ?? "From the agent's own timer" });
      continue;
    }
    const where = via(item);
    out.push({ kind: "text", id: `claude:${item.id}`, role: "user", text: item.text, at, ...(where ? { via: where } : {}) });
  }
  // Sent from here and not in the agent's record yet. Kept for ten minutes at most, so a
  // message the agent never took does not sit on screen as if it had.
  for (const b of shown) {
    if (b.kind !== "text") continue;
    const clientId = pendingClientId(b.id);
    if (!clientId || recorded.has(clientId)) continue;
    if (now - b.at > 10 * 60_000) continue;
    out.push(b);
  }
  for (const a of thread.approvals) {
    const answered = shown.find((b) => b.id === approvalBlockId(a.id) && b.kind === "question" && b.answered);
    if (answered) continue;
    const first = a.description.split(/(?<=\.)\s/)[0] ?? a.description;
    const preview = a.preview.length > 300 ? `${a.preview.slice(0, 300)}…` : a.preview;
    out.push({
      kind: "question",
      id: approvalBlockId(a.id),
      at: time(a.at) || now,
      requestId: a.id,
      prompt: `May I use ${a.tool}? ${first}${preview ? ` ${preview}` : ""}`,
      options: [
        { id: "allow", label: "Allow", style: "primary" },
        { id: "deny", label: "Deny", style: "danger" },
      ],
      allowFreeform: false,
    });
  }
  return out;
}

/** The working line while a turn runs. */
export function claudeActivity(thread: ClaudeThread): string | null {
  if (!thread.busy) return null;
  return thread.busy.activity ? `${thread.busy.activity}…` : "Working…";
}
