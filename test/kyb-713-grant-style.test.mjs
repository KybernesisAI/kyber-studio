import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { relayHarness } from "./helpers/relay-harness.mjs";
import { contextBridgeCopy } from "./helpers/context-bridge.mjs";

/**
 * KYB-713: the local MCP server's "Agent access" dropdown is drawn as Studio's
 * own input, as Settings' dropdowns are, at the size of the row it sits in.
 *
 * The real `Plugins` under jsdom joined to the real IPC handlers, as
 * test/kyb-711-forms.test.mjs joins them, with the app's real stylesheet in
 * the document so `getComputedStyle` gives what the window would apply. jsdom
 * cascades author rules but does no layout, so heights and the `…` menu's
 * position are measured in Chromium instead (see the ticket and the PR).
 *
 * The reference is a `select.input` made in the same document, as Settings'
 * dropdown is: the row's dropdown must compute the same corners and background
 * as it, whatever those values are. jsdom drops a `border` shorthand that holds
 * `var()` (both controls compute `0px none`), so the border and the focus
 * colour are measured in Chromium as well, not here.
 */

const relay = await relayHarness({ ipc: true });
const dom = await import("./helpers/mcp-form-dom.mjs");

const KEY = `mcp:${relay.SERVER_ID}`;
const NAME = "KYB 706 fixture";
const LABEL = "Agent access";

const sheet = document.createElement("style");
sheet.textContent = readFileSync(new URL("../src/renderer/src/styles.css", import.meta.url), "utf8");
document.head.appendChild(sheet);

beforeEach(() => relay.reset());

function joinedApi() {
  const across = (channel, ...args) => contextBridgeCopy(relay.rawInvoke(channel, ...args.map(contextBridgeCopy)));
  return {
    ...dom.bridge().api,
    credentialStoreAvailable: async () => across("studio:credentialStoreAvailable"),
    mcpServers: async () => across("studio:mcpServers"),
    saveMcpServers: async (servers, options) => across("studio:saveMcpServers", servers, options),
    revealMcpEnv: async (id, key) => across("studio:revealMcpEnv", id, key),
    mcpServerGrants: async () => across("studio:mcpServerGrants"),
    setMcpServerGrant: async (input) => across("studio:setMcpServerGrant", input),
    localPermissions: async () => across("studio:localPermissions"),
  };
}

const givenPerms = (perms) => writeFileSync(relay.permsPath, JSON.stringify(perms, null, 2), "utf8");

async function withPanel(fn) {
  const mounted = await dom.mount(joinedApi());
  try {
    return await fn(mounted.host);
  } finally {
    await mounted.unmount();
  }
}

const grantIn = (root) => root?.querySelector(`select[aria-label="${LABEL}"]`) ?? undefined;

/** The three places the dropdown is drawn, each opened and returned by `open(host)`. */
const PLACES = [
  {
    where: "a server's row",
    open: async (host) => grantIn(dom.row(host, NAME)),
  },
  {
    where: "the add form",
    open: async (host) => {
      await dom.click(dom.buttonIn(host, "Add one on this computer"));
      return grantIn(dom.form(host));
    },
  },
  {
    where: "the edit form",
    open: async (host) => {
      await dom.menu(host, NAME, "Edit");
      return grantIn(dom.form(host));
    },
  },
];

/**
 * What jsdom can tell of a control's look: its corners and background, read as
 * the shorthands `.input` sets, since jsdom does not expand `var()` into the
 * longhands.
 */
function look(element) {
  const s = window.getComputedStyle(element);
  return { borderRadius: s.borderRadius, background: s.background };
}

/** A `select.input` in the same document, as Settings draws its dropdowns (Panel.tsx). */
function settingsLike() {
  const reference = document.createElement("select");
  reference.className = "input";
  document.body.appendChild(reference);
  return reference;
}

for (const place of PLACES) {
  test(`KYB-713 AC1: in ${place.where}, the dropdown is drawn as Studio's input, with Settings' corners and background`, async () => {
    await withPanel(async (host) => {
      const select = await place.open(host);
      assert.ok(select, `${place.where} has no "${LABEL}" dropdown`);
      const reference = settingsLike();
      try {
        assert.ok(select.classList.contains("input"), `the dropdown's classes are "${select.className}"`);
        // Guards against a reference that computes nothing, which would make the
        // comparison below pass for a bare select.
        assert.deepEqual(
          look(reference),
          { borderRadius: "9px", background: "var(--surface-raised)" },
          "precondition: the Settings-like reference computes .input's corners and background",
        );
        assert.deepEqual(look(select), look(reference));
      } finally {
        reference.remove();
      }
    });
  });

  test(`KYB-713 AC2: in ${place.where}, the dropdown is the compact size, and does not stretch`, async () => {
    await withPanel(async (host) => {
      const select = await place.open(host);
      assert.ok(select, `${place.where} has no "${LABEL}" dropdown`);
      const s = window.getComputedStyle(select);
      assert.ok(select.classList.contains("input--compact"), `the dropdown's classes are "${select.className}"`);
      assert.deepEqual(
        { top: s.paddingTop, right: s.paddingRight, bottom: s.paddingBottom, left: s.paddingLeft },
        { top: "2px", right: "8px", bottom: "2px", left: "8px" },
      );
      assert.equal(s.width, "auto", "the dropdown takes the width .input gives, and would stretch to its container");
      assert.equal(s.fontSize, "var(--fs-xs)", "the dropdown's text is not the size of the label beside it");
    });
  });
}

test("KYB-713 AC3: with Settings' local services at Never, the row's and the edit form's dropdowns are disabled and greyed, as KYB-711 drew them", async () => {
  givenPerms({ "local-mcp": "never", [KEY]: "always" });
  await withPanel(async (host) => {
    for (const place of [PLACES[0], PLACES[2]]) {
      const select = await place.open(host);
      assert.ok(select, `${place.where} has no "${LABEL}" dropdown`);
      assert.equal(select.disabled, true, `${place.where}'s dropdown is not disabled`);
      const s = window.getComputedStyle(select);
      assert.equal(s.color, "var(--ink-tertiary)", `${place.where}'s disabled dropdown is not greyed`);
      assert.equal(s.cursor, "default", `${place.where}'s disabled dropdown does not show the default cursor`);
    }
  });
});
