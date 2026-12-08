import { after, test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { JSDOM } from "jsdom";
import { relayHarness } from "./helpers/relay-harness.mjs";
import { contextBridgeCopy } from "./helpers/context-bridge.mjs";

/**
 * KYB-710 AC6 and AC10: "What agents may do on this computer", mounted.
 *
 * The real `LocalPermissions` under jsdom, joined to the real registered IPC
 * handlers by `contextBridgeCopy` (as test/kyb-706-panel-grant.test.mjs joins
 * Plugins), over the relay harness's userData folder. So a choice on screen is
 * followed through `local-permissions.json`, and on to what an agent's request
 * then gets.
 *
 * No jsdom node is ever the `actual` of an assertion: a failing one tries to
 * print it, and runs out of heap.
 */

const relay = await relayHarness({ ipc: true });

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "http://localhost/",
  pretendToBeVisual: true,
});
globalThis.window = dom.window;
globalThis.document = dom.window.document;
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
for (const name of ["HTMLElement", "HTMLInputElement", "HTMLSelectElement", "Element", "Node", "Event",
  "MouseEvent", "KeyboardEvent", "CustomEvent", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "MutationObserver"]) {
  globalThis[name] = dom.window[name];
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { LocalPermissions, PERMISSION_SAVE_FAILED_MESSAGE } = await import("../src/renderer/src/components/Panel.tsx");

after(() => dom.window.close());

const A = relay.SERVER_ID;
const B = "kyb710b";
const markerB = join(relay.dir, "kyb710b-started.json");
const serverB = () =>
  relay.storedServer({ id: B, name: "KYB 710 second fixture", args: [relay.fixture, markerB, "B"], env: {} });

const ONE = "1 server is set to Never. Choosing Always will set it to Always too.";
const TWO = "2 servers are set to Never. Choosing Always will set them to Always too.";

beforeEach(() => {
  relay.reset();
  rmSync(markerB, { force: true });
  relay.givenStored([relay.storedServer(), serverB()]);
});

const givenPerms = (perms) => writeFileSync(relay.permsPath, JSON.stringify(perms, null, 2), "utf8");
const bytes = () => (existsSync(relay.permsPath) ? readFileSync(relay.permsPath) : null);

/** The preload's three calls, each through the registered handler and the bridge's copy. */
function joinedApi() {
  const across = async (channel, ...args) =>
    contextBridgeCopy(await relay.rawInvoke(channel, ...args.map(contextBridgeCopy)));
  return {
    localPermissions: () => across("studio:localPermissions"),
    setLocalPermission: (input) => across("studio:setLocalPermission", input),
    mcpServerGrants: () => across("studio:mcpServerGrants"),
  };
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => dom.window.setTimeout(resolve, 0));
  });
  await new Promise((resolve) => setImmediate(resolve));
  await act(async () => {
    await new Promise((resolve) => dom.window.setTimeout(resolve, 0));
  });
}

async function withPanel(fn) {
  dom.window.studio = joinedApi();
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(LocalPermissions)));
  await settle();
  try {
    return await fn(host);
  } finally {
    await act(() => root.unmount());
    host.remove();
  }
}

/** The select on the row whose label is exactly `label`. */
function selectFor(host, label = "Use local services") {
  const title = [...host.querySelectorAll("div")].find((d) => d.children.length === 0 && d.textContent === label);
  assert.ok(title, `no row labelled ${label}`);
  const select = title.closest(".stack-row")?.querySelector("select");
  assert.ok(select, `the ${label} row has no select`);
  return select;
}

async function choose(select, value) {
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  });
  await settle();
}

const button = (host, label) => [...host.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === label);

async function click(element) {
  assert.ok(element, "nothing to click");
  await act(async () => {
    element.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  await settle();
}

const shows = (host, text) => (host.textContent ?? "").includes(text);
const alertText = (host) => host.querySelector('[role="alert"]')?.textContent ?? null;

// ---- AC6: Always over a Never asks first ----------------------------------------------

test("KYB-710 AC6: with one server at never, choosing Always shows the confirmation, and Cancel leaves the file byte-for-byte unchanged and the row as it was", async () => {
  givenPerms({ "local-mcp": "ask", [`mcp:${A}`]: "never" });
  const before = bytes();
  await withPanel(async (host) => {
    await choose(selectFor(host), "always");
    assert.ok(shows(host, ONE), `no confirmation saying 1 server is set to Never: ${host.textContent}`);
    assert.ok(button(host, "Cancel"), "the confirmation has no Cancel");
    assert.ok(button(host, "Set to Always"), "the confirmation has no Set to Always");
    assert.deepEqual(bytes(), before, "Always was saved before it was confirmed");

    await click(button(host, "Cancel"));
    assert.ok(!shows(host, ONE), "the confirmation stayed after Cancel");
    assert.equal(selectFor(host).value, "ask", "after Cancel the select does not show the row as it was");
  });
  assert.deepEqual(bytes(), before, "Cancel changed local-permissions.json");
  assert.equal(relay.localExec.readPermissions()["local-mcp"], "ask");
});

test("KYB-710 AC6: with one server at never, confirming sets that server and the others to always, and the row to always", async () => {
  givenPerms({ "local-mcp": "ask", [`mcp:${A}`]: "never" });
  await withPanel(async (host) => {
    await choose(selectFor(host), "always");
    assert.ok(shows(host, ONE), "precondition: no confirmation");
    await click(button(host, "Set to Always"));
    assert.ok(!shows(host, ONE), "the confirmation stayed after confirming");
    assert.equal(selectFor(host).value, "always");
    assert.equal(alertText(host), null, `a save error is showing: ${alertText(host)}`);
  });
  const stored = relay.grants();
  assert.equal(stored["local-mcp"], "always");
  assert.equal(stored[`mcp:${A}`], "always", "the server at never was not set to always");
  assert.equal(stored[`mcp:${B}`], "always");

  // And it is honoured: tools/list on the server that was at never is served.
  relay.useWindow("none");
  const pending = relay.request("local-mcp", { server: A, method: "tools/list" });
  const first = await pending.first;
  assert.deepEqual(first.response?.result?.tools?.map((t) => t.name), ["echo"], `not served: ${JSON.stringify(first)}`);
});

test("KYB-710 AC6: with two servers at never, the confirmation says 2 servers and them", async () => {
  givenPerms({ "local-mcp": "ask", [`mcp:${A}`]: "never", [`mcp:${B}`]: "never" });
  const before = bytes();
  await withPanel(async (host) => {
    await choose(selectFor(host), "always");
    assert.ok(shows(host, TWO), `no plural confirmation: ${host.textContent}`);
    await click(button(host, "Cancel"));
  });
  assert.deepEqual(bytes(), before);
});

test("KYB-710 AC6: with no server at never, Always applies at once with no confirmation", async () => {
  givenPerms({ "local-mcp": "ask", [`mcp:${B}`]: "ask" });
  await withPanel(async (host) => {
    await choose(selectFor(host), "always");
    assert.equal(button(host, "Set to Always"), undefined, "a confirmation was shown with no server at never");
    assert.equal(selectFor(host).value, "always");
  });
  const stored = relay.grants();
  assert.equal(stored["local-mcp"], "always");
  assert.equal(stored[`mcp:${A}`], "always");
  assert.equal(stored[`mcp:${B}`], "always");
});

for (const value of ["never", "ask"]) {
  test(`KYB-710 AC6: choosing ${value === "ask" ? "Ask" : "Never"} with a server at never shows no confirmation`, async () => {
    givenPerms({ "local-mcp": value === "ask" ? "always" : "ask", [`mcp:${A}`]: "never" });
    await withPanel(async (host) => {
      await choose(selectFor(host), value);
      assert.equal(button(host, "Set to Always"), undefined, `${value} asked for confirmation`);
      assert.equal(selectFor(host).value, value);
    });
    assert.equal(relay.grants()["local-mcp"], value);
  });
}

test("KYB-710: when the server grants cannot be read, Always changes nothing and the save-failed message shows", async (t) => {
  t.mock.method(console, "error", () => {});
  givenPerms({ "local-mcp": "ask", [`mcp:${A}`]: "never" });
  const before = bytes();
  await withPanel(async (host) => {
    writeFileSync(relay.configPath, "{ this is not json", "utf8");
    await choose(selectFor(host), "always");
    assert.equal(alertText(host), PERMISSION_SAVE_FAILED_MESSAGE);
    assert.equal(button(host, "Set to Always"), undefined, "a confirmation was shown over grants it could not read");
    assert.equal(selectFor(host).value, "ask");
  });
  assert.deepEqual(bytes(), before);
});

// ---- AC10: the sentence is true ----------------------------------------------------------

test("KYB-710 AC10: with every row at Ask, Settings no longer says MCP card answers are remembered in this list", async () => {
  rmSync(relay.permsPath, { force: true });
  await withPanel(async (host) => {
    const sentence = [...host.querySelectorAll(".muted")]
      .map((d) => d.textContent ?? "")
      .find((text) => text.startsWith("Every one of these asks first."));
    assert.ok(sentence, "the every-row-asks sentence is not shown");
    assert.ok(
      !/remembered here\.\s*$/.test(sentence),
      `the sentence still says every card answer is remembered here: ${sentence}`,
    );
    assert.ok(
      sentence.includes("except for local services, where each server keeps its own answer"),
      `the sentence does not say local services keep their answer per server: ${sentence}`,
    );
  });
});
