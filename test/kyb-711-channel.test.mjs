import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { relayHarness } from "./helpers/relay-harness.mjs";

/**
 * KYB-711 AC2 and AC4 at the channel: `studio:setMcpServerGrant`, the
 * registered handler called as `ipcMain` calls it (test/helpers/relay-harness.mjs).
 *
 * It accepts `never` as well as `always` and `ask`, still only for an id in
 * the stored list and over a readable `local-mcp.json`. Anything else is
 * refused, and `local-permissions.json` is left byte-for-byte as it was, or
 * not created where there was none.
 */

const relay = await relayHarness({ ipc: true });
const KEY = `mcp:${relay.SERVER_ID}`;

beforeEach(() => relay.reset());

const set = (input) => relay.rawInvoke("studio:setMcpServerGrant", input);

// ---- accepted ------------------------------------------------------------------------

for (const [value, label] of [
  ["never", "AC2"],
  ["always", "control"],
  ["ask", "control"],
]) {
  test(`KYB-711 ${label}: studio:setMcpServerGrant accepts ${value} for a stored id, under mcp:<id>, and keeps other entries`, () => {
    writeFileSync(relay.permsPath, JSON.stringify({ "local-mcp": "ask", "mcp:other": "always" }), "utf8");
    assert.deepEqual(set({ id: relay.SERVER_ID, value }), { ok: true, grants: [{ id: relay.SERVER_ID, value }] });
    assert.deepEqual(relay.grants(), { "local-mcp": "ask", "mcp:other": "always", [KEY]: value });
  });
}

// ---- AC4: refused, with nothing written ---------------------------------------------

const REFUSED = [
  ["an id that is not stored", { id: "not-stored", value: "never" }],
  ["an id that is not stored, at always", { id: "not-stored", value: "always" }],
  ["an empty id", { id: "", value: "never" }],
  ["an id that is not a string", { id: 7, value: "never" }],
  ["the value \"\"", { id: relay.SERVER_ID, value: "" }],
  ["the value ALWAYS", { id: relay.SERVER_ID, value: "ALWAYS" }],
  ["the value Never", { id: relay.SERVER_ID, value: "Never" }],
  ["the value 'never '", { id: relay.SERVER_ID, value: "never " }],
  ["the value yes", { id: relay.SERVER_ID, value: "yes" }],
  ["the value deny", { id: relay.SERVER_ID, value: "deny" }],
  ["the value null", { id: relay.SERVER_ID, value: null }],
  ["the value 1", { id: relay.SERVER_ID, value: 1 }],
  ["the value false", { id: relay.SERVER_ID, value: false }],
  ["no value", { id: relay.SERVER_ID }],
];

for (const [what, input] of REFUSED) {
  test(`KYB-711 AC4: studio:setMcpServerGrant with ${what} is refused and leaves local-permissions.json byte-for-byte unchanged`, () => {
    const before = `{\n  "local-mcp": "ask",\n  "${KEY}": "ask",\n  "mcp:other": "never"\n}`;
    writeFileSync(relay.permsPath, before, "utf8");
    const answer = set(input);
    assert.equal(answer.ok, false, `${what} was accepted: ${JSON.stringify(answer)}`);
    assert.equal(readFileSync(relay.permsPath, "utf8"), before, `${what} changed the file`);
  });

  test(`KYB-711 AC4: studio:setMcpServerGrant with ${what} does not create local-permissions.json`, () => {
    assert.equal(existsSync(relay.permsPath), false, "precondition: a grants file is already there");
    const answer = set(input);
    assert.equal(answer.ok, false, `${what} was accepted: ${JSON.stringify(answer)}`);
    assert.equal(existsSync(relay.permsPath), false, `${what} wrote a grants file`);
  });
}

for (const value of ["never", "always", "ask"]) {
  test(`KYB-711 AC4: over an unreadable local-mcp.json, ${value} for the stored id is refused and local-permissions.json is byte-for-byte unchanged`, () => {
    const before = JSON.stringify({ [KEY]: "always" });
    writeFileSync(relay.permsPath, before, "utf8");
    writeFileSync(relay.configPath, '{"servers":[{"id":"kyb706"', "utf8");
    assert.deepEqual(set({ id: relay.SERVER_ID, value }), { ok: false, reason: "unreadable" });
    assert.equal(readFileSync(relay.permsPath, "utf8"), before);
  });

  test(`KYB-711 AC4: over an unreadable local-mcp.json, ${value} for the stored id does not create local-permissions.json`, () => {
    writeFileSync(relay.configPath, '{"servers":[{"id":"kyb706"', "utf8");
    assert.equal(existsSync(relay.permsPath), false, "precondition: a grants file is already there");
    assert.equal(set({ id: relay.SERVER_ID, value }).ok, false);
    assert.equal(existsSync(relay.permsPath), false, "a refused set wrote a grants file");
  });
}
