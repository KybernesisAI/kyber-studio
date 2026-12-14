import { after, afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

/**
 * KYB-715: "Work on this computer" does not show "not allowed" when Studio
 * could not withdraw the permission, could not check it, or is still checking.
 *
 * `LocalAccess` is MOUNTED in Settings with a stubbed `window.studio`, and its
 * switch PRESSED, as `local-access-restart-dom.test.mjs` does.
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Panel } = await import("../src/renderer/src/components/Panel.tsx");
const { useStore } = await import("@/lib/store");

after(() => dom.window.close());

// The pinned copy (KYB-715 body, "Pinned copy"; the off and allowed text from KYB-705).
const OFF = "Let this agent read and change files here, and run commands. Turning this on restarts the agent, which takes a couple of minutes.";
const ALLOWED = "Allowed on this computer. It stays allowed until you turn this off.";
const REVOKE_FAILED = "Could not turn this off. The agent may still be allowed on this computer.";
const CHECKING = "Checking whether this agent is allowed on this computer…";
const CHECK_FAILED = "Could not check whether this agent is allowed on this computer. Close and reopen Settings to try again.";

const A = { id: "agent-a", name: "a", registeredName: "a", url: "https://a.example", accent: "#000", status: "online" };

// AC2's "no unhandled rejection" is enforced by node:test itself, which fails
// the running test on any unhandled rejection. An assertion in the test body
// could not do it: the runner ends the test before the body reaches it.

let view = null;
afterEach(async () => {
  if (view) await view.unmount();
  view = null;
});

/** `lookup` is what `localAccess` does; `revoke` is what `revokeLocal` does. */
function installBridge({ lookup, revoke = async () => true }) {
  const calls = { lookup: [], provision: [], revoke: [] };
  window.studio = new Proxy(
    {
      localAccess: (agent) => {
        calls.lookup.push(agent);
        return lookup(agent);
      },
      provisionLocal: async (input) => {
        calls.provision.push(input);
        return { ok: true };
      },
      revokeLocal: (agent) => {
        calls.revoke.push(agent);
        return revoke(agent);
      },
      agentHealth: async () => true,
      manage: async () => ({ ok: false, status: 404 }),
      saveState: async () => true,
      loadState: async () => null,
    },
    { get: (target, key) => (key in target ? target[key] : async () => undefined) },
  );
  return calls;
}

function reset() {
  useStore.setState({
    agents: [A],
    activeAgentId: A.id,
    panel: "settings",
    prefs: {},
    agentSessions: {},
    routinesSessions: {},
    sessions: {},
    sessionChoice: {},
    conversations: {},
    inflight: {},
    details: {},
    threads: {},
    threadCopy: {},
    keepsThread: {},
  });
}

async function settle() {
  await act(async () => {
    await sleep(0);
  });
}

async function mount() {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(createElement(Panel));
  });
  await settle();
  const card = () =>
    [...host.querySelectorAll(".card")].find((c) => c.firstElementChild?.firstElementChild?.textContent === "Work on this computer");
  return {
    row: () => card()?.querySelector(".muted")?.textContent ?? "",
    toggle: () => card()?.querySelector('button[role="switch"]'),
    unmount: () => act(() => root.unmount()).then(() => host.remove()),
  };
}

async function click(el) {
  assert.ok(el, "the switch is not on screen");
  await act(async () => {
    el.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  await settle();
  // An unhandled rejection is reported after the microtask queue drains.
  await sleep(5);
}

const checked = (el) => el.getAttribute("aria-checked");

// Turning it off. `localAccess` answers true, so the switch starts on.

test("AC1: a refused revoke leaves the switch on and says so", async () => {
  const calls = installBridge({ lookup: async () => true, revoke: async () => false });
  reset();
  view = await mount();
  assert.equal(checked(view.toggle()), "true");
  await click(view.toggle());
  assert.equal(calls.revoke.length, 1);
  assert.equal(checked(view.toggle()), "true");
  assert.equal(view.row(), REVOKE_FAILED);
});

test("AC2: a revoke that rejects says so, and is handled", async () => {
  const calls = installBridge({
    lookup: async () => true,
    revoke: async () => {
      throw new Error("fetch failed");
    },
  });
  reset();
  view = await mount();
  await click(view.toggle());
  assert.equal(calls.revoke.length, 1);
  assert.equal(checked(view.toggle()), "true");
  assert.equal(view.row(), REVOKE_FAILED);
});

test("AC3: a successful revoke is unchanged", async () => {
  const calls = installBridge({ lookup: async () => true, revoke: async () => true });
  reset();
  view = await mount();
  await click(view.toggle());
  assert.equal(calls.revoke.length, 1);
  assert.equal(checked(view.toggle()), "false");
  assert.equal(view.row(), OFF);
});

// Checking it.

test("AC6: a check that could not answer is not shown as not allowed", async () => {
  const calls = installBridge({ lookup: async () => null });
  reset();
  view = await mount();
  assert.equal(view.row(), CHECK_FAILED);
  assert.notEqual(view.row(), OFF);
  assert.equal(view.toggle().disabled, true);
  await click(view.toggle());
  assert.equal(calls.provision.length + calls.revoke.length, 0, "a press on an unknown switch started a call");
  assert.equal(view.row(), CHECK_FAILED);
});

test("AC6: a check that rejects is shown the same as one that could not answer", async () => {
  const calls = installBridge({
    lookup: async () => {
      throw new Error("ipc failed");
    },
  });
  reset();
  view = await mount();
  assert.equal(calls.lookup.length, 1);
  assert.equal(view.row(), CHECK_FAILED);
  assert.equal(view.toggle().disabled, true);
});

test("AC7: a check still running is not shown as not allowed", async () => {
  let answer;
  installBridge({ lookup: () => new Promise((resolve) => (answer = resolve)) });
  reset();
  view = await mount();
  assert.equal(view.row(), CHECKING);
  assert.equal(view.toggle().disabled, true);
  await act(async () => {
    answer(true);
  });
  await settle();
  assert.equal(view.row(), ALLOWED);
  assert.equal(checked(view.toggle()), "true");
  assert.equal(view.toggle().disabled, false);
});
