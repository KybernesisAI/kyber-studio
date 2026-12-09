import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { relayHarness } from "./helpers/relay-harness.mjs";
import { contextBridgeCopy } from "./helpers/context-bridge.mjs";

/**
 * KYB-711: the agent grant's dropdown in the add and edit form, Ask, Always or
 * Never.
 *
 * The real `Plugins` under jsdom joined to the real IPC handlers, and the real
 * relay handler, as test/kyb-711-row.test.mjs joins them. A grant chosen while
 * adding is written after the save that creates the server, because that save
 * forgets any grant under an id that arrives new (KYB-591). An untouched
 * dropdown on the edit form writes nothing.
 *
 * AC1 (forms), AC5, AC6 and AC7 (forms).
 */

const relay = await relayHarness({ ipc: true });
const dom = await import("./helpers/mcp-form-dom.mjs");

const KEY = `mcp:${relay.SERVER_ID}`;
const NAME = "KYB 706 fixture";
const LABEL = "Agent access";
const OLD_LABEL = "Allow agents to start and use this server";
const SENTENCE = "Use local services is set to Never in Settings, so agents can't use this server.";

beforeEach(() => relay.reset());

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

function rowGrant(host, name = NAME) {
  const r = dom.row(host, name);
  assert.ok(r, `no row named ${name}`);
  const select = grantIn(r);
  assert.ok(select, `${name}'s row has no "${LABEL}" dropdown`);
  return select;
}

/** The open form's dropdown. Fails when the form or its dropdown is not on screen. */
function formGrant(host) {
  const form = dom.form(host);
  assert.ok(form, "no form is open");
  const select = grantIn(form);
  assert.ok(select, `the form has no "${LABEL}" dropdown`);
  return select;
}

/** No checkbox and no KYB-706 words in the open form. */
function noOldBox(host) {
  const form = dom.form(host);
  assert.equal(form.querySelectorAll('input[type="checkbox"]').length, 0, "the form still has a checkbox");
  assert.ok(!dom.text(form).includes(OLD_LABEL), `the form still says "${OLD_LABEL}"`);
}

async function withPanel(fn) {
  const mounted = await dom.mount(joinedApi());
  try {
    return await fn(mounted.host);
  } finally {
    await mounted.unmount();
  }
}

async function openAdd(host) {
  await dom.click(dom.buttonIn(host, "Add one on this computer"));
  assert.ok(dom.form(host), "the add form did not open");
}

/** Fill the open add form with a working fixture server called `name`. */
async function fillAdd(host, name) {
  await dom.type(dom.field(host, "Name"), name);
  await dom.type(dom.field(host, "Command"), `${process.execPath} ${relay.fixture} ${relay.marker} DISTINCT_ARG_711`);
}

async function submit(host, button) {
  await dom.click(dom.buttonIn(dom.form(host), button));
  assert.equal(dom.form(host), undefined, `the form did not close on ${button}`);
}

const storedIds = () => JSON.parse(readFileSync(relay.configPath, "utf8")).servers.map((s) => s.id);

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

// ---- AC1: the forms' dropdown shows the stored grant --------------------------------

test("KYB-711 AC1: the add form's dropdown reads Ask, with no \"Allow agents\" checkbox", async () => {
  // A grant on the stored server, so a form that took it would read Always.
  givenPerms({ [KEY]: "always" });
  await withPanel(async (host) => {
    await openAdd(host);
    assert.equal(formGrant(host).value, "ask", `the add form's dropdown reads ${formGrant(host).value}`);
    assert.equal(formGrant(host).disabled, false);
    noOldBox(host);
  });
});

for (const [what, perms, expected] of [
  ["no grant stored", null, "ask"],
  ["mcp:<id> = ask", { [KEY]: "ask" }, "ask"],
  ["mcp:<id> = always", { [KEY]: "always" }, "always"],
  ["mcp:<id> = never", { [KEY]: "never" }, "never"],
]) {
  test(`KYB-711 AC1: with ${what}, the edit form's dropdown reads ${expected}, with no "Allow agents" checkbox`, async () => {
    if (perms) givenPerms(perms);
    await withPanel(async (host) => {
      await dom.menu(host, NAME, "Edit");
      assert.equal(formGrant(host).value, expected, `the edit form's dropdown reads ${formGrant(host).value}`);
      noOldBox(host);
    });
  });
}

// ---- AC5: a grant chosen while adding survives the add ------------------------------

test("KYB-711 AC5: Add with Never chosen stores mcp:<new id> = never after the save, and the new server is denied with no card", async () => {
  await withPanel(async (host) => {
    await openAdd(host);
    await fillAdd(host, "Added At Never");
    await dom.choose(formGrant(host), "never");
    await submit(host, "Add");
    assert.equal(rowGrant(host, "Added At Never").value, "never", "the new row's dropdown does not read Never");
  });
  assert.ok(storedIds().includes("added-at-never"), `the server was not stored: ${storedIds()}`);
  assert.equal(relay.grants()["mcp:added-at-never"], "never", `after Add: ${JSON.stringify(relay.grants())}`);
  await deniedWithoutCard({ server: "added-at-never", method: "tools/list" }, "tools/list on the server added at Never");
  relay.notStarted("tools/list on the server added at Never", "added-at-never");
});

test("KYB-711 AC5: Add with Always chosen stores mcp:<new id> = always after the save", async () => {
  await withPanel(async (host) => {
    await openAdd(host);
    await fillAdd(host, "Added At Always");
    await dom.choose(formGrant(host), "always");
    await submit(host, "Add");
    assert.equal(rowGrant(host, "Added At Always").value, "always");
  });
  assert.ok(storedIds().includes("added-at-always"), `the server was not stored: ${storedIds()}`);
  assert.equal(relay.grants()["mcp:added-at-always"], "always", `after Add: ${JSON.stringify(relay.grants())}`);
});

test("KYB-711 AC5: Add with the dropdown left at Ask stores no mcp:<new id>", async () => {
  await withPanel(async (host) => {
    await openAdd(host);
    await fillAdd(host, "Added At Ask");
    await submit(host, "Add");
    assert.equal(rowGrant(host, "Added At Ask").value, "ask");
  });
  assert.ok(storedIds().includes("added-at-ask"), `the server was not stored: ${storedIds()}`);
  assert.equal(Object.hasOwn(relay.grants(), "mcp:added-at-ask"), false, `after Add: ${JSON.stringify(relay.grants())}`);
});

test("KYB-711 AC5: Add with Always chosen and then Ask chosen again stores no mcp:<new id>", async () => {
  await withPanel(async (host) => {
    await openAdd(host);
    await fillAdd(host, "Added Back At Ask");
    await dom.choose(formGrant(host), "always");
    await dom.choose(formGrant(host), "ask");
    await submit(host, "Add");
  });
  assert.equal(Object.hasOwn(relay.grants(), "mcp:added-back-at-ask"), false, `after Add: ${JSON.stringify(relay.grants())}`);
});

// ---- AC6: the edit form saves what it shows -------------------------------------------

test("KYB-711 AC6: Save on the edit form of a server at never, with the dropdown untouched, leaves never stored", async () => {
  givenPerms({ [KEY]: "never" });
  await withPanel(async (host) => {
    await dom.menu(host, NAME, "Edit");
    assert.equal(formGrant(host).value, "never", "precondition: the edit form does not read Never");
    await submit(host, "Save");
  });
  assert.equal(relay.grants()[KEY], "never", `after Save: ${JSON.stringify(relay.grants())}`);
});

test("KYB-711 AC6: the row changed to Always while the edit form is open, then Save with the form's dropdown untouched, leaves always stored", async () => {
  await withPanel(async (host) => {
    await dom.menu(host, NAME, "Edit");
    assert.equal(formGrant(host).value, "ask", "precondition: the edit form does not read Ask with no grant stored");
    await dom.choose(rowGrant(host), "always");
    assert.equal(relay.grants()[KEY], "always", "precondition: choosing Always on the row stored nothing");
    assert.equal(formGrant(host).value, "always", "the untouched edit form does not show the row's new value");
    await submit(host, "Save");
  });
  assert.equal(relay.grants()[KEY], "always", `an untouched form wrote its own value over the row's: ${JSON.stringify(relay.grants())}`);
});

test("KYB-711 AC6: a server at never whose row is changed to Always while its edit form is open, then Always and Never chosen in the form and saved, stores never", async () => {
  givenPerms({ [KEY]: "never" });
  await withPanel(async (host) => {
    await dom.menu(host, NAME, "Edit");
    assert.equal(formGrant(host).value, "never", "precondition: the edit form does not read Never");
    await dom.choose(rowGrant(host), "always");
    assert.equal(relay.grants()[KEY], "always", "precondition: choosing Always on the row stored nothing");
    await dom.choose(formGrant(host), "always");
    await dom.choose(formGrant(host), "never");
    assert.equal(formGrant(host).value, "never", "precondition: the form does not show Never");
    await submit(host, "Save");
    assert.equal(rowGrant(host).value, "never", "the row does not read what the form showed at Save");
  });
  assert.equal(relay.grants()[KEY], "never", `the form showed Never at Save, but stored: ${JSON.stringify(relay.grants())}`);
});

test("KYB-711 AC6: choosing Always on the edit form and saving stores always", async () => {
  givenPerms({ [KEY]: "never" });
  await withPanel(async (host) => {
    await dom.menu(host, NAME, "Edit");
    await dom.choose(formGrant(host), "always");
    await submit(host, "Save");
    assert.equal(rowGrant(host).value, "always");
  });
  assert.equal(relay.grants()[KEY], "always", `after Save: ${JSON.stringify(relay.grants())}`);
});

test("KYB-711 AC6: when the grants can no longer be read while the edit form is open, the form shows no dropdown, and Save leaves the stored grant", async () => {
  givenPerms({ [KEY]: "always" });
  let grantsFail = false;
  const api = joinedApi();
  const realGrants = api.mcpServerGrants;
  api.mcpServerGrants = async () => {
    if (grantsFail) throw new Error("KYB-711 test: the grants read fails");
    return realGrants();
  };
  const mounted = await dom.mount(api);
  try {
    const host = mounted.host;
    await dom.menu(host, NAME, "Edit");
    assert.equal(formGrant(host).value, "always", "precondition: the edit form does not read Always");
    grantsFail = true;
    // Turning the server off saves, and every save reads the grants again.
    await dom.menu(host, NAME, "Turn off");
    assert.equal(Boolean(grantIn(dom.row(host, NAME))), false, "precondition: the row still shows a dropdown with the grants unknown");
    assert.ok(dom.form(host), "precondition: the edit form closed");
    assert.equal(Boolean(grantIn(dom.form(host))), false, "the form shows a dropdown while the grants are unknown");
    await submit(host, "Save");
  } finally {
    await mounted.unmount();
  }
  assert.equal(relay.grants()[KEY], "always", `after Save: ${JSON.stringify(relay.grants())}`);
});

// ---- AC7: the forms say when Settings is at Never -----------------------------------

test("KYB-711 AC7: with local-mcp = never, the add form shows the sentence and a disabled dropdown at Ask, and the server added gets no grant", async () => {
  givenPerms({ "local-mcp": "never" });
  await withPanel(async (host) => {
    await openAdd(host);
    assert.ok(dom.text(dom.form(host)).includes(SENTENCE), `the add form does not say: ${dom.text(dom.form(host))}`);
    assert.equal(formGrant(host).disabled, true, "the add form's dropdown is not disabled");
    assert.equal(formGrant(host).value, "ask");
    await fillAdd(host, "Added Under Never");
    // A change event reaching the disabled dropdown anyway sends nothing.
    await dom.choose(formGrant(host), "always");
    await submit(host, "Add");
  });
  assert.ok(storedIds().includes("added-under-never"), `the server was not stored: ${storedIds()}`);
  assert.equal(Object.hasOwn(relay.grants(), "mcp:added-under-never"), false, `after Add: ${JSON.stringify(relay.grants())}`);
});

test("KYB-711 AC7: with local-mcp = never, the edit form shows the sentence and a disabled dropdown at the stored value, and Save leaves it", async () => {
  givenPerms({ "local-mcp": "never", [KEY]: "always" });
  await withPanel(async (host) => {
    await dom.menu(host, NAME, "Edit");
    assert.ok(dom.text(dom.form(host)).includes(SENTENCE), `the edit form does not say: ${dom.text(dom.form(host))}`);
    assert.equal(formGrant(host).disabled, true, "the edit form's dropdown is not disabled");
    assert.equal(formGrant(host).value, "always", "the edit form's dropdown does not show the stored always");
    await dom.choose(formGrant(host), "never");
    await submit(host, "Save");
  });
  assert.equal(relay.grants()[KEY], "always", `after Save: ${JSON.stringify(relay.grants())}`);
});

for (const row of ["ask", "always"]) {
  test(`KYB-711 AC7: with local-mcp = ${row}, neither the add form nor the edit form shows the sentence or a disabled dropdown`, async () => {
    givenPerms({ "local-mcp": row, [KEY]: "never" });
    await withPanel(async (host) => {
      await openAdd(host);
      assert.ok(!dom.text(dom.form(host)).includes(SENTENCE), "the add form shows the sentence");
      assert.equal(formGrant(host).disabled, false, "the add form's dropdown is disabled");
      await dom.click(dom.buttonIn(dom.form(host), "Cancel"));

      await dom.menu(host, NAME, "Edit");
      assert.ok(!dom.text(dom.form(host)).includes(SENTENCE), "the edit form shows the sentence");
      assert.equal(formGrant(host).disabled, false, "the edit form's dropdown is disabled");
      assert.equal(formGrant(host).value, "never");
    });
  });
}
