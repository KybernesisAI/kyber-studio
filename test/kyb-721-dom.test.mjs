import { after, test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { JSDOM } from "jsdom";
import { relayHarness } from "./helpers/relay-harness.mjs";
import { contextBridgeCopy } from "./helpers/context-bridge.mjs";

/**
 * KYB-721 G.6 to G.8, mounted: the consent card and Settings, as a person sees
 * them.
 *
 * The card is the real `LocalAskCard`, fed the very ask the relay sent to the
 * window (the harness records it), and answered through the real
 * `studio:localAnswer` path. Settings is the real `LocalPermissions`, joined
 * to the registered IPC handlers by `contextBridgeCopy`, over the harness's
 * userData folder, so a Revoke on screen is followed through to what the next
 * request gets.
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
const { LocalPermissions, GRANTS_READ_FAILED_MESSAGE, NEVER_OVERRIDES_GRANTS_TEXT } = await import("../src/renderer/src/components/Panel.tsx");
const { LocalAskCard } = await import("../src/renderer/src/components/LocalAsk.tsx");

after(() => dom.window.close());

const PATH_ROWS = { "read-file": "Read files", "write-file": "Write files", "list-directory": "List folders" };

beforeEach(() => relay.reset());

const givenPerms = (perms) => writeFileSync(relay.permsPath, JSON.stringify(perms, null, 2), "utf8");

async function settle() {
  await act(async () => {
    await new Promise((resolve) => dom.window.setTimeout(resolve, 0));
  });
  await new Promise((resolve) => setImmediate(resolve));
  await act(async () => {
    await new Promise((resolve) => dom.window.setTimeout(resolve, 0));
  });
}

/** The preload's calls, each through the registered handler and the bridge's copy. */
function joinedApi(extra = {}) {
  const across = async (channel, ...args) =>
    contextBridgeCopy(await relay.rawInvoke(channel, ...args.map(contextBridgeCopy)));
  return {
    localPermissions: () => across("studio:localPermissions"),
    setLocalPermission: (input) => across("studio:setLocalPermission", input),
    mcpServerGrants: () => across("studio:mcpServerGrants"),
    localGrants: () => across("studio:localGrants"),
    revokeLocalGrant: (input) => across("studio:revokeLocalGrant", input),
    localAnswer: (input) => across("studio:localAnswer", input),
    ...extra,
  };
}

async function mount(component, api) {
  dom.window.studio = api;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(component)));
  await settle();
  return {
    host,
    unmount: async () => {
      await act(() => root.unmount());
      host.remove();
    },
  };
}

/** The Settings row labelled `label`. */
function row(host, label) {
  const title = [...host.querySelectorAll("div")].find((d) => d.children.length === 0 && d.textContent === label);
  assert.ok(title, `no row labelled ${label}`);
  return title.closest(".stack-row");
}

/** Mount the card, deliver `ask` to it, and return the host. */
async function cardFor(ask, extra = {}) {
  let deliver = null;
  const mounted = await mount(
    LocalAskCard,
    joinedApi({
      onLocalAsk: (handler) => {
        deliver = handler;
        return () => {};
      },
      onLocalDone: () => () => {},
      ...extra,
    }),
  );
  assert.ok(deliver, "the card did not subscribe");
  await act(async () => deliver(ask));
  await settle();
  return mounted;
}

const text = (host) => host.textContent ?? "";

// ---- G.6: the card says what Always allow will cover ------------------------------

test("KYB-721 AC: the card states the coverage: a folder card names the resolved path and everything inside it except protected locations, and Never says it is effect-wide", async () => {
  const D = join(relay.dir, "kyb721-dom-card");
  mkdirSync(D, { recursive: true });
  const pending = relay.request("list-directory", { path: join(D, "..", "kyb721-dom-card") });
  const { card } = await pending.first;
  assert.ok(card, "no card was sent");
  const { host, unmount } = await cardFor(card);
  const shown = text(host);
  assert.ok(shown.includes(`Always allow covers ${D} and everything inside it, except protected locations.`), `folder coverage missing: ${shown}`);
  assert.ok(shown.includes("Never applies to every request to list folders on this computer"), `Never is not said to be effect-wide: ${shown}`);
  assert.ok(!/\bsafe\b/i.test(shown), "the card calls the grant safe");
  const allow = [...host.querySelectorAll("button")].find((b) => b.textContent === "Always allow");
  await act(async () => allow.click());
  const response = await pending.response;
  assert.ok(response.result, `not served: ${JSON.stringify(response)}`);
  assert.deepEqual(relay.grants().grants, [{ action: "list-directory", path: D, kind: "dir" }], "the click did not grant what the card named");
  await unmount();
});

test("KYB-721 AC: the card states the coverage: a file card names that file only", async () => {
  const F = join(relay.dir, "kyb721-dom-notes.txt");
  writeFileSync(F, "notes\n");
  const pending = relay.request("read-file", { path: F });
  const { card } = await pending.first;
  const { host, unmount } = await cardFor(card);
  const shown = text(host);
  assert.ok(shown.includes(`Always allow covers ${F} only.`), `file coverage missing: ${shown}`);
  assert.ok(shown.includes("Never applies to every request to read or search files on this computer"), shown);
  relay.localExec.answerAsk(card.id, false, false);
  await pending.response;
  await unmount();
});

test("KYB-721: a run-command card carries no coverage line, as before", async () => {
  const { host, unmount } = await cardFor({ id: "rc", agent: "a", action: "run-command", label: "Run a command", detail: "ls" });
  assert.ok(!text(host).includes("Always allow covers"), "a run-command card claims a location");
  await unmount();
});

// ---- G.7 and G.8: Settings ---------------------------------------------------------

test("KYB-721 AC: Settings no longer says \"working folder\" for the three path effects, and their select offers Ask and Never only", async () => {
  givenPerms({});
  const { host, unmount } = await mount(LocalPermissions, joinedApi());
  for (const label of Object.values(PATH_ROWS)) {
    const r = row(host, label);
    assert.ok(!/working folder/i.test(r.textContent ?? ""), `${label} still says working folder`);
    const options = [...r.querySelector("select").options].map((o) => o.value);
    assert.deepEqual(options, ["ask", "never"], `${label} offers ${options.join(", ")}`);
  }
  const commands = [...row(host, "Run commands").querySelector("select").options].map((o) => o.value);
  assert.deepEqual(commands, ["ask", "always", "never"], "run-command is out of scope and its row changed");
  await unmount();
});

test("KYB-721 AC: Settings lists each grant with its effect and path, marks a protected one, and Revoke makes the next request draw a card", async () => {
  const D = join(relay.dir, "kyb721-dom-grant");
  const SSH = join(relay.dir, ".ssh");
  mkdirSync(D, { recursive: true });
  mkdirSync(SSH, { recursive: true });
  givenPerms({
    grants: [
      { action: "read-file", path: D, kind: "dir" },
      { action: "list-directory", path: SSH, kind: "dir" },
    ],
  });
  const { host, unmount } = await mount(LocalPermissions, joinedApi());
  const entries = [...host.querySelectorAll(".local-grant")];
  assert.deepEqual(
    entries.map((e) => [e.getAttribute("data-grant-action"), e.querySelector(".local-grant__path")?.textContent]),
    [
      ["read-file", D],
      ["list-directory", SSH],
    ],
  );
  assert.ok(row(host, "Read files").parentElement.textContent.includes(D), "the read-file grant is not under its row");
  assert.ok((entries[1].textContent ?? "").includes("protected location, granted by name"), "the protected grant is not marked");
  assert.ok((entries[0].textContent ?? "").includes("everything inside it, except protected locations"));

  const before = relay.request("read-file", { path: D, op: "search", pattern: "x" });
  const servedFirst = await before.first;
  assert.ok(!servedFirst.card, "positive control: the grant did not serve");

  const revoke = [...entries[0].querySelectorAll("button")].find((b) => b.textContent === "Revoke");
  await act(async () => revoke.click());
  await settle();
  assert.deepEqual(
    [...host.querySelectorAll(".local-grant")].map((e) => e.getAttribute("data-grant-path")),
    [SSH],
    "the revoked grant is still listed",
  );
  const after = relay.request("read-file", { path: D, op: "search", pattern: "x" });
  const first = await after.first;
  assert.ok(first.card, "the request after Revoke was served with no card");
  relay.localExec.answerAsk(first.card.id, false, false);
  await after.response;
  await unmount();
});

test("KYB-721: when the approved locations cannot be read, Settings says so and does not claim that everything asks first, and a later save keeps the alert", async () => {
  givenPerms({});
  const errors = [];
  const realError = console.error;
  console.error = (...args) => errors.push(args.join(" "));
  try {
    const { host, unmount } = await mount(
      LocalPermissions,
      joinedApi({ localGrants: () => Promise.reject(new Error("EBUSY: the permissions file is locked")) }),
    );
    const alert = () => host.querySelector("[role=alert]")?.textContent ?? "";
    assert.equal(alert(), GRANTS_READ_FAILED_MESSAGE, "no alert for unread grants");
    assert.ok(!text(host).includes("Every one of these asks first"), "the header claims nothing is approved while grants may exist");
    assert.ok(errors.some((e) => e.includes("could not read grants")), "the error was not logged");

    const select = row(host, "Run commands").querySelector("select");
    await act(async () => {
      select.value = "never";
      select.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });
    await settle();
    assert.equal(row(host, "Run commands").querySelector("select").value, "never", "positive control: the save did not land");
    assert.equal(alert(), GRANTS_READ_FAILED_MESSAGE, "a successful save cleared the alert while the grants are still unread");
    await unmount();
  } finally {
    console.error = realError;
  }
});

test("KYB-721: a row set to Never says its listed locations are not used until it is set back to Ask", async () => {
  const D = join(relay.dir, "kyb721-dom-never");
  mkdirSync(D, { recursive: true });
  givenPerms({
    "read-file": "never",
    grants: [
      { action: "read-file", path: D, kind: "dir" },
      { action: "list-directory", path: D, kind: "dir" },
    ],
  });
  const { host, unmount } = await mount(LocalPermissions, joinedApi());
  const notes = [...host.querySelectorAll(".local-grant__never")];
  assert.deepEqual(notes.map((n) => n.getAttribute("data-grant-action")), ["read-file"], "the note is not under the Never row alone");
  assert.equal(notes[0].textContent, NEVER_OVERRIDES_GRANTS_TEXT);
  assert.ok(row(host, "Read files").parentElement.contains(notes[0]), "the note is not under Read files");

  const select = row(host, "Read files").querySelector("select");
  await act(async () => {
    select.value = "ask";
    select.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  });
  await settle();
  assert.equal(host.querySelectorAll(".local-grant__never").length, 0, "the note stayed after the row was set back to Ask");
  await unmount();
});
