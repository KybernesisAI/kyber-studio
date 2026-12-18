import { after, test } from "node:test";
import assert from "node:assert/strict";

import { REMOTE_AGENT, captureLogs, installBridge, occurrences, sleep } from "./fixtures/session-sync-harness.mjs";

/**
 * KYB-638, AC3: sending still works while every state save fails.
 *
 * `send` saves the question before it goes out. A save now reports its
 * failure to the store, and that must not reach the person's action: the
 * message is shown, it is sent, nothing throws, and nothing is left as an
 * unhandled rejection. Both ways a save can fail are covered: the handler
 * resolving to say so, and the bridge call itself rejecting.
 */
const bridge = installBridge();
const { useStore } = await import("@/lib/store");

after(() => window.close());

const unhandled = [];
process.on("unhandledRejection", (reason) => unhandled.push(reason));

test("signed in, with the thread adopted", async (t) => {
  captureLogs(t);
  await useStore.getState().signIn(() => {});
  await sleep(300);
  assert.equal(unhandled.length, 0);
});

for (const [how, saveState, reason] of [
  ["resolves saying it failed", async () => ({ ok: false, error: "EACCES: permission denied" }), /EACCES/],
  ["rejects", async () => {
    throw new Error("the bridge is gone");
  }, /the bridge is gone/],
]) {
  test(`a message is shown and sent while every save ${how}`, async (t) => {
    captureLogs(t);
    const errors = t.mock.method(console, "error", () => {});
    window.studio.saveState = saveState;
    const text = `sent while saves ${how}`;
    const before = bridge.sends.length;

    assert.doesNotThrow(() => useStore.getState().send(REMOTE_AGENT.id, text));
    assert.equal(occurrences(useStore, REMOTE_AGENT.id, text), 1, "the message was not shown");
    await sleep(300);

    assert.ok(
      bridge.sends.slice(before).some((s) => s.text === text),
      `the message was not sent: ${JSON.stringify(bridge.sends.slice(before))}`,
    );
    assert.equal(occurrences(useStore, REMOTE_AGENT.id, text), 1, "the message was lost or duplicated");
    assert.match(useStore.getState().saveFailures["conversations.json"] ?? "", reason, "this failure was not recorded");
    assert.deepEqual(unhandled, [], "a failed save was left as an unhandled rejection");
    assert.equal(errors.mock.callCount(), 0, `errors were logged: ${JSON.stringify(errors.mock.calls.map((c) => c.arguments))}`);
  });
}
