import { test, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * KYB-710: setting the local services row through the registered
 * `studio:setLocalPermission` handler, followed through
 * `local-permissions.json` to what an agent's request then gets.
 *
 * `writeAtomic` is the real one, wrapped only to count the writes made to the
 * permissions file, so "one write for the row and its servers" is measured
 * rather than read off the code. Mocked before the relay harness loads any
 * main-process module, as `mock.module` requires.
 */

const realAtomic = await import("../src/main/atomicWrite.ts?kyb-710-real");
const permsWrites = [];
mock.module("../src/main/atomicWrite.ts", {
  exports: {
    ...realAtomic,
    writeAtomic: (target, data, options) => {
      if (target.endsWith("local-permissions.json")) permsWrites.push(JSON.parse(data));
      return realAtomic.writeAtomic(target, data, options);
    },
  },
});

const { relayHarness } = await import("./helpers/relay-harness.mjs");
const relay = await relayHarness({ ipc: true });
const ipc = await import("../src/main/ipc.ts");

const A = relay.SERVER_ID;
const B = "kyb710b";
const C = "kyb710c";
const markerB = join(relay.dir, "kyb710b-started.json");
const markerC = join(relay.dir, "kyb710c-started.json");

/** Stored servers with no env, so a save through the real handler needs no credential store. */
const serverA = () => relay.storedServer({ env: {} });
const serverB = () =>
  relay.storedServer({ id: B, name: "KYB 710 second fixture", args: [relay.fixture, markerB, "B"], env: {} });
const serverC = () =>
  relay.storedServer({ id: C, name: "KYB 710 added later", args: [relay.fixture, markerC, "C"], env: {} });

beforeEach(() => {
  relay.reset();
  for (const m of [markerB, markerC]) rmSync(m, { force: true });
  relay.givenStored([serverA(), serverB()]);
  permsWrites.length = 0;
});

const givenPerms = (perms) => writeFileSync(relay.permsPath, JSON.stringify(perms, null, 2), "utf8");
const bytes = () => (existsSync(relay.permsPath) ? readFileSync(relay.permsPath) : null);
const setRow = (input) => relay.rawInvoke("studio:setLocalPermission", input);

const tools = (server) => ({ server, method: "tools/list" });

async function servedWithoutCard(pending, what) {
  const cardsBefore = relay.cards.length;
  const first = await pending.first;
  if (first.card) relay.localExec.answerAsk(first.card.id, false, false);
  assert.ok(!first.card, `${what} sent a card`);
  assert.equal(first.response.denied, undefined, `${what} was denied: ${JSON.stringify(first.response)}`);
  assert.deepEqual(first.response.result?.tools?.map((t) => t.name), ["echo"], `${what} was not served: ${JSON.stringify(first.response)}`);
  assert.equal(relay.cards.length, cardsBefore, `${what} sent a card`);
}

/** A card must come first, and the server must not be running; the card is then refused. */
async function cardAndNotStarted(pending, id, what) {
  const first = await pending.first;
  assert.ok(first.card, `${what} was answered without a card: ${JSON.stringify(first.response)}`);
  assert.equal(relay.running(id), false, `${what}: ${id} started before its card was answered`);
  relay.localExec.answerAsk(first.card.id, false, false);
  assert.deepEqual(await pending.response, { id: pending.id, denied: true });
  assert.equal(relay.running(id), false, `${what}: ${id} started after its card was refused`);
}

// ---- AC3: Always allows the servers that exist ----------------------------------------

test("KYB-710 AC3: choosing Always, with one server at no grant and one at ask, writes always for both and the row, and unattended tools/list on each is served with no card", async () => {
  givenPerms({ [`mcp:${B}`]: "ask" });
  const answered = setRow({ action: "local-mcp", value: "always" });
  assert.equal(answered["local-mcp"], "always", "the handler did not answer with the new row");

  const stored = relay.grants();
  assert.equal(stored["local-mcp"], "always");
  assert.equal(stored[`mcp:${A}`], "always", "the server with no grant was not set to always");
  assert.equal(stored[`mcp:${B}`], "always", "the server at ask was not set to always");

  relay.useWindow("none");
  await servedWithoutCard(relay.request("local-mcp", tools(A)), "tools/list on A");
  await servedWithoutCard(relay.request("local-mcp", tools(B)), "tools/list on B");
});

test("KYB-710 AC3: the row and its servers are one write, which keeps every other key in the file as it was", async () => {
  givenPerms({
    "run-command": "always",
    "read-file": "never",
    "mcp:gone": "never",
    "mcp:stray": "ask",
    "not-a-permission": "kept",
  });
  setRow({ action: "local-mcp", value: "always" });
  assert.equal(permsWrites.length, 1, `the permissions file was written ${permsWrites.length} times`);
  assert.deepEqual(relay.grants(), {
    "run-command": "always",
    "read-file": "never",
    "write-file": "ask",
    "list-directory": "ask",
    "local-mcp": "always",
    "mcp:gone": "never",
    "mcp:stray": "ask",
    "not-a-permission": "kept",
    [`mcp:${A}`]: "always",
    [`mcp:${B}`]: "always",
  });
  assert.deepEqual(permsWrites[0], relay.grants(), "the one write was not the whole result");
});

test("KYB-710: choosing Never writes the row only, in one write, and leaves every server's grant as it was", async () => {
  givenPerms({ "local-mcp": "ask", [`mcp:${A}`]: "always", [`mcp:${B}`]: "never" });
  setRow({ action: "local-mcp", value: "never" });
  assert.equal(permsWrites.length, 1);
  const stored = relay.grants();
  assert.equal(stored["local-mcp"], "never");
  assert.equal(stored[`mcp:${A}`], "always");
  assert.equal(stored[`mcp:${B}`], "never");
});

// ---- AC4: a server added after Always asks ------------------------------------------

test("KYB-710 AC4: after Always, a server added by a save (saveMcpServersResult) has no grant, and its tools/list sends a card and does not start it", async () => {
  setRow({ action: "local-mcp", value: "always" });
  assert.equal(relay.grants()[`mcp:${A}`], "always", "precondition: Always did not grant A");

  const saved = ipc.saveMcpServersResult([serverA(), serverB(), serverC()]);
  assert.equal(saved.ok, true, `the save failed: ${JSON.stringify(saved)}`);
  assert.equal(relay.grants()[`mcp:${C}`], undefined, "the new server has a grant");
  assert.equal(relay.grants()["local-mcp"], "always", "precondition: the row is still always");

  await cardAndNotStarted(relay.request("local-mcp", tools(C)), C, "tools/list on the new server");
  assert.equal(existsSync(markerC), false, "the new server's fixture wrote its marker");
});

// ---- AC5: Ask asks again ---------------------------------------------------------------

test("KYB-710 AC5: with every server at always, choosing Ask writes ask for each, and the next tools/list on each sends a card", async () => {
  givenPerms({ "local-mcp": "always", [`mcp:${A}`]: "always", [`mcp:${B}`]: "always" });
  setRow({ action: "local-mcp", value: "ask" });
  assert.equal(permsWrites.length, 1);
  const stored = relay.grants();
  assert.equal(stored["local-mcp"], "ask");
  assert.equal(stored[`mcp:${A}`], "ask", "A is still always");
  assert.equal(stored[`mcp:${B}`], "ask", "B is still always");

  await cardAndNotStarted(relay.request("local-mcp", tools(A)), A, "tools/list on A");
  await cardAndNotStarted(relay.request("local-mcp", tools(B)), B, "tools/list on B");
});

// ---- AC9: the channel refuses bad input ------------------------------------------------

const BAD = [
  ["an unknown action", { action: "run-anything", value: "always" }],
  ["an action that is an mcp: key", { action: `mcp:${A}`, value: "always" }],
  ["a __proto__ action", { action: "__proto__", value: "never" }],
  ["a value that is not a permission", { action: "run-command", value: "sometimes" }],
  ["a local-mcp value that is not a permission", { action: "local-mcp", value: "yes" }],
  ["a value in the wrong case", { action: "local-mcp", value: "Always" }],
  ["a missing value", { action: "local-mcp" }],
  ["a value that is an object", { action: "read-file", value: { toString: () => "always" } }],
  ["no input", undefined],
];

for (const [what, input] of BAD) {
  test(`KYB-710 AC9: studio:setLocalPermission with ${what} leaves local-permissions.json byte-for-byte unchanged`, async () => {
    givenPerms({ "local-mcp": "ask", "run-command": "ask", [`mcp:${A}`]: "never" });
    const before = bytes();
    let threw = false;
    try {
      setRow(input);
    } catch {
      threw = true;
    }
    assert.deepEqual(bytes(), before, `the file changed: ${readFileSync(relay.permsPath, "utf8")}`);
    assert.equal(threw, true, "the handler accepted it");
    assert.equal(permsWrites.length, 0, "the file was written");
  });
}

test("KYB-710 AC9: with no permissions file, bad input creates none", async () => {
  rmSync(relay.permsPath, { force: true });
  assert.throws(() => setRow({ action: "local-mcp", value: "sometimes" }));
  assert.equal(existsSync(relay.permsPath), false, "a permissions file was created");
});

test("KYB-710 AC9: control: each of the three values is accepted for local-mcp and for run-command", async () => {
  for (const action of ["local-mcp", "run-command"]) {
    for (const value of ["always", "ask", "never"]) {
      assert.equal(setRow({ action, value })[action], value);
      assert.equal(relay.grants()[action], value);
    }
  }
});

// ---- the config cannot be read ---------------------------------------------------------

test("KYB-710: with the server config unreadable, Always and Ask are refused and change nothing, and Never still applies to the row only", async () => {
  givenPerms({ "local-mcp": "ask", [`mcp:${A}`]: "always" });
  writeFileSync(relay.configPath, "{ this is not json", "utf8");
  const before = bytes();
  for (const value of ["always", "ask"]) {
    assert.throws(() => setRow({ action: "local-mcp", value }), { name: "ConfigUnreadableError" });
    assert.deepEqual(bytes(), before, `${value} changed the file with the config unreadable`);
  }
  assert.equal(setRow({ action: "local-mcp", value: "never" })["local-mcp"], "never");
  const stored = relay.grants();
  assert.equal(stored["local-mcp"], "never");
  assert.equal(stored[`mcp:${A}`], "always", "Never touched a server's grant");
});
