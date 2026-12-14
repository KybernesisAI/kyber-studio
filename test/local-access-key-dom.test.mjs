import { after, afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

/**
 * KYB-716: "Work on this computer" asks the control plane about the agent's
 * registered name, the one every other plane-facing call uses, not the
 * nickname (which is edited in the same panel) or the agent's own report of
 * its name (which arrives after the row has mounted).
 *
 * `LocalAccess` is MOUNTED in Settings with a stubbed `window.studio`, as
 * `local-access-failures-dom.test.mjs` does. Every string the row hands to
 * `localAccess`, `provisionLocal` and `revokeLocal` is recorded.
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

// The off and allowed text, pinned by KYB-705.
const OFF = "Let this agent read and change files here, and run commands. Turning this on restarts the agent, which takes a couple of minutes.";
const ALLOWED = "Allowed on this computer. It stays allowed until you turn this off.";

// Three different names: the control plane's, the user's nickname, and (in
// `details`) what the agent says about itself.
const REG = "reg";
const NICK = "nick";
const SELF = "self";
const A = { id: "agent-a", name: NICK, registeredName: REG, url: "https://a.example", accent: "#000", status: "online" };

let view = null;
afterEach(async () => {
  if (view) await view.unmount();
  view = null;
});

/**
 * A control plane that holds grants by name, as the real one matches them.
 * `granted` is the names it answers true for; a provision adds its name and a
 * revoke removes it.
 */
function installBridge(granted = new Set()) {
  const calls = { lookup: [], provision: [], revoke: [] };
  window.studio = new Proxy(
    {
      localAccess: async (agent) => {
        calls.lookup.push(agent);
        return granted.has(agent);
      },
      provisionLocal: async (input) => {
        calls.provision.push(input.agent);
        granted.add(input.agent);
        return { ok: true };
      },
      revokeLocal: async (agent) => {
        calls.revoke.push(agent);
        granted.delete(agent);
        return true;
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

function reset(agent = A, details = {}) {
  useStore.setState({
    agents: [agent],
    activeAgentId: agent.id,
    panel: "settings",
    prefs: {},
    agentSessions: {},
    routinesSessions: {},
    sessions: {},
    sessionChoice: {},
    conversations: {},
    inflight: {},
    details,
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
    nameField: () =>
      [...host.querySelectorAll(".field")].find((f) => f.querySelector(".field__label")?.textContent === "Display name")?.querySelector("input"),
    unmount: () => act(() => root.unmount()).then(() => host.remove()),
  };
}

async function click(el) {
  assert.ok(el, "the switch is not on screen");
  await act(async () => {
    el.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  await settle();
}

/** Types into the Display name field the way a person does. */
async function rename(view, name) {
  const input = view.nameField();
  assert.ok(input, "the Display name field is not on screen");
  const setValue = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value").set;
  await act(async () => {
    setValue.call(input, name);
    input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
  await settle();
  assert.equal(useStore.getState().agents[0].name, name, "the rename did not reach the store");
}

const checked = (el) => el.getAttribute("aria-checked");

test("AC1: the registered name is what is asked about, before the agent has answered", async () => {
  const calls = installBridge(new Set([REG]));
  reset();
  view = await mount();
  assert.deepEqual(calls.lookup, [REG]);
  assert.equal(checked(view.toggle()), "true");
});

test("AC1: the registered name is what is asked about, after the agent has answered", async () => {
  const calls = installBridge(new Set([REG]));
  reset(A, { [A.id]: { name: SELF } });
  view = await mount();
  assert.deepEqual(calls.lookup, [REG]);
  assert.equal(checked(view.toggle()), "true");
});

test("AC2: a rename does not move the switch", async () => {
  // Granted under the old key as well, so the switch starts on on the merge base too.
  const calls = installBridge(new Set([REG, NICK]));
  reset();
  view = await mount();
  assert.equal(checked(view.toggle()), "true");
  await rename(view, "nick2");
  assert.deepEqual(calls.lookup.filter((name) => name !== calls.lookup[0]), [], "a second lookup asked about another name");
  assert.equal(checked(view.toggle()), "true");
  assert.equal(view.row(), ALLOWED);
});

test("AC3: the agent's own name arriving late does not change the key", async () => {
  const calls = installBridge(new Set([REG, NICK]));
  reset();
  view = await mount();
  assert.equal(calls.lookup.length, 1);
  assert.equal(checked(view.toggle()), "true");
  await act(async () => {
    useStore.setState({ details: { [A.id]: { name: SELF } } });
  });
  await settle();
  assert.equal(calls.lookup.length, 1, `a second lookup was made: ${JSON.stringify(calls.lookup)}`);
  assert.equal(checked(view.toggle()), "true");
  assert.equal(view.row(), ALLOWED);
});

test("AC4: provision, lookup and revoke agree across a rename", async () => {
  const calls = installBridge();
  reset();
  view = await mount();
  assert.equal(checked(view.toggle()), "false");
  await click(view.toggle());
  assert.equal(checked(view.toggle()), "true");
  await rename(view, "nick2");
  await click(view.toggle());
  assert.deepEqual(
    { lookup: [...new Set(calls.lookup)], provision: calls.provision, revoke: calls.revoke },
    { lookup: [REG], provision: [REG], revoke: [REG] },
  );
  assert.equal(checked(view.toggle()), "false");
  assert.equal(view.row(), OFF);
});

test("AC5: unchanged when the three names agree", async () => {
  const same = { ...A, name: "same", registeredName: "same" };
  const calls = installBridge(new Set(["same"]));
  reset(same, { [same.id]: { name: "same" } });
  view = await mount();
  assert.deepEqual(calls.lookup, ["same"]);
  assert.equal(checked(view.toggle()), "true");
  assert.equal(view.row(), ALLOWED);
  await click(view.toggle());
  assert.deepEqual(calls.revoke, ["same"]);
  assert.equal(checked(view.toggle()), "false");
  assert.equal(view.row(), OFF);
  await click(view.toggle());
  assert.deepEqual(calls.provision, ["same"]);
  assert.equal(checked(view.toggle()), "true");
  assert.equal(view.row(), ALLOWED);
});
