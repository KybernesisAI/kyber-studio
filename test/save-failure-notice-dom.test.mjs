import { after, test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

/**
 * KYB-638: the save-failure notice, MOUNTED in the sidebar against the real
 * store, with a bridge whose `saveState` fails.
 *
 * - It appears when a file's save fails, naming the data (AC2).
 * - It goes when that file's next save succeeds, file by file (AC2).
 * - A save that REJECTS counts as failing, and is not an unhandled rejection.
 * - A save that keeps failing the same way does not change the store again,
 *   so a failing save on every keystroke does not re-render on every keystroke.
 */

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "http://localhost/",
  pretendToBeVisual: true,
});
globalThis.window = dom.window;
globalThis.document = dom.window.document;
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
for (const name of ["HTMLElement", "Element", "Node", "Event", "MouseEvent", "CustomEvent", "MutationObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"]) {
  globalThis[name] = dom.window[name];
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const realSetTimeout = globalThis.setTimeout;
const sleep = (ms) => new Promise((resolve) => realSetTimeout(resolve, ms));

/**
 * How the bridge's next saves go: "ok", "fail" (resolves saying so), "reject",
 * or "throw" (throws before returning a promise at all).
 */
let mode = "ok";
/** Every save as the bridge received it, in order. */
const received = [];
const EPERM = "EPERM: operation not permitted, rename 'conversations.json.tmp' -> 'conversations.json'";
window.studio = new Proxy(
  {
    saveState: ({ name }) => {
      received.push(name);
      if (mode === "throw") throw new Error(`the bridge threw (${name})`);
      if (mode === "reject") return Promise.reject(new Error(`the bridge is gone (${name})`));
      return Promise.resolve(mode === "fail" ? { ok: false, error: EPERM } : { ok: true });
    },
    loadState: async () => null,
    // What the sidebar's update row reads on mount: nothing to show.
    updaterState: async () => ({ status: "idle", version: null }),
    onUpdater: () => () => {},
  },
  { get: (target, key) => (key in target ? target[key] : async () => undefined) },
);

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Sidebar } = await import("../src/renderer/src/components/Sidebar.tsx");
const { useStore } = await import("@/lib/store");

after(() => dom.window.close());

const host = document.createElement("div");
document.body.appendChild(host);
const root = createRoot(host);
await act(async () => root.render(createElement(Sidebar)));

const notice = () => host.querySelector('[data-testid="save-failure"]');

/** Run some saves and let their results land. */
async function saves(fn) {
  await act(async () => {
    fn();
    await sleep(20);
  });
}

test("no notice while saves succeed", async () => {
  mode = "ok";
  await saves(() => useStore.getState().persist());
  assert.equal(notice(), null);
});

test("a failing conversations save shows the notice naming conversations, with the reason", async () => {
  mode = "fail";
  await saves(() => useStore.getState().persist());
  assert.ok(notice(), "no notice after a failed save");
  assert.equal(notice().textContent, "Conversations aren't being saved");
  assert.equal(notice().getAttribute("role"), "status");
  assert.ok(notice().title.includes(`conversations.json: ${EPERM}`), `the reason is not given: ${notice().title}`);
});

test("a failing workspaces save is named too", async () => {
  await saves(() => useStore.getState().setWorkspace("agent-a", "/home/p/project"));
  assert.equal(notice()?.textContent, "Conversations and workspaces aren't being saved");
});

test("a good save clears that file's part, and only that file's", async () => {
  mode = "ok";
  await saves(() => useStore.getState().persist());
  assert.equal(notice()?.textContent, "Workspaces aren't being saved");
  await saves(() => useStore.getState().setWorkspace("agent-a", "/home/p/project"));
  assert.equal(notice(), null, "the notice stayed after every file saved");
});

test("a rejected save counts as failing, and is not an unhandled rejection", async (t) => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));

  mode = "reject";
  await saves(() => useStore.getState().persist());
  assert.equal(notice()?.textContent, "Conversations aren't being saved");
  assert.ok(notice().title.includes("the bridge is gone"), notice().title);
  assert.deepEqual(unhandled, []);

  mode = "ok";
  await saves(() => useStore.getState().persist());
  assert.equal(notice(), null);
});

test("saves that keep failing the same way do not change the store again", async () => {
  mode = "fail";
  await saves(() => useStore.getState().persist());
  assert.ok(notice());
  let changes = 0;
  const stop = useStore.subscribe(() => changes++);
  try {
    await saves(() => {
      for (let i = 0; i < 20; i++) useStore.getState().persist();
    });
  } finally {
    stop();
  }
  assert.equal(changes, 0, `20 identical failures changed the store ${changes} times`);
  mode = "ok";
  await saves(() => useStore.getState().persist());
});

test("the save reaches the bridge before persist and setWorkspace return", () => {
  // `invoke` sends at once, so a save made now must be made now: deferred, it
  // would reach main behind a quit or a send made after it in the same tick.
  mode = "ok";
  received.length = 0;
  useStore.getState().persist();
  assert.deepEqual(received, ["conversations.json"], "persist returned before the save was made");
  useStore.getState().setWorkspace("agent-a", "/home/p/project");
  assert.deepEqual(received, ["conversations.json", "workspaces.json"], "setWorkspace returned before the save was made");
});

test("a bridge that throws synchronously counts as failing, and throws nothing into the caller", async (t) => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));

  mode = "throw";
  await saves(() => assert.doesNotThrow(() => useStore.getState().persist()));
  assert.equal(notice()?.textContent, "Conversations aren't being saved");
  assert.ok(notice().title.includes("the bridge threw"), notice().title);
  assert.deepEqual(unhandled, []);

  mode = "ok";
  await saves(() => useStore.getState().persist());
  assert.equal(notice(), null);
  assert.equal("conversations.json" in useStore.getState().saveFailures, false, "a cleared file is still a key");
});
