import assert from "node:assert/strict";
import { test } from "node:test";
import {
  approvalBlockId,
  approvalIdOf,
  claudeActivity,
  claudeBlocks,
  isClaudeHealth,
  newClientId,
  pendingBlockId,
  readClaudeThread,
} from "../src/shared/claudeThread.ts";

const at = (s) => new Date(Date.UTC(2026, 11, 1, 8, 0, s)).toISOString();
const thread = (over = {}) => ({ version: 3, items: [], busy: null, approvals: [], more: false, ...over });

test("only a Claude Code health answer of this protocol counts", () => {
  assert.equal(isClaudeHealth({ ok: true, kind: "claude-code", protocol: 1 }), true);
  assert.equal(isClaudeHealth({ ok: true, kind: "claude-code", protocol: 2 }), false);
  assert.equal(isClaudeHealth({ ok: true }), false);
  assert.equal(isClaudeHealth(null), false);
});

test("a thread answer is read defensively", () => {
  assert.equal(readClaudeThread({ items: [] }), null);
  const t = readClaudeThread({ version: 2, items: [{ id: "a", role: "agent", text: "hi", at: at(1) }, { id: 5 }, null], approvals: [{ id: "x" }], busy: { since: at(1) } });
  assert.equal(t.items.length, 1);
  assert.equal(t.approvals.length, 0);
  assert.deepEqual(t.busy, { since: at(1) });
});

test("the agent's conversation becomes the chat: words, labelled other channels, named timers", () => {
  const blocks = claudeBlocks(
    thread({
      items: [
        { id: "p1", role: "person", origin: "app", label: "Claude app", text: "What's on today?", at: at(1) },
        { id: "a1", role: "agent", text: "Two meetings.", at: at(2) },
        { id: "p2", role: "person", origin: "buzz", label: "Buzz", text: "Thanks", at: at(3) },
        { id: "p3", role: "person", origin: "timer", label: "Routine: evening report", text: "", at: at(4) },
        { id: "a3", role: "agent", text: "All quiet.", at: at(5) },
      ],
    }),
  );
  assert.deepEqual(
    blocks.map((b) => [b.kind, b.role ?? b.label, b.text ?? ""]),
    [
      ["text", "user", "What's on today?"],
      ["text", "agent", "Two meetings."],
      ["text", "user", "Thanks"],
      ["divider", "Routine: evening report", ""],
      ["text", "agent", "All quiet."],
    ],
  );
  assert.equal(blocks[0].via, undefined);
  assert.equal(blocks[2].via, "In Buzz");
});

test("a message sent from here stays until the agent records it, then once only", () => {
  const now = Date.parse(at(10));
  const pending = { kind: "text", id: pendingBlockId("s1"), role: "user", text: "book a table", at: now - 1000 };
  const before = claudeBlocks(thread(), [pending], now);
  assert.equal(before.length, 1);
  assert.equal(before[0].id, pendingBlockId("s1"));
  const after = claudeBlocks(thread({ items: [{ id: "p9", role: "person", origin: "studio", text: "book a table", at: at(9), clientId: "s1" }] }), [pending], now);
  assert.equal(after.length, 1);
  assert.equal(after[0].id, "claude:p9");
  const stale = claudeBlocks(thread(), [{ ...pending, at: now - 11 * 60_000 }], now);
  assert.equal(stale.length, 0, "a message the agent never took does not stay forever");
});

test("a permission prompt is an Allow/Deny card until answered here", () => {
  const t = thread({ approvals: [{ id: "abcde", tool: "arcana_forget (arcana)", description: "Forget a memory. More words.", preview: '{"id":"1"}', at: at(3) }] });
  const [card] = claudeBlocks(t);
  assert.equal(card.kind, "question");
  assert.equal(card.id, approvalBlockId("abcde"));
  assert.equal(approvalIdOf(card.id), "abcde");
  assert.equal(card.prompt, 'May I use arcana_forget (arcana)? Forget a memory. {"id":"1"}');
  assert.deepEqual(card.options.map((o) => o.id), ["allow", "deny"]);
  assert.equal(card.allowFreeform, false);
  const answered = { ...card, answered: "Allow" };
  assert.equal(claudeBlocks(t, [answered]).length, 0, "an answered card is not offered again while the agent catches up");
  assert.equal(approvalIdOf("rq:1"), null);
});

test("the working line names the tool", () => {
  assert.equal(claudeActivity(thread()), null);
  assert.equal(claudeActivity(thread({ busy: { since: at(1) } })), "Working…");
  assert.equal(claudeActivity(thread({ busy: { since: at(1), activity: "Using Gmail" } })), "Using Gmail…");
});

test("client ids are letters and digits the agent accepts", () => {
  assert.match(newClientId(), /^[A-Za-z0-9]{1,64}$/);
  assert.notEqual(newClientId(1, 0.1), newClientId(1, 0.2));
});

test("an answer's cards are read again and drawn under it as the turn's work", () => {
  const stats = { kyb: 1, card: "stats", title: "Traffic", data: { tiles: [{ label: "Visitors", value: "1,200" }] } };
  const broken = { kyb: 1, card: "stats", data: {} };
  const t = readClaudeThread({ version: 1, items: [{ id: "a1", role: "agent", text: "Up a little.", at: at(1), cards: [stats, broken, "x"] }] });
  assert.equal(t.items[0].cards.length, 1);
  const blocks = claudeBlocks(t);
  assert.equal(blocks[0].kind, "work");
  assert.equal(blocks[0].steps[0].cards[0].card, "stats");
  assert.equal(blocks[1].kind, "text");
  assert.equal(blocks[1].text, "Up a little.");
  const plain = claudeBlocks(readClaudeThread({ version: 1, items: [{ id: "a2", role: "agent", text: "hi", at: at(2) }] }));
  assert.equal(plain.length, 1);
});
