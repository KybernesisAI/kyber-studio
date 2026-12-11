import { after, afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

/**
 * KYB-705: "Work on this computer" restarts the agent, and the switch says so.
 *
 * `LocalAccess` is MOUNTED in Settings with a stubbed `window.studio`, and its
 * switch PRESSED. `provisionLocal` and `agentHealth` are stubbed; the restart
 * watch runs on mocked `setTimeout`, so three minutes pass in a tick.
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

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Panel } = await import("../src/renderer/src/components/Panel.tsx");
const { useStore } = await import("@/lib/store");

after(() => dom.window.close());

// The pinned copy (KYB-705 body, "Pinned copy").
const OFF = "Let this agent read and change files here, and run commands. Turning this on restarts the agent, which takes a couple of minutes.";
const RESTARTING = "Allowed. The agent is restarting to pick this up, which takes a couple of minutes.";
const BACK = "Allowed on this computer. The agent has restarted and is answering again.";
const EXPIRED = "Allowed on this computer, but the agent has not answered since its restart. It may still be starting.";
const THREW = "Could not connect it to this computer.";
const ALLOWED = "Allowed on this computer. It stays allowed until you turn this off.";
const SETTING_UP = "Setting it up…";

const POLL_MS = 5_000;
const BOUND_MS = 3 * 60_000;

const A = { id: "agent-a", name: "a", registeredName: "a", url: "https://a.example", accent: "#000", status: "online" };
const B = { id: "agent-b", name: "b", registeredName: "b", url: "https://b.example", accent: "#000", status: "online" };

/** Unhandled rejections seen while a test runs (AC6). */
const unhandled = [];
process.on("unhandledRejection", (reason) => unhandled.push(reason));

let view = null;
afterEach(async () => {
  if (view) await view.unmount();
  view = null;
  mock.timers.reset();
  unhandled.length = 0;
});

/**
 * `provision` is what `provisionLocal` does when called; `health` is the
 * sequence `agentHealth` answers, its last value repeating.
 */
function installBridge({ provision, health = [true] }) {
  const calls = { provision: [], health: [], revoke: [] };
  window.studio = new Proxy(
    {
      localAccess: async () => false,
      provisionLocal: (input) => {
        calls.provision.push(input);
        return provision(input);
      },
      revokeLocal: async (agent) => {
        calls.revoke.push(agent);
        return true;
      },
      agentHealth: async (url) => {
        calls.health.push(url);
        return health[Math.min(calls.health.length - 1, health.length - 1)];
      },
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
    agents: [A, B],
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
  // Only `setTimeout`: React and the harness's own `sleep` keep the real one.
  mock.timers.enable({ apis: ["setTimeout"] });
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
}

/**
 * Let `ms` of mocked time pass, at most one poll interval at a time, letting
 * each check answer before the next step: a check schedules the next only once
 * `agentHealth` has answered, which one synchronous tick would never allow.
 */
async function advance(ms) {
  for (let left = ms; left > 0; left -= POLL_MS) {
    await act(async () => {
      mock.timers.tick(Math.min(POLL_MS, left));
    });
    await settle();
  }
}

const checked = (el) => el.getAttribute("aria-checked");

test("AC1: with the switch off, the row says turning it on restarts the agent", async () => {
  installBridge({ provision: async () => ({ ok: true }) });
  reset();
  view = await mount();
  assert.equal(view.row(), OFF);
  assert.equal(checked(view.toggle()), "false");
});

test("AC2: restarted: true shows the restarting text", async () => {
  installBridge({ provision: async () => ({ ok: true, restarted: true }) });
  reset();
  view = await mount();
  await click(view.toggle());
  assert.equal(view.row(), RESTARTING);
  assert.equal(checked(view.toggle()), "true");
});

for (const [label, answer] of [
  ["restarted: false", { ok: true, restarted: false }],
  ["no restarted", { ok: true }],
]) {
  test(`AC2: ${label} reads "Allowed" as today, and polls nothing`, async () => {
    const calls = installBridge({ provision: async () => answer });
    reset();
    view = await mount();
    await click(view.toggle());
    assert.equal(view.row(), ALLOWED);
    await advance(BOUND_MS + POLL_MS);
    assert.equal(view.row(), ALLOWED);
    assert.equal(calls.health.length, 0, `agentHealth was called ${calls.health.length} time(s)`);
  });
}

test("AC3: the restarting state ends only when the agent has been down and is back", async () => {
  const calls = installBridge({
    provision: async () => ({ ok: true, restarted: true }),
    health: [true, true, false, false, true],
  });
  reset();
  view = await mount();
  await click(view.toggle());
  assert.equal(view.row(), RESTARTING);
  for (let i = 1; i <= 4; i += 1) {
    await advance(POLL_MS);
    assert.equal(calls.health.length, i, `after ${i} poll interval(s)`);
    assert.equal(view.row(), RESTARTING, `after health answer ${i}`);
  }
  await advance(POLL_MS);
  assert.equal(calls.health.length, 5);
  assert.equal(view.row(), BACK);
  // Back is the end of it: no more checks.
  await advance(BOUND_MS);
  assert.equal(calls.health.length, 5, "agentHealth was called after the agent came back");
  assert.equal(view.row(), BACK);
});

test("AC4: an agent that never answers expires at three minutes, and polling stops", async () => {
  const calls = installBridge({ provision: async () => ({ ok: true, restarted: true }), health: [false] });
  reset();
  view = await mount();
  await click(view.toggle());
  await advance(BOUND_MS - POLL_MS);
  assert.equal(view.row(), RESTARTING, "the row expired before three minutes");
  await advance(POLL_MS);
  assert.equal(view.row(), EXPIRED);
  const seen = calls.health.length;
  // One check every five seconds until the bound: 35 by 175 s; the one due at
  // 180 s finds the watch already over.
  assert.equal(seen, BOUND_MS / POLL_MS - 1, `agentHealth was called ${seen} times`);
  await advance(BOUND_MS);
  assert.equal(calls.health.length, seen, "agentHealth was called after the bound");
  assert.equal(view.row(), EXPIRED);
  assert.equal(checked(view.toggle()), "true");
});

test("AC4: if the latest check passed when the bound is reached, the row reads Allowed", async () => {
  // Up throughout: never down, so never "back", and never "not answered".
  installBridge({ provision: async () => ({ ok: true, restarted: true }), health: [true] });
  reset();
  view = await mount();
  await click(view.toggle());
  await advance(BOUND_MS);
  assert.equal(view.row(), ALLOWED);
});

test("AC5: turning it off while restarting ends the state and the polling", async () => {
  const calls = installBridge({ provision: async () => ({ ok: true, restarted: true }), health: [false] });
  reset();
  view = await mount();
  await click(view.toggle());
  await advance(POLL_MS);
  assert.equal(view.row(), RESTARTING);
  const seen = calls.health.length;
  await click(view.toggle());
  assert.equal(view.row(), OFF);
  assert.equal(checked(view.toggle()), "false");
  assert.equal(calls.revoke.length, 1);
  await advance(BOUND_MS + POLL_MS);
  assert.equal(calls.health.length, seen, "agentHealth was called after the switch was turned off");
  assert.equal(view.row(), OFF);
});

test("AC6: a non-ok answer shows its error and leaves the switch off", async () => {
  installBridge({ provision: async () => ({ ok: false, error: "The agent refused the credential." }) });
  reset();
  view = await mount();
  await click(view.toggle());
  assert.equal(view.row(), "The agent refused the credential.");
  assert.equal(checked(view.toggle()), "false");
});

test("AC6: a call that rejects shows the fallback error, leaves the switch off, and is handled", async () => {
  installBridge({ provision: async () => Promise.reject(new Error("fetch failed")) });
  reset();
  view = await mount();
  await click(view.toggle());
  await settle();
  assert.equal(view.row(), THREW);
  assert.equal(checked(view.toggle()), "false");
  assert.deepEqual(unhandled.map(String), [], "the rejection went unhandled");
});

test("AC7: while setting up, the switch is disabled and a second click provisions nothing", async () => {
  let answer;
  const calls = installBridge({ provision: () => new Promise((resolve) => (answer = resolve)) });
  reset();
  view = await mount();
  await click(view.toggle());
  assert.equal(view.row(), SETTING_UP);
  assert.equal(view.toggle().disabled, true, "the switch is not disabled while setting up");
  await click(view.toggle());
  assert.equal(calls.provision.length, 1, `provisionLocal was called ${calls.provision.length} times`);
  await act(async () => answer({ ok: true }));
  await settle();
  assert.equal(view.toggle().disabled, false);
  assert.equal(view.row(), ALLOWED);
});

test("AC11: a setup answered after the panel closed starts no watch", async () => {
  let answer;
  const calls = installBridge({ provision: () => new Promise((resolve) => (answer = resolve)) });
  reset();
  view = await mount();
  await click(view.toggle());
  assert.equal(view.row(), SETTING_UP);
  await view.unmount();
  view = null;
  await act(async () => answer({ ok: true, restarted: true }));
  await settle();
  await advance(BOUND_MS + POLL_MS);
  assert.equal(calls.health.length, 0, `agentHealth was called ${calls.health.length} time(s) with the panel closed`);
  assert.deepEqual(unhandled.map(String), []);
});

test("AC11: a setup answered after switching agent leaves the other agent's row alone", async () => {
  let answer;
  const calls = installBridge({ provision: () => new Promise((resolve) => (answer = resolve)) });
  reset();
  view = await mount();
  await click(view.toggle());
  assert.equal(view.row(), SETTING_UP);
  assert.equal(calls.provision[0].agent, "a");
  await act(async () => useStore.setState({ activeAgentId: B.id }));
  await settle();
  // B's row is B's from the moment it shows: not A's setup.
  assert.equal(view.row(), OFF);
  assert.equal(view.toggle().disabled, false, "B's switch is disabled by A's setup");
  await act(async () => answer({ ok: true, restarted: true }));
  await settle();
  assert.equal(view.row(), OFF, "A's answer changed B's row");
  assert.equal(checked(view.toggle()), "false", "A's answer turned B's switch on");
  await advance(BOUND_MS + POLL_MS);
  assert.equal(calls.health.length, 0, `agentHealth was called ${calls.health.length} time(s) for a row no longer on screen`);
  assert.equal(view.row(), OFF);
});

test("AC11: a setup answered after switching agent does not end the other agent's own setup", async () => {
  const answers = [];
  const calls = installBridge({ provision: () => new Promise((resolve) => answers.push(resolve)) });
  reset();
  view = await mount();
  await click(view.toggle());
  await act(async () => useStore.setState({ activeAgentId: B.id }));
  await settle();
  await click(view.toggle());
  assert.equal(calls.provision.length, 2);
  assert.equal(calls.provision[1].agent, "b");
  assert.equal(view.row(), SETTING_UP);
  // A answers while B is still setting up: B's row and switch are B's own.
  await act(async () => answers[0]({ ok: true, restarted: true }));
  await settle();
  assert.equal(view.row(), SETTING_UP, "A's answer ended B's setup");
  assert.equal(view.toggle().disabled, true, "A's answer re-enabled B's switch mid-setup");
  await act(async () => answers[1]({ ok: true }));
  await settle();
  assert.equal(view.row(), ALLOWED);
  assert.equal(view.toggle().disabled, false);
});

test("AC11: an agent left mid-setup and returned to still shows its own setup, and its answer", async () => {
  let answer;
  const calls = installBridge({ provision: () => new Promise((resolve) => (answer = resolve)) });
  reset();
  view = await mount();
  await click(view.toggle());
  await act(async () => useStore.setState({ activeAgentId: B.id }));
  await settle();
  await act(async () => useStore.setState({ activeAgentId: A.id }));
  await settle();
  assert.equal(view.row(), SETTING_UP, "back on A, its setup is not shown");
  assert.equal(view.toggle().disabled, true, "back on A, its switch is enabled mid-setup");
  await click(view.toggle());
  assert.equal(calls.provision.length, 1, `provisionLocal was called ${calls.provision.length} times`);
  await act(async () => answer({ ok: true, restarted: true }));
  await settle();
  assert.equal(view.row(), RESTARTING, "A's own answer was dropped");
  assert.equal(checked(view.toggle()), "true");
  await advance(POLL_MS);
  assert.equal(calls.health.length, 1, "A's restart is not being watched");
});

test("AC11: renaming the agent mid-setup does not drop its answer", async () => {
  let answer;
  installBridge({ provision: () => new Promise((resolve) => (answer = resolve)) });
  reset();
  view = await mount();
  await click(view.toggle());
  // The name the row is given changes for the same agent: edited in this
  // panel, or the agent's own name arriving.
  await act(async () => useStore.setState({ agents: [{ ...A, name: "a renamed" }, B] }));
  await settle();
  assert.equal(view.row(), SETTING_UP);
  await act(async () => answer({ ok: true, restarted: true }));
  await settle();
  assert.equal(view.row(), RESTARTING, "the renamed agent's answer was dropped");
  assert.equal(checked(view.toggle()), "true");
});
