import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { relayHarness } from "./helpers/relay-harness.mjs";
import { contextBridgeCopy } from "./helpers/context-bridge.mjs";

/**
 * KYB-711: the agent grant's dropdown on a server's row, Ask, Always or Never.
 *
 * The real `Plugins` under jsdom (`test/helpers/mcp-form-dom.mjs`), joined to
 * the real IPC handlers by `contextBridgeCopy`, and the real relay handler
 * (`test/helpers/relay-harness.mjs`) in the same process over the same
 * userData folder, as test/kyb-706-panel-grant.test.mjs joins them. A value
 * chosen on screen is followed through `local-permissions.json` to what an
 * agent's request gets.
 *
 * "Denied" is the relay answering `denied` with no card. "Not started" is
 * `serverStatus(id).running` false and no marker written by the fixture.
 *
 * AC1 (row), AC2, AC3, AC7 (rows) and AC8. The forms are
 * test/kyb-711-forms.test.mjs and the channel test/kyb-711-channel.test.mjs.
 */

const relay = await relayHarness({ ipc: true });
const dom = await import("./helpers/mcp-form-dom.mjs");

const KEY = `mcp:${relay.SERVER_ID}`;
const NAME = "KYB 706 fixture";
const LABEL = "Agent access";
const OLD_LABEL = "Allow agents to start and use this server";
const SENTENCE = "Use local services is set to Never in Settings, so agents can't use this server.";

const B = "kyb711b";
const B_NAME = "KYB 711 second fixture";
const markerB = join(relay.dir, "kyb711b-started.json");
const serverB = () =>
  relay.storedServer({ id: B, name: B_NAME, args: [relay.fixture, markerB, "DISTINCT_ARG_711"], env: {} });

beforeEach(() => {
  relay.reset();
  rmSync(markerB, { force: true });
});

function joinedApi() {
  const across = (channel, ...args) => contextBridgeCopy(relay.rawInvoke(channel, ...args.map(contextBridgeCopy)));
  return {
    ...dom.bridge().api,
    credentialStoreAvailable: async () => across("studio:credentialStoreAvailable"),
    mcpServers: async () => across("studio:mcpServers"),
    saveMcpServers: async (servers, options) => across("studio:saveMcpServers", servers, options),
    revealMcpEnv: async (id, key) => across("studio:revealMcpEnv", id, key),
    mcpServerGrants: async () => across("studio:mcpServerGrants"),
    setMcpServerGrant: async (input) => across("studio:setMcpServerGrant", input),
    localPermissions: async () => across("studio:localPermissions"),
  };
}

const givenPerms = (perms) => writeFileSync(relay.permsPath, JSON.stringify(perms, null, 2), "utf8");

/** The grant dropdown inside `root`, found by its accessible name. */
const grantIn = (root) => root?.querySelector(`select[aria-label="${LABEL}"]`) ?? undefined;

/** The dropdown on a server's row. Fails when the row or its dropdown is not on screen. */
function rowGrant(host, name = NAME) {
  const r = dom.row(host, name);
  assert.ok(r, `no row named ${name}`);
  const select = grantIn(r);
  assert.ok(select, `${name}'s row has no "${LABEL}" dropdown`);
  return select;
}

/** No checkbox with KYB-706's words anywhere under `root`. */
function noOldBox(root, where) {
  const boxes = [...root.querySelectorAll("label")].filter((l) => (l.textContent ?? "").includes(OLD_LABEL));
  assert.equal(boxes.length, 0, `${where} still has a "${OLD_LABEL}" box`);
  assert.ok(!dom.text(root).includes(OLD_LABEL), `${where} still says "${OLD_LABEL}"`);
}

async function withPanel(fn) {
  const mounted = await dom.mount(joinedApi());
  try {
    return await fn(mounted.host);
  } finally {
    await mounted.unmount();
  }
}

/** A request whose first outcome must be an answer, not a card. */
async function servedWithoutCard(payload, what) {
  const cardsBefore = relay.cards.length;
  const pending = relay.request("local-mcp", payload);
  const first = await pending.first;
  if (first.card) relay.localExec.answerAsk(first.card.id, false, false);
  assert.ok(!first.card, `${what} raised a card`);
  assert.equal(first.response.denied, undefined, `${what} was denied: ${JSON.stringify(first.response)}`);
  assert.ok(first.response.result, `${what} was not served: ${JSON.stringify(first.response)}`);
  assert.equal(relay.cards.length, cardsBefore, `${what} raised a card`);
  return first.response;
}

/** The first outcome must be a denial, with no card. A card that came is refused, so nothing hangs. */
async function deniedWithoutCard(payload, what) {
  const cardsBefore = relay.cards.length;
  const pending = relay.request("local-mcp", payload);
  const first = await pending.first;
  if (first.card) relay.localExec.answerAsk(first.card.id, false, false);
  assert.ok(!first.card, `${what} sent a card`);
  assert.deepEqual(first.response, { id: pending.id, denied: true }, `${what} was not denied: ${JSON.stringify(first.response)}`);
  assert.equal(relay.cards.length, cardsBefore, `${what} sent a card`);
}

/** The first outcome must be a card, with the server not started behind it. The card is refused once checked. */
async function cardNotStarted(payload, what) {
  const pending = relay.request("local-mcp", payload);
  const first = await pending.first;
  assert.ok(first.card, `${what} was answered without a card: ${JSON.stringify(first.response)}`);
  relay.notStarted(`${what}: before the card was answered`);
  relay.localExec.answerAsk(first.card.id, false, false);
  assert.deepEqual(await pending.response, { id: pending.id, denied: true });
  relay.notStarted(`${what}: after the card was refused`);
}

const LIST = { server: relay.SERVER_ID, method: "tools/list" };

// ---- AC1: the row's dropdown shows the stored grant ---------------------------------

for (const [what, perms, expected] of [
  ["no grant stored", null, "ask"],
  ["mcp:<id> = ask", { [KEY]: "ask" }, "ask"],
  ["mcp:<id> = always", { [KEY]: "always" }, "always"],
  ["mcp:<id> = never", { [KEY]: "never" }, "never"],
]) {
  test(`KYB-711 AC1: with ${what}, the row's dropdown reads ${expected}, and no "Allow agents" checkbox remains`, async () => {
    if (perms) givenPerms(perms);
    await withPanel(async (host) => {
      const select = rowGrant(host);
      assert.equal(select.value, expected, `the row's dropdown reads ${select.value}`);
      assert.deepEqual(
        [...select.options].map((o) => [o.value, o.textContent]),
        [
          ["ask", "Ask"],
          ["always", "Always"],
          ["never", "Never"],
        ],
      );
      assert.equal(select.disabled, false, "the dropdown is disabled with the local services row at its default");
      assert.equal(dom.row(host, NAME).querySelectorAll('input[type="checkbox"]').length, 0, "the row still has a checkbox");
      noOldBox(host, "the panel");
    });
  });
}

// ---- AC2: Never from the row refuses the server -------------------------------------

test("KYB-711 AC2: choosing Never on the row stores mcp:<id> = never, and the next tools/list is denied with no card and the server not started", async () => {
  await withPanel(async (host) => {
    assert.equal(rowGrant(host).value, "ask", "precondition: the dropdown does not read Ask with no grant stored");
    await dom.choose(rowGrant(host), "never");
    assert.equal(relay.grants()[KEY], "never", `choosing Never stored ${JSON.stringify(relay.grants())}`);
    assert.equal(rowGrant(host).value, "never", "the dropdown does not read Never after choosing it");
    assert.ok(!dom.text(dom.row(host, NAME)).includes("didn\u2019t work"), "the row says the set failed");
  });
  await deniedWithoutCard(LIST, "tools/list at Never");
  relay.notStarted("tools/list at Never");
});

test("KYB-711 AC2: choosing Never on a row at Always stores never, and the next tools/list is denied with no card and the server not started", async () => {
  givenPerms({ [KEY]: "always" });
  await withPanel((host) => dom.choose(rowGrant(host), "never"));
  assert.equal(relay.grants()[KEY], "never");
  await deniedWithoutCard(LIST, "tools/list at Never");
  relay.notStarted("tools/list at Never");
});

// ---- AC3: Always and Ask from the row -----------------------------------------------

test("KYB-711 AC3: choosing Always on the row serves tools/list with no card, then choosing Ask stores ask and the next tools/list sends a card with the server not started", async () => {
  await withPanel(async (host) => {
    await dom.choose(rowGrant(host), "always");
    assert.equal(relay.grants()[KEY], "always", `choosing Always stored ${JSON.stringify(relay.grants())}`);
    const listed = await servedWithoutCard(LIST, "tools/list at Always");
    assert.deepEqual(listed.result.tools.map((t) => t.name), ["echo"]);
    assert.equal(relay.running(), true, "precondition: the server did not start at Always");

    // So that "not started" below is about the request at Ask.
    relay.localMcp.stopAll();
    rmSync(relay.marker, { force: true });

    await dom.choose(rowGrant(host), "ask");
    assert.equal(relay.grants()[KEY], "ask", `choosing Ask stored ${JSON.stringify(relay.grants())}`);
    assert.equal(rowGrant(host).value, "ask");
  });
  await cardNotStarted(LIST, "tools/list back at Ask");
});

test("KYB-711 AC3: choosing Ask on a row at Never stores ask, and the next tools/list sends a card with the server not started", async () => {
  givenPerms({ [KEY]: "never" });
  await withPanel(async (host) => {
    assert.equal(rowGrant(host).value, "never", "precondition: the dropdown does not read Never");
    await dom.choose(rowGrant(host), "ask");
    assert.equal(rowGrant(host).value, "ask");
  });
  assert.equal(relay.grants()[KEY], "ask", `choosing Ask stored ${JSON.stringify(relay.grants())}`);
  await cardNotStarted(LIST, "tools/list at Ask after Never");
});

test("KYB-711 AC3: a choice main refuses is said on the row, and the dropdown goes back to the stored value", async () => {
  givenPerms({ [KEY]: "never" });
  await withPanel(async (host) => {
    // The server leaves the stored list behind the panel's back, so main
    // refuses the id as not stored.
    relay.givenStored([]);
    await dom.choose(rowGrant(host), "always");
    assert.equal(relay.grants()[KEY], "never", "the refused set changed what is stored");
    assert.ok(
      dom.text(dom.row(host, NAME)).includes("That didn\u2019t work. Please try again."),
      `the refusal is not said: ${dom.text(dom.row(host, NAME))}`,
    );
    assert.equal(rowGrant(host).value, "never", "the dropdown shows a value that was refused");
  });
});

// ---- AC7: the rows say when Settings is at Never ------------------------------------

test("KYB-711 AC7: with local-mcp = never, every server row shows the sentence and a disabled dropdown still showing its stored value", async () => {
  relay.givenStored([relay.storedServer(), serverB()]);
  givenPerms({ "local-mcp": "never", [KEY]: "always", [`mcp:${B}`]: "never" });
  await withPanel(async (host) => {
    for (const [name, stored] of [
      [NAME, "always"],
      [B_NAME, "never"],
    ]) {
      assert.ok(dom.text(dom.row(host, name)).includes(SENTENCE), `${name}'s row does not say: ${dom.text(dom.row(host, name))}`);
      assert.equal(rowGrant(host, name).disabled, true, `${name}'s dropdown is not disabled`);
      assert.equal(rowGrant(host, name).value, stored, `${name}'s dropdown does not show the stored ${stored}`);
    }
  });
  // The row is enforced in main whatever the grant says.
  await deniedWithoutCard(LIST, "tools/list with the row at Never");
  relay.notStarted("tools/list with the row at Never");
});

test("KYB-711 AC7: with local-mcp = never, a change event that reaches the disabled row dropdown writes nothing", async () => {
  givenPerms({ "local-mcp": "never", [KEY]: "ask" });
  const before = readFileSync(relay.permsPath);
  await withPanel(async (host) => {
    assert.equal(rowGrant(host).disabled, true, "precondition: the row's dropdown is not disabled");
    await dom.choose(rowGrant(host), "always");
  });
  assert.deepEqual(readFileSync(relay.permsPath), before, `the disabled row wrote: ${JSON.stringify(relay.grants())}`);
});

for (const row of ["ask", "always"]) {
  test(`KYB-711 AC7: with local-mcp = ${row}, no row shows the sentence and no dropdown is disabled`, async () => {
    relay.givenStored([relay.storedServer(), serverB()]);
    givenPerms({ "local-mcp": row, [KEY]: "never", [`mcp:${B}`]: "always" });
    await withPanel(async (host) => {
      assert.ok(!dom.text(host).includes(SENTENCE), "the sentence is shown with the row not at Never");
      for (const name of [NAME, B_NAME]) {
        assert.equal(rowGrant(host, name).disabled, false, `${name}'s dropdown is disabled`);
      }
      assert.equal(rowGrant(host, NAME).value, "never");
      assert.equal(rowGrant(host, B_NAME).value, "always");
    });
  });
}

test("KYB-711 AC7: the panel reads the local services row again when the server list is reloaded", async () => {
  givenPerms({ "local-mcp": "ask" });
  await withPanel(async (host) => {
    assert.ok(!dom.text(host).includes(SENTENCE), "precondition: the sentence is shown at Ask");
    // Changed in Settings while the panel is open; a save reloads the list.
    givenPerms({ "local-mcp": "never" });
    await dom.menu(host, NAME, "Turn off");
    assert.ok(dom.text(dom.row(host, NAME)).includes(SENTENCE), "the reload did not read the row at Never");
    assert.equal(rowGrant(host).disabled, true);

    givenPerms({ "local-mcp": "ask" });
    await dom.menu(host, NAME, "Turn on");
    assert.ok(!dom.text(host).includes(SENTENCE), "the reload did not read the row back at Ask");
    assert.equal(rowGrant(host).disabled, false);
  });
});

test("KYB-711 AC7: a bridge with no localPermissions shows the rows as not at Never, and does not fail", async () => {
  givenPerms({ "local-mcp": "never", [KEY]: "always" });
  const api = joinedApi();
  delete api.localPermissions;
  const mounted = await dom.mount(api);
  try {
    assert.equal(rowGrant(mounted.host).value, "always");
    assert.equal(rowGrant(mounted.host).disabled, false);
    assert.ok(!dom.text(mounted.host).includes(SENTENCE));
  } finally {
    await mounted.unmount();
  }
});

test("KYB-711 AC7: a localPermissions call that rejects shows the rows as not at Never, and does not fail", async () => {
  givenPerms({ "local-mcp": "never", [KEY]: "always" });
  const api = { ...joinedApi(), localPermissions: async () => Promise.reject(new Error("KYB-711 bridge failure")) };
  const mounted = await dom.mount(api);
  try {
    assert.equal(rowGrant(mounted.host).value, "always");
    assert.equal(rowGrant(mounted.host).disabled, false);
  } finally {
    await mounted.unmount();
  }
});

// ---- AC8: the refused-on-a-card line is gone ----------------------------------------

test("KYB-711 AC8: after a card's Never, the row's dropdown reads Never and \"Agents were refused on a card.\" appears nowhere", async () => {
  const pending = relay.request("local-mcp", LIST);
  const first = await pending.first;
  assert.ok(first.card, "precondition: no card for an ungranted tools/list");
  relay.localExec.answerAsk(first.card.id, false, true);
  assert.deepEqual(await pending.response, { id: pending.id, denied: true });
  assert.equal(relay.grants()[KEY], "never", "precondition: the card's Never was not stored");

  await withPanel(async (host) => {
    assert.equal(rowGrant(host).value, "never", "the card's Never does not read Never");
    assert.ok(!dom.text(host).includes("Agents were refused on a card."), "the refused-on-a-card line is still shown");
    assert.ok(!dom.text(host).includes("refused on a card"), "a refused-on-a-card line is still shown");
  });
});
