import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { relayHarness } from "./helpers/relay-harness.mjs";

/**
 * KYB-710: the local services row, observed through the real relay handler.
 *
 * Every request goes in on the poll, as the control plane sends one, and what
 * is asserted is what a person and a remote agent would see: a card on the
 * window, the body posted back, and whether Studio started a server process.
 * "Not started" is `serverStatus(id).running` false and no marker written by
 * the fixture (see test/helpers/relay-harness.mjs for why both).
 *
 * The row is set by writing `local-permissions.json` directly, as Studio would
 * leave it. Setting it through Settings is test/kyb-710-row-write.test.mjs.
 */

const relay = await relayHarness();

const A = relay.SERVER_ID;
const A_NAME = "KYB 706 fixture";
const B = "kyb710b";
const B_NAME = "KYB 710 second fixture";
const markerB = join(relay.dir, "kyb710b-started.json");

/** A second stored server with its own marker, so each start is told apart. */
const serverB = () =>
  relay.storedServer({ id: B, name: B_NAME, args: [relay.fixture, markerB, "DISTINCT_ARG_710"], env: {} });

beforeEach(() => {
  relay.reset();
  rmSync(markerB, { force: true });
  relay.givenStored([relay.storedServer(), serverB()]);
});

const givenPerms = (perms) => writeFileSync(relay.permsPath, JSON.stringify(perms, null, 2), "utf8");

/** Neither server process was spawned, and neither fixture wrote its marker. */
function neitherStarted(what) {
  relay.notStarted(what, A);
  assert.equal(relay.running(B), false, `${what}: Studio holds a running process for ${B}`);
  assert.equal(existsSync(markerB), false, `${what}: the second fixture wrote its marker`);
}

/** The first outcome must be a denial, with no card. A card that came is refused, so nothing hangs. */
async function deniedWithoutCard(pending, what) {
  const cardsBefore = relay.cards.length;
  const first = await pending.first;
  if (first.card) relay.localExec.answerAsk(first.card.id, false, false);
  assert.ok(!first.card, `${what} sent a card`);
  assert.deepEqual(first.response, { id: pending.id, denied: true }, `${what} was not denied: ${JSON.stringify(first.response)}`);
  assert.equal(relay.cards.length, cardsBefore, `${what} sent a card`);
  return first.response;
}

/** The first outcome must be a card. It is refused once checked. */
async function card(pending, what) {
  const first = await pending.first;
  assert.ok(first.card, `${what} was answered without a card: ${JSON.stringify(first.response)}`);
  assert.equal(first.card.id, pending.id);
  return first.card;
}

async function servedWithoutCard(pending, what) {
  const cardsBefore = relay.cards.length;
  const first = await pending.first;
  if (first.card) relay.localExec.answerAsk(first.card.id, false, false);
  assert.ok(!first.card, `${what} sent a card`);
  assert.equal(first.response.denied, undefined, `${what} was denied: ${JSON.stringify(first.response)}`);
  assert.equal(first.response.error, undefined, `${what} failed: ${JSON.stringify(first.response)}`);
  assert.ok("result" in first.response, `${what} was not served: ${JSON.stringify(first.response)}`);
  assert.equal(relay.cards.length, cardsBefore, `${what} sent a card`);
  return first.response;
}

const CALLS = {
  "tools/list": (server) => ({ server, method: "tools/list" }),
  "tools/call": (server) => ({ server, method: "tools/call", params: { name: "echo", arguments: {} } }),
};

// ---- AC1: Never stops a granted server ----------------------------------------------

for (const windowState of ["open", "none"]) {
  for (const [method, payload] of Object.entries(CALLS)) {
    test(`KYB-710 AC1: row never and the server's grant always, ${method} is denied with no card and the server is not started (window ${windowState})`, async () => {
      givenPerms({ "local-mcp": "never", [`mcp:${A}`]: "always" });
      relay.useWindow(windowState);
      await deniedWithoutCard(relay.request("local-mcp", payload(A)), method);
      neitherStarted(`${method} under Never`);
      // Never left the grant as it was.
      assert.equal(relay.grants()[`mcp:${A}`], "always");
    });
  }
}

test("KYB-710 AC1: row never, a server added later with no grant is denied with no card and is not started", async () => {
  givenPerms({ "local-mcp": "never", [`mcp:${A}`]: "always" });
  const C = "kyb710c";
  relay.givenStored([relay.storedServer(), serverB(), relay.storedServer({ id: C, name: "Added later", env: {} })]);
  await deniedWithoutCard(relay.request("local-mcp", CALLS["tools/list"](C)), "tools/list on a server added later");
  assert.equal(relay.running(C), false, "the server added later was started");
  neitherStarted("tools/list on a server added later");
});

// ---- AC2: Never hides the servers ------------------------------------------------------

for (const windowState of ["open", "none"]) {
  test(`KYB-710 AC2: row never, servers/list is denied and the reply carries no server id or name (window ${windowState})`, async () => {
    givenPerms({ "local-mcp": "never", [`mcp:${A}`]: "always" });
    relay.useWindow(windowState);
    const response = await deniedWithoutCard(relay.request("local-mcp", { method: "servers/list" }), "servers/list");
    // The request id is the harness's own ("kyb706-req-n"), so it is left out.
    const { id: _requestId, ...rest } = response;
    const body = JSON.stringify(rest);
    for (const leak of [A, A_NAME, B, B_NAME]) {
      assert.ok(!body.includes(leak), `the denial carries ${leak}: ${body}`);
    }
    neitherStarted("servers/list under Never");
  });
}

test("KYB-710 AC2: control: with the row at ask, servers/list is still answered with no card", async () => {
  givenPerms({ "local-mcp": "ask" });
  const response = await servedWithoutCard(relay.request("local-mcp", { method: "servers/list" }), "servers/list");
  assert.deepEqual(response.result, {
    servers: [
      { id: A, name: A_NAME },
      { id: B, name: B_NAME },
    ],
  });
  neitherStarted("servers/list at Ask");
});

// ---- the row's Always is not read at request time ------------------------------------

for (const row of ["always", "ask"]) {
  test(`KYB-710: row ${row}, a local-mcp request naming no server is denied with no card and nothing starts`, async () => {
    givenPerms({ "local-mcp": row, [`mcp:${A}`]: "always", [`mcp:${B}`]: "always" });
    await deniedWithoutCard(relay.request("local-mcp", { method: "tools/list" }), "tools/list naming no server");
    neitherStarted("a request naming no server");
  });
}

test("KYB-710: row always, a server with no grant still sends a card and is not started before it is answered", async () => {
  givenPerms({ "local-mcp": "always", [`mcp:${A}`]: "always" });
  const pending = relay.request("local-mcp", CALLS["tools/list"](B));
  const shown = await card(pending, "tools/list on a server with no grant");
  assert.equal(shown.detail, B_NAME);
  neitherStarted("before the card was answered");
  relay.localExec.answerAsk(shown.id, false, false);
  assert.deepEqual(await pending.response, { id: pending.id, denied: true });
  neitherStarted("refused");
});

// ---- AC1: Never holds against a card answered after it ---------------------------------

for (const remember of [false, true]) {
  test(`KYB-710 AC1: a card open when the row is set to Never is refused when answered ${remember ? "Always allow" : "Allow once"}, and the server is not started`, async () => {
    givenPerms({ "local-mcp": "ask" });
    const pending = relay.request("local-mcp", CALLS["tools/list"](A));
    const shown = await card(pending, "tools/list with no grant");
    neitherStarted("before the card was answered");
    // The person sets the row to Never while the card is still open.
    givenPerms({ "local-mcp": "never" });
    relay.localExec.answerAsk(shown.id, true, remember);
    assert.deepEqual(await pending.response, { id: pending.id, denied: true }, "an answer given after Never was served");
    neitherStarted("an allow answered after Never");
    assert.equal(relay.grants()["local-mcp"], "never", "the answer moved the row");
    // The remembered answer is about its server and is kept, as Never keeps every grant.
    assert.equal(relay.grants()[`mcp:${A}`], remember ? "always" : undefined);
  });
}

test("KYB-710 AC1: authorize() called directly refuses a granted server under Never, with no card", async () => {
  givenPerms({ "local-mcp": "never", [`mcp:${A}`]: "always" });
  const cardsBefore = relay.cards.length;
  const allowed = await relay.localExec.authorize(null, {
    id: "kyb710-direct",
    agent: "agent-kyb-710",
    action: "local-mcp",
    payload: CALLS["tools/list"](A),
  });
  assert.equal(allowed, false, "authorize() allowed a granted server under Never");
  assert.equal(relay.cards.length, cardsBefore, "authorize() sent a card");
});

// ---- AC7: a card's answer stays with its server ---------------------------------------

test("KYB-710 AC7: row ask, Always allow on server A's card writes mcp:A only; the row stays ask and server B still sends a card", async () => {
  givenPerms({ "local-mcp": "ask" });
  const first = relay.request("local-mcp", CALLS["tools/list"](A));
  const shown = await card(first, "tools/list on A");
  relay.localExec.answerAsk(shown.id, true, true);
  const served = await first.response;
  assert.deepEqual(served.result?.tools?.map((t) => t.name), ["echo"], `allowed, A was not served: ${JSON.stringify(served)}`);

  const stored = relay.grants();
  assert.equal(stored[`mcp:${A}`], "always", "Always allow was not stored for A");
  assert.equal(stored[`mcp:${B}`], undefined, "answering for A wrote a grant for B");
  assert.equal(stored["local-mcp"], "ask", "answering a server's card moved the row");
  assert.equal(relay.localExec.readPermissions()["local-mcp"], "ask");

  const second = relay.request("local-mcp", CALLS["tools/list"](B));
  const forB = await card(second, "tools/list on B");
  assert.equal(relay.running(B), false, "B started before its card was answered");
  relay.localExec.answerAsk(forB.id, false, false);
  assert.deepEqual(await second.response, { id: second.id, denied: true });
  assert.equal(relay.running(B), false, "B started after its card was refused");
});

test("KYB-710 AC7: row ask, Never on server A's card writes mcp:A = never only; the row stays ask", async () => {
  givenPerms({ "local-mcp": "ask" });
  const first = relay.request("local-mcp", CALLS["tools/list"](A));
  const shown = await card(first, "tools/list on A");
  relay.localExec.answerAsk(shown.id, false, true);
  assert.deepEqual(await first.response, { id: first.id, denied: true });
  const stored = relay.grants();
  assert.equal(stored[`mcp:${A}`], "never");
  assert.equal(stored[`mcp:${B}`], undefined);
  assert.equal(stored["local-mcp"], "ask", "answering a server's card moved the row");
  neitherStarted("refused and remembered");
});

// ---- AC8: the other four rows are untouched ------------------------------------------

const ACTIONS = [
  ["run-command", () => ({ command: "echo kyb-710" })],
  ["read-file", () => ({ path: join(relay.dir, "kyb710-read.txt") })],
  ["write-file", () => ({ path: join(relay.dir, "kyb710-written.txt"), content: "written by an agent" })],
  ["list-directory", () => ({ path: relay.dir })],
];

/**
 * A standing approval for `action` that serves `payload()`. Since KYB-721 a
 * path effect has no effect-wide Always: its standing approval is a grant on a
 * location, here the folder every payload above names or is inside.
 */
const standingAllow = (action) =>
  action === "run-command" ? { [action]: "always" } : { grants: [{ action, path: relay.dir, kind: "dir" }] };

for (const [action, payload] of ACTIONS) {
  test(`KYB-710 AC8: with local-mcp at never, ${action} is served with no card when standing-allowed, denied at never, and sends a card at ask`, async () => {
    writeFileSync(join(relay.dir, "kyb710-read.txt"), "something to read", "utf8");
    const written = join(relay.dir, "kyb710-written.txt");
    rmSync(written, { force: true });

    givenPerms({ "local-mcp": "never", ...standingAllow(action) });
    await servedWithoutCard(relay.request(action, payload()), `${action} when standing-allowed`);
    if (action === "write-file") assert.equal(existsSync(written), true, "an allowed write was not written");
    rmSync(written, { force: true });

    givenPerms({ "local-mcp": "never", [action]: "never" });
    await deniedWithoutCard(relay.request(action, payload()), `${action} at never`);
    if (action === "write-file") assert.equal(existsSync(written), false, "a refused write was written");

    givenPerms({ "local-mcp": "never", [action]: "ask" });
    const pending = relay.request(action, payload());
    const shown = await card(pending, `${action} at ask`);
    assert.equal(shown.action, action);
    relay.localExec.answerAsk(shown.id, false, false);
    assert.deepEqual(await pending.response, { id: pending.id, denied: true });
    if (action === "write-file") assert.equal(existsSync(written), false, "a refused write was written");
    assert.equal(relay.grants()["local-mcp"], "never");
  });
}
