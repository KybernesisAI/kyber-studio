import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { relayHarness } from "./helpers/relay-harness.mjs";

/**
 * KYB-706 AC1: the consent decision, observed through the real relay handler.
 *
 * Every request here goes in the way the control plane sends one, on the poll,
 * and what is asserted is what a person and a remote agent would see: a card on
 * the window, the body posted back to the relay, and whether the local server
 * process started (its marker file). Nothing here calls `authorize()`.
 *
 * Measured on 84809c5 before this file existed: widening `isDiscovery` to every
 * `local-mcp` method, or setting it to `true`, left the whole suite green.
 * Both must turn this file red.
 */

const relay = await relayHarness();

beforeEach(() => relay.reset());

/** The request's first outcome must be a card, and nothing may have started yet. */
async function expectCard(pending, what) {
  const first = await pending.first;
  assert.ok(first.card, `${what} was answered without a card: ${JSON.stringify(first.response)}`);
  assert.equal(first.card.id, pending.id);
  return first.card;
}

// ---- local-mcp with no grant: a card, and nothing starts before it is answered ----

test("KYB-706 AC1: tools/list on an enabled server with no grant sends a card, and the server does not start before it is answered", async () => {
  const pending = relay.request("local-mcp", { server: relay.SERVER_ID, method: "tools/list" });
  const card = await expectCard(pending, "tools/list");
  assert.equal(card.action, "local-mcp");
  assert.equal(card.detail, "KYB 706 fixture", "the card does not name the server");
  relay.notStarted("the server started before the card was answered");

  // Allow once: served, and only now does the server start. This is also the
  // positive control for both checks: the process is held, and the marker is
  // there once the reply has come back through it.
  relay.localExec.answerAsk(card.id, true, false);
  const response = await pending.response;
  assert.deepEqual(
    response.result?.tools?.map((t) => t.name),
    ["echo"],
    `allowed once, tools/list was not served: ${JSON.stringify(response)}`,
  );
  assert.equal(relay.running(), true, "allowed, Studio holds no process for the server");
  assert.equal(relay.started(), true, "allowed, the server did not start");
  assert.equal(relay.grants()[`mcp:${relay.SERVER_ID}`], undefined, "Allow once was remembered");
});

test("KYB-706 AC1: tools/call on an enabled server with no grant sends a card, and a refusal starts nothing", async () => {
  const pending = relay.request("local-mcp", {
    server: relay.SERVER_ID,
    method: "tools/call",
    params: { name: "echo", arguments: {} },
  });
  const card = await expectCard(pending, "tools/call");
  relay.notStarted("the server started before the card was answered");

  relay.localExec.answerAsk(card.id, false, false);
  const response = await pending.response;
  assert.deepEqual(response, { id: pending.id, denied: true });
  relay.notStarted("refused, the server started anyway");
});

// ---- no window to ask in: refused, and nothing starts -------------------------------

for (const windowState of ["none", "destroyed"]) {
  for (const method of ["tools/list", "tools/call"]) {
    test(`KYB-706 AC1: with no window (${windowState}), ${method} with no grant is denied and the server never starts`, async () => {
      relay.useWindow(windowState);
      const cardsBefore = relay.cards.length;
      const pending = relay.request("local-mcp", {
        server: relay.SERVER_ID,
        method,
        params: method === "tools/call" ? { name: "echo", arguments: {} } : {},
      });
      const response = await pending.response;
      assert.deepEqual(response, { id: pending.id, denied: true }, `${method} was not denied: ${JSON.stringify(response)}`);
      assert.equal(relay.cards.length, cardsBefore, "a card was sent to a window that is not there");
      relay.notStarted("the server started with nobody there to allow it");
    });
  }
}

// ---- the four other local actions each ask -----------------------------------------

const ACTIONS = [
  ["run-command", () => ({ command: "echo kyb-706" })],
  ["read-file", () => ({ path: join(relay.dir, "kyb706-read.txt") })],
  ["write-file", () => ({ path: join(relay.dir, "kyb706-written.txt"), content: "written by an agent" })],
  ["list-directory", () => ({ path: relay.dir })],
];

for (const [action, payload] of ACTIONS) {
  test(`KYB-706 AC1: ${action} sends a card, and a refusal is posted as denied`, async () => {
    writeFileSync(join(relay.dir, "kyb706-read.txt"), "something to read", "utf8");
    const pending = relay.request(action, payload());
    const card = await expectCard(pending, action);
    assert.equal(card.action, action);

    relay.localExec.answerAsk(card.id, false, false);
    assert.deepEqual(await pending.response, { id: pending.id, denied: true });
    if (action === "write-file") {
      assert.equal(existsSync(join(relay.dir, "kyb706-written.txt")), false, "a refused write was written");
    }
  });
}

// ---- servers/list: the one request answered without asking -------------------------

test("KYB-706 AC1: servers/list is answered with no card, and the server does not start", async () => {
  const cardsBefore = relay.cards.length;
  const pending = relay.request("local-mcp", { method: "servers/list" });
  const first = await pending.first;
  assert.ok(first.response, "servers/list raised a card");
  assert.deepEqual(first.response, {
    id: pending.id,
    result: { servers: [{ id: relay.SERVER_ID, name: "KYB 706 fixture" }] },
  });
  assert.equal(relay.cards.length, cardsBefore, "servers/list raised a card");
  relay.notStarted("listing which servers exist started one");
});

// ---- the grant the card writes is the one that is honoured ---------------------------

test("KYB-706 AC1: a card answered Always allow is remembered as mcp:<id>, and the next tools/list is served with no card", async () => {
  const first = relay.request("local-mcp", { server: relay.SERVER_ID, method: "tools/list" });
  const card = await expectCard(first, "tools/list");
  relay.localExec.answerAsk(card.id, true, true);
  assert.ok((await first.response).result, "allowed, tools/list was not served");
  assert.equal(relay.grants()[`mcp:${relay.SERVER_ID}`], "always", "Always allow was not stored under mcp:<id>");

  const cardsBefore = relay.cards.length;
  const second = relay.request("local-mcp", { server: relay.SERVER_ID, method: "tools/list" });
  const outcome = await second.first;
  assert.ok(outcome.response?.result, `granted, tools/list was not served without a card: ${JSON.stringify(outcome)}`);
  assert.equal(relay.cards.length, cardsBefore);
  assert.equal(JSON.parse(readFileSync(relay.permsPath, "utf8"))[`mcp:${relay.SERVER_ID}`], "always");
});
