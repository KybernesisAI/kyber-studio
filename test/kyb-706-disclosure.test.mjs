import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { relayHarness } from "./helpers/relay-harness.mjs";

/**
 * KYB-706 AC7: nothing of a server's stored configuration crosses the relay.
 *
 * A grant lets an agent start a server and list its tools with no card, so the
 * reply to that request leaves the machine with nobody looking at it. Asserted
 * on the bodies posted to `/api/local-exec/responses` by the real handler,
 * which is exactly what a remote agent receives, for `servers/list` and for a
 * granted `tools/list`.
 *
 * The fixture's command, arguments, working folder and env each hold a
 * distinctive string, and its env value is stored sealed, so a reply carrying
 * the stored server object would carry `kyb:v1:` text as well.
 */

const relay = await relayHarness();

beforeEach(() => relay.reset());

const FORBIDDEN = () => [
  "DISTINCT_ARG_706",
  "DISTINCT_CWD_706",
  "kyb706-fixture.mjs",
  "kyb706-started",
  "KYB706_SECRET",
  "DISTINCT_SECRET_706",
  "kyb:v1:",
  relay.dir,
  process.execPath,
];

function carriesNothingStored(body, what) {
  const wire = JSON.stringify(body);
  const found = FORBIDDEN().filter((s) => wire.includes(s));
  assert.deepEqual(found, [], `${what} carries ${found.join(", ")}: ${wire}`);
}

test("KYB-706 AC7: the relayed servers/list reply carries no command, argument, folder, env or sealed text", async () => {
  const pending = relay.request("local-mcp", { method: "servers/list" });
  const response = await pending.response;
  assert.ok(response.result?.servers?.some((s) => s.id === relay.SERVER_ID), `positive control: ${JSON.stringify(response)}`);
  carriesNothingStored(response, "servers/list");
});

test("KYB-706 AC7: the relayed reply to a granted tools/list carries no command, argument, folder, env or sealed text", async () => {
  writeFileSync(relay.permsPath, JSON.stringify({ [`mcp:${relay.SERVER_ID}`]: "always" }), "utf8");
  const pending = relay.request("local-mcp", { server: relay.SERVER_ID, method: "tools/list" });
  const first = await pending.first;
  assert.ok(first.response, "precondition: a granted tools/list raised a card");
  const response = first.response;
  assert.deepEqual(response.result?.tools?.map((t) => t.name), ["echo"], `positive control: ${JSON.stringify(response)}`);
  // The stored strings were real: the server was started with them, env opened.
  const started = relay.startedWith();
  assert.deepEqual(started.args, ["DISTINCT_ARG_706"]);
  assert.equal(started.cwd, relay.cwd);
  assert.equal(started.secret, "DISTINCT_SECRET_706");
  carriesNothingStored(response, "tools/list");
});
