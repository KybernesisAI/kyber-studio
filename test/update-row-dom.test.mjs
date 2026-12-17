import { after, test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

/**
 * KYB-606: what `UpdateRow` draws for each failure, rendered in jsdom.
 *
 * `test/update-check-failures.test.mjs` shows which state main sends for each
 * failure; this shows what the person then sees. Together they cover the path
 * from an updater `error` to the words in the sidebar. Not covered: CSS, and
 * the real IPC between main and renderer.
 */

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "http://localhost/",
  pretendToBeVisual: true,
});
globalThis.window = dom.window;
globalThis.document = dom.window.document;
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
for (const name of ["HTMLElement", "Element", "Node", "Event", "MouseEvent"]) {
  globalThis[name] = dom.window[name];
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { UpdateRow, CHECK_FAILING_LABEL, CHECK_FAILING_DETAIL } = await import(
  "../src/renderer/src/components/UpdateRow.tsx"
);

after(() => dom.window.close());

/** Render the row with main reporting `state`. Returns the container and the calls made back to main. */
async function render(state) {
  const calls = [];
  dom.window.studio = {
    updaterState: async () => state,
    onUpdater: () => () => {},
    updaterCheck: async () => {
      calls.push("check");
      return { ok: true };
    },
    updaterDownload: async () => {
      calls.push("download");
      return { ok: true };
    },
    updaterInstall: async () => {
      calls.push("install");
    },
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement(UpdateRow));
    await new Promise((resolve) => dom.window.setTimeout(resolve, 0));
  });
  return { container, calls, unmount: () => act(() => root.unmount()) };
}

const RAW = "Error: net::ERR_NAME_NOT_RESOLVED";

test("a failing check says it cannot check, not that an update failed, and never shows the raw error", async () => {
  const { container, calls, unmount } = await render({
    status: "error",
    version: null,
    failure: "check",
    error: RAW,
  });
  const button = container.querySelector("button");
  assert.ok(button, "no row was drawn");
  assert.equal(container.querySelector(".foot-row__label").textContent, "Can't check for updates");
  assert.equal(CHECK_FAILING_LABEL, "Can't check for updates");
  assert.equal(button.title, CHECK_FAILING_DETAIL);
  assert.ok(!container.textContent.includes("Update failed"));
  assert.ok(!container.textContent.includes("ERR_"), "the row shows the raw error");
  assert.ok(!button.title.includes("ERR_"), "the tooltip shows the raw error");
  assert.match(container.textContent, /Retry/);
  await act(async () => button.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })));
  assert.deepEqual(calls, ["check"]);
  await unmount();
});

test("a failed download reads differently from a failing check", async () => {
  const { container, unmount } = await render({
    status: "error",
    version: "0.9.0",
    failure: "download",
    error: "Error: Cannot download: 404",
  });
  assert.equal(container.querySelector(".foot-row__label").textContent, "Update failed");
  assert.ok(!container.textContent.includes(CHECK_FAILING_LABEL));
  await unmount();
});

test("KYB-670's not-installed message (no failure field) still reads as a failed update, with its reason as the tooltip", async () => {
  const message = "The update to v0.9.0 was not installed: the password prompt was cancelled.";
  const { container, unmount } = await render({ status: "error", version: "0.9.0", error: message });
  assert.equal(container.querySelector(".foot-row__label").textContent, "Update failed");
  assert.equal(container.querySelector("button").title, message);
  await unmount();
});

test("idle, with an error attached (a quiet scheduled failure), draws nothing", async () => {
  const { container, unmount } = await render({ status: "idle", version: null, error: RAW });
  assert.equal(container.innerHTML, "");
  await unmount();
});
