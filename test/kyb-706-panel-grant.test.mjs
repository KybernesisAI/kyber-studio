import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { relayHarness } from "./helpers/relay-harness.mjs";
import { contextBridgeCopy } from "./helpers/context-bridge.mjs";

/**
 * KYB-706 AC2 to AC6: allowing a local MCP server from the panel.
 *
 * The real `Plugins` under jsdom (`test/helpers/mcp-form-dom.mjs`), joined to
 * the real IPC handlers by `contextBridgeCopy` as the KYB-704 panel tests join
 * them, and the real relay handler driven by `test/helpers/relay-harness.mjs`
 * in the same process, over the same userData folder. So a grant chosen on
 * screen is followed through `local-permissions.json` to what an agent's
 * request gets: a card, or an answer without one.
 *
 * Since KYB-711 the grant is a dropdown, Ask, Always or Never, where KYB-706
 * had a checkbox, and the channel accepts `never`. The tests here drive the
 * dropdown; what KYB-711 adds is in test/kyb-711-*.test.mjs.
 */

const relay = await relayHarness({ ipc: true });
const dom = await import("./helpers/mcp-form-dom.mjs");

const KEY = `mcp:${relay.SERVER_ID}`;
const NAME = "KYB 706 fixture";
/** The accessible name of the grant's dropdown (KYB-711). */
const LABEL = "Agents may use this server";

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
  };
}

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

async function withPanel(fn) {
  const mounted = await dom.mount(joinedApi());
  try {
    return await fn(mounted.host);
  } finally {
    await mounted.unmount();
  }
}

/** A request whose first outcome must be an answer, not a card. */
async function servedWithoutCard(action, payload, what) {
  const cardsBefore = relay.cards.length;
  const pending = relay.request(action, payload);
  const first = await pending.first;
  if (first.card) relay.localExec.answerAsk(first.card.id, false, false);
  assert.ok(!first.card, `${what} raised a card`);
  assert.equal(first.response.denied, undefined, `${what} was denied: ${JSON.stringify(first.response)}`);
  assert.ok(first.response.result, `${what} was not served: ${JSON.stringify(first.response)}`);
  assert.equal(relay.cards.length, cardsBefore, `${what} raised a card`);
  return first.response;
}

// ---- AC2: a server allowed from the panel is used with no card ----------------------

test("KYB-706 AC2: choosing Always on the row's dropdown stores mcp:<id> = always, and tools/list and tools/call are then served with no card", async () => {
  await withPanel(async (host) => {
    assert.equal(rowGrant(host).value, "ask", "precondition: the dropdown does not read Ask with no grant stored");
    await dom.choose(rowGrant(host), "always");
    assert.equal(rowGrant(host).value, "always", "the dropdown did not stay at Always");
  });

  // What the agent gets first, then what is stored: a grant under any other
  // key reads back as Always in the panel and is never honoured by authorize().
  const listed = await servedWithoutCard("local-mcp", { server: relay.SERVER_ID, method: "tools/list" }, "tools/list");
  assert.deepEqual(listed.result.tools.map((t) => t.name), ["echo"]);
  assert.equal(relay.started(), true, "the server did not start");
  const called = await servedWithoutCard(
    "local-mcp",
    { server: relay.SERVER_ID, method: "tools/call", params: { name: "echo", arguments: {} } },
    "tools/call",
  );
  assert.equal(called.result.content[0].text, "hello from the fixture");
  assert.equal(relay.grants()[KEY], "always", `choosing Always stored ${JSON.stringify(relay.grants())}`);
});

test("KYB-706 AC2: allowed from the panel, tools/list is served with no window open to ask in", async () => {
  await withPanel((host) => dom.choose(rowGrant(host), "always"));
  relay.useWindow("none");
  const listed = await servedWithoutCard("local-mcp", { server: relay.SERVER_ID, method: "tools/list" }, "tools/list");
  assert.deepEqual(listed.result.tools.map((t) => t.name), ["echo"]);
});

// ---- AC3: choosing Ask returns the server to Ask ------------------------------------

test("KYB-706 AC3: choosing Ask on the row's dropdown returns the server to Ask, and the next tools/list sends a card", async () => {
  writeFileSync(relay.permsPath, JSON.stringify({ [KEY]: "always" }), "utf8");
  await withPanel(async (host) => {
    assert.equal(rowGrant(host).value, "always", "precondition: an always grant does not read Always");
    await dom.choose(rowGrant(host), "ask");
    assert.equal(rowGrant(host).value, "ask", "the dropdown did not move to Ask");
  });
  assert.equal(relay.grants()[KEY], "ask");

  const pending = relay.request("local-mcp", { server: relay.SERVER_ID, method: "tools/list" });
  const first = await pending.first;
  assert.ok(first.card, `back at Ask, tools/list was served without a card: ${JSON.stringify(first.response)}`);
  relay.notStarted("the server started before the card was answered");
  relay.localExec.answerAsk(first.card.id, false, false);
  assert.deepEqual(await pending.response, { id: pending.id, denied: true });
});

// ---- AC4: a grant given while adding a server survives the add ----------------------

/** Add a server through the form, with its grant dropdown at `grant`, or left at Ask. */
async function addThroughForm(host, name, { grant }) {
  await dom.click(dom.buttonIn(host, "Add one on this computer"));
  const form = dom.form(host);
  assert.ok(form, "the add form did not open");
  const select = grantIn(form);
  assert.ok(select, `the add form has no "${LABEL}" dropdown`);
  assert.equal(select.value, "ask", "the add form's dropdown does not start at Ask");
  await dom.type(dom.field(host, "Name"), name);
  await dom.type(
    dom.field(host, "Command"),
    `${process.execPath} ${relay.fixture} ${relay.marker} DISTINCT_ARG_706`,
  );
  if (grant) await dom.choose(grantIn(dom.form(host)), grant);
  await dom.click(dom.buttonIn(dom.form(host), "Add"));
  assert.equal(dom.form(host), undefined, "the add form did not close");
}

test("KYB-706 AC4: Add with Always chosen in the form stores mcp:<id> = always for the new server, after the save", async () => {
  await withPanel(async (host) => {
    await addThroughForm(host, "Added With Grant", { grant: "always" });
    assert.equal(rowGrant(host, "Added With Grant").value, "always", "the new row's dropdown does not read Always");
  });
  const stored = JSON.parse(readFileSync(relay.configPath, "utf8")).servers.map((s) => s.id);
  assert.ok(stored.includes("added-with-grant"), `the server was not stored: ${stored}`);
  assert.equal(relay.grants()["mcp:added-with-grant"], "always", `after Add: ${JSON.stringify(relay.grants())}`);

  await servedWithoutCard("local-mcp", { server: "added-with-grant", method: "tools/list" }, "tools/list on the added server");
});

test("KYB-706 AC4: Add with the form's dropdown left at Ask stores no grant, and the new server still asks", async () => {
  await withPanel((host) => addThroughForm(host, "Added Without Grant", {}));
  assert.equal(relay.grants()["mcp:added-without-grant"], undefined);
  const pending = relay.request("local-mcp", { server: "added-without-grant", method: "tools/list" });
  const first = await pending.first;
  assert.ok(first.card, "an ungranted new server was served without a card");
  relay.localExec.answerAsk(first.card.id, false, false);
  await pending.response;
});

test("KYB-706 AC4: choosing Always in the edit form and saving stores mcp:<id> = always", async () => {
  await withPanel(async (host) => {
    await dom.menu(host, NAME, "Edit");
    const select = grantIn(dom.form(host));
    assert.ok(select, `the edit form has no "${LABEL}" dropdown`);
    assert.equal(select.value, "ask", "precondition: the edit form's dropdown does not read Ask with no grant stored");
    await dom.choose(select, "always");
    await dom.click(dom.buttonIn(dom.form(host), "Save"));
    assert.equal(rowGrant(host).value, "always");
  });
  assert.equal(relay.grants()[KEY], "always");
});

test("KYB-706 AC4: the row's dropdown changed while the edit form is open, then Save with the form's dropdown untouched, leaves the row's answer stored", async () => {
  writeFileSync(relay.permsPath, JSON.stringify({ [KEY]: "always" }), "utf8");
  await withPanel(async (host) => {
    await dom.menu(host, NAME, "Edit");
    assert.equal(grantIn(dom.form(host))?.value, "always", "precondition: the edit form's dropdown does not read Always over always");
    // The row's own dropdown stays usable while the form is open.
    await dom.choose(rowGrant(host), "ask");
    assert.equal(relay.grants()[KEY], "ask", "precondition: choosing Ask on the row did not store ask");
    await dom.click(dom.buttonIn(dom.form(host), "Save"));
    assert.equal(dom.form(host), undefined, "the edit form did not close");
  });
  assert.equal(relay.grants()[KEY], "ask", "an untouched form dropdown wrote the grant it opened with back over the row's");
});

test("KYB-706 AC4: Save on the edit form of a server refused on a card, with the dropdown untouched, leaves never stored", async () => {
  writeFileSync(relay.permsPath, JSON.stringify({ [KEY]: "never" }), "utf8");
  await withPanel(async (host) => {
    await dom.menu(host, NAME, "Edit");
    assert.equal(grantIn(dom.form(host))?.value, "never", "precondition: the edit form's dropdown does not read Never over never");
    await dom.click(dom.buttonIn(dom.form(host), "Save"));
    assert.equal(dom.form(host), undefined, "the edit form did not close");
  });
  assert.equal(relay.grants()[KEY], "never", "an untouched edit replaced a card's Never");
});

test("KYB-706: a refused grant on a row that is Off says so on its own line, and the row still says Off", async () => {
  relay.givenStored([relay.storedServer({ enabled: false })]);
  await withPanel(async (host) => {
    const meta = () => dom.text(dom.row(host, NAME)?.querySelector(".pl__meta"));
    assert.equal(meta(), "Off", "precondition: the row does not say Off");
    // The server leaves the stored list behind the panel's back, so main
    // refuses the id as not stored.
    relay.givenStored([]);
    await dom.choose(rowGrant(host), "always");
    assert.equal(relay.grants()[KEY], undefined, "precondition: the refused set stored something");
    assert.ok(
      dom.text(dom.row(host, NAME)).includes("That didn\u2019t work. Please try again."),
      `the refusal is not said: ${dom.text(dom.row(host, NAME))}`,
    );
    assert.equal(meta(), "Off", "the refusal took the row's Off");
    assert.equal(rowGrant(host).value, "ask", "the dropdown shows a grant that was refused, not the stored Ask");

    // Cleared on the next set that succeeds.
    relay.givenStored([relay.storedServer({ enabled: false })]);
    await dom.choose(rowGrant(host), "always");
    assert.equal(relay.grants()[KEY], "always");
    assert.ok(!dom.text(dom.row(host, NAME)).includes("didn\u2019t work"), "the refusal is still said after a set succeeded");
  });
});

// ---- AC5: one record, and removal clears it -----------------------------------------

test("KYB-706 AC5: a card answered Always allow shows as Always in that server's row dropdown", async () => {
  const pending = relay.request("local-mcp", { server: relay.SERVER_ID, method: "tools/list" });
  const first = await pending.first;
  assert.ok(first.card, "precondition: no card for an ungranted tools/list");
  relay.localExec.answerAsk(first.card.id, true, true);
  assert.ok((await pending.response).result);
  assert.equal(relay.grants()[KEY], "always", "precondition: the card's answer was not stored");

  await withPanel(async (host) => {
    assert.equal(rowGrant(host).value, "always", "the card's Always allow does not read Always");
  });
});

test("KYB-706 AC5: removing a server allowed from the panel leaves no mcp:<id> in local-permissions.json", async () => {
  await withPanel(async (host) => {
    await dom.choose(rowGrant(host), "always");
    assert.equal(relay.grants()[KEY], "always", "precondition: choosing Always stored nothing");
    await dom.menu(host, NAME, "Remove");
    assert.equal(dom.row(host, NAME), undefined, "the row is still there");
  });
  assert.ok(existsSync(relay.permsPath), "precondition: the grants file is gone altogether");
  assert.equal(
    Object.hasOwn(relay.grants(), KEY),
    false,
    `${KEY} outlived the server: ${readFileSync(relay.permsPath, "utf8")}`,
  );
});

test("KYB-706: a card's Never reads Never in the row's dropdown, and choosing Always replaces it with always", async () => {
  writeFileSync(relay.permsPath, JSON.stringify({ [KEY]: "never" }), "utf8");
  await withPanel(async (host) => {
    assert.equal(rowGrant(host).value, "never", "a stored never does not read Never");
    await dom.choose(rowGrant(host), "always");
    assert.equal(rowGrant(host).value, "always");
  });
  assert.equal(relay.grants()[KEY], "always");
});

test("KYB-706: over a damaged config no grant dropdown is shown, and the grants channel refuses", async () => {
  writeFileSync(relay.configPath, '{"servers":[{"id":"kyb706"', "utf8");
  await withPanel(async (host) => {
    assert.ok(dom.text(host).includes("damaged and can’t be read"), "precondition: not the damaged-config screen");
    assert.equal(grantIn(host), undefined, "a grant dropdown is shown over a list that cannot be read");
  });
  assert.deepEqual(relay.rawInvoke("studio:mcpServerGrants"), { ok: false, reason: "unreadable" });
});

// ---- AC6: the new channel refuses what it should ------------------------------------

const REFUSED = [
  ["an id that is not stored", { id: "not-stored", value: "always" }],
  ["an empty id", { id: "", value: "always" }],
  ["an id that is not a string", { id: ["kyb706"], value: "always" }],
  ["an id of __proto__", { id: "__proto__", value: "always" }],
  ["the value ALWAYS", { id: "kyb706", value: "ALWAYS" }],
  ["the value NEVER", { id: "kyb706", value: "NEVER" }],
  ["the value 'always '", { id: "kyb706", value: "always " }],
  ["the value true", { id: "kyb706", value: true }],
  ["no value", { id: "kyb706" }],
  ["no input", undefined],
  ["a bare id", "kyb706"],
];

for (const [what, input] of REFUSED) {
  test(`KYB-706 AC6: studio:setMcpServerGrant with ${what} is refused and leaves local-permissions.json byte-for-byte unchanged`, () => {
    const before = `{\n  "run-command": "ask",\n  "${KEY}": "ask",\n  "mcp:other": "never"\n}`;
    writeFileSync(relay.permsPath, before, "utf8");
    const answer = relay.rawInvoke("studio:setMcpServerGrant", input);
    assert.equal(answer.ok, false, `${what} was accepted: ${JSON.stringify(answer)}`);
    assert.equal(readFileSync(relay.permsPath, "utf8"), before, `${what} changed the file`);
  });
}

test("KYB-706 AC6: a refused set does not create local-permissions.json where there was none", () => {
  assert.equal(existsSync(relay.permsPath), false, "precondition: a grants file is already there");
  assert.equal(relay.rawInvoke("studio:setMcpServerGrant", { id: "not-stored", value: "always" }).ok, false);
  assert.equal(existsSync(relay.permsPath), false, "a refused set wrote a grants file");
});

test("KYB-706 AC6: over a damaged config a set is refused, and local-permissions.json is unchanged", () => {
  const before = JSON.stringify({ [KEY]: "ask" });
  writeFileSync(relay.permsPath, before, "utf8");
  writeFileSync(relay.configPath, '{"servers":[{"id":"kyb706"', "utf8");
  assert.deepEqual(relay.rawInvoke("studio:setMcpServerGrant", { id: "kyb706", value: "always" }), {
    ok: false,
    reason: "unreadable",
  });
  assert.equal(readFileSync(relay.permsPath, "utf8"), before);
});

test("KYB-706 AC6: a stored id with always, ask or never is accepted, under mcp:<id>, and other grants are kept", () => {
  writeFileSync(relay.permsPath, JSON.stringify({ "run-command": "always", "mcp:other": "never" }), "utf8");
  assert.deepEqual(relay.rawInvoke("studio:setMcpServerGrant", { id: "kyb706", value: "always" }), {
    ok: true,
    grants: [{ id: "kyb706", value: "always" }],
  });
  assert.deepEqual(relay.grants(), { "run-command": "always", "mcp:other": "never", [KEY]: "always" });
  assert.equal(relay.rawInvoke("studio:setMcpServerGrant", { id: "kyb706", value: "ask" }).ok, true);
  assert.equal(relay.grants()[KEY], "ask");
  // Accepted since KYB-711, which reversed KYB-706's refusal of never.
  assert.deepEqual(relay.rawInvoke("studio:setMcpServerGrant", { id: "kyb706", value: "never" }), {
    ok: true,
    grants: [{ id: "kyb706", value: "never" }],
  });
  assert.deepEqual(relay.grants(), { "run-command": "always", "mcp:other": "never", [KEY]: "never" });
});
