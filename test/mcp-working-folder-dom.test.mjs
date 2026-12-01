import { test } from "node:test";
import assert from "node:assert/strict";
import * as dom from "./helpers/mcp-form-dom.mjs";

/**
 * The working folder on the local MCP add and edit forms (KYB-690), on the
 * real Plugins panel over a stub bridge.
 *
 *  - AC1: the add and edit forms have a Working folder field. What is saved as
 *    `cwd` is the field with surrounding spaces removed; Edit opens with the
 *    stored `cwd` in it; a change on Edit replaces the stored one.
 *  - AC2: an empty field, or one of only spaces, saves no `cwd` key at all,
 *    on Add and on Edit, so the server starts in the home folder.
 *  - AC7: a stored `cwd` that is not text (a hand-edit: only `id` is checked
 *    when the file is read) opens Edit with the field empty, and an untouched
 *    Save saves the server with no `cwd` key rather than throwing.
 *
 * AC3 (a changed folder takes effect on the next start) is the main process's,
 * and is pinned in `local-mcp-edit.test.mjs`.
 *
 * The harness is `helpers/mcp-form-dom.mjs`. No jsdom node is ever the
 * `actual` of an assertion.
 */

const AVAILABLE = () => ({ available: true, description: "", remedy: "" });

const stored = (over = {}) => ({
  id: "plaud",
  name: "Plaud",
  command: "npx",
  args: ["-y", "@plaud-ai/mcp@latest"],
  enabled: true,
  ...over,
});

/** Mount the panel over `servers`, run `fn`, and unmount whatever happens. */
async function withPanel(servers, fn) {
  const b = dom.bridge({ answer: AVAILABLE, servers });
  const panel = await dom.mount(b.api);
  try {
    await fn(panel.host, b);
  } finally {
    await panel.unmount();
  }
}

/** The text of the hint under the field labelled `labelText`, or "" if there is none. */
function hintUnder(host, labelText) {
  const f = [...dom.form(host).querySelectorAll(".field")].find(
    (x) => x.querySelector(".field__label")?.textContent === labelText,
  );
  return f?.querySelector(".muted")?.textContent ?? "";
}

/**
 * Open the add form, fill it in with `folder` as the working folder, and press
 * Add. Returns the hint the form showed under the field.
 */
async function add(host, folder) {
  await dom.click(dom.buttonIn(host, "Add one on this computer"));
  assert.ok(dom.form(host), "the add form did not open");
  assert.ok(dom.field(host, "Working folder"), "the add form has no Working folder field");
  const hint = hintUnder(host, "Working folder");
  await dom.type(dom.field(host, "Name"), "Plaud");
  await dom.type(dom.field(host, "Command"), "npx -y @plaud-ai/mcp@latest");
  if (folder !== undefined) await dom.type(dom.field(host, "Working folder"), folder);
  await dom.click(dom.buttonIn(dom.form(host), "Add"));
  return hint;
}

/** ⋯ → Edit on Plaud, set the working folder to `folder`, and press Save. */
async function edit(host, folder) {
  await dom.menu(host, "Plaud", "Edit");
  assert.ok(dom.field(host, "Working folder"), "the edit form has no Working folder field");
  await dom.type(dom.field(host, "Working folder"), folder);
  await dom.click(dom.buttonIn(dom.form(host), "Save"));
}

/** The one entry the one save sent. */
function savedEntry(b) {
  assert.equal(b.saves.length, 1, `expected one save, got ${b.saves.length}`);
  const list = b.lastSaved();
  assert.equal(list.length, 1, `expected one server in the save, got ${list.length}`);
  return list[0];
}

// ---- AC1 ---------------------------------------------------------------------

test("AC1: adding a server with a working folder saves it as cwd, surrounding spaces removed", async () => {
  await withPanel([], async (host, b) => {
    const hint = await add(host, "  /srv/my project  ");
    assert.equal(hint, "A full path. Leave empty to start in your home folder.");
    const saved = savedEntry(b);
    assert.equal(saved.cwd, "/srv/my project");
  });
});

test("AC1: Edit opens with the stored working folder in the field", async () => {
  await withPanel([stored({ cwd: "/srv/project" })], async (host) => {
    await dom.menu(host, "Plaud", "Edit");
    const input = dom.field(host, "Working folder");
    assert.ok(input, "the edit form has no Working folder field");
    assert.equal(input.value, "/srv/project");
  });
});

test("AC1: changing the working folder on Edit saves the new one, and keeps what the form does not show", async () => {
  await withPanel([stored({ cwd: "/srv/old", enabled: false })], async (host, b) => {
    await edit(host, " /srv/new ");
    const saved = savedEntry(b);
    assert.equal(saved.cwd, "/srv/new");
    assert.equal(saved.enabled, false, "the edit turned the server back on");
  });
});

test("AC1: setting a working folder on Edit of a server stored without one saves it", async () => {
  await withPanel([stored()], async (host, b) => {
    await edit(host, "/srv/new");
    assert.equal(savedEntry(b).cwd, "/srv/new");
  });
});

// ---- AC2 ---------------------------------------------------------------------

test("AC2: adding a server with the working folder left blank saves no cwd key", async () => {
  await withPanel([], async (host, b) => {
    await add(host, undefined);
    const saved = savedEntry(b);
    assert.equal("cwd" in saved, false, `a cwd was saved: ${JSON.stringify(saved.cwd)}`);
  });
});

test("AC2: adding a server with only spaces as the working folder saves no cwd key", async () => {
  await withPanel([], async (host, b) => {
    await add(host, "   ");
    const saved = savedEntry(b);
    assert.equal("cwd" in saved, false, `a cwd was saved: ${JSON.stringify(saved.cwd)}`);
  });
});

test("AC2: clearing the working folder on Edit saves no cwd key", async () => {
  await withPanel([stored({ cwd: "/srv/project" })], async (host, b) => {
    await edit(host, "");
    const saved = savedEntry(b);
    assert.equal("cwd" in saved, false, `a cwd was saved: ${JSON.stringify(saved.cwd)}`);
  });
});

test("AC2: a working folder of only spaces on Edit saves no cwd key", async () => {
  await withPanel([stored({ cwd: "/srv/project" })], async (host, b) => {
    await edit(host, "  ");
    const saved = savedEntry(b);
    assert.equal("cwd" in saved, false, `a cwd was saved: ${JSON.stringify(saved.cwd)}`);
  });
});

// ---- AC7 ---------------------------------------------------------------------

test("AC7: Edit on a server stored with a cwd that is not text opens with the field empty, and an untouched Save saves it with no cwd key", async () => {
  for (const cwd of [42, {}, null]) {
    const what = `stored cwd ${JSON.stringify(cwd)}`;
    await withPanel([stored({ cwd })], async (host, b) => {
      await dom.menu(host, "Plaud", "Edit");
      const input = dom.field(host, "Working folder");
      assert.ok(input, `${what}: the edit form has no Working folder field`);
      assert.equal(input.value, "", `${what}: the field was not empty`);
      await dom.click(dom.buttonIn(dom.form(host), "Save"));
      assert.equal(b.saves.length, 1, `${what}: expected one save, got ${b.saves.length}`);
      const saved = savedEntry(b);
      assert.equal("cwd" in saved, false, `${what}: a cwd was saved: ${JSON.stringify(saved.cwd)}`);
      assert.equal(saved.name, "Plaud", `${what}: the name changed`);
      assert.equal(saved.command, "npx", `${what}: the command changed`);
      assert.equal(
        JSON.stringify(saved.args),
        JSON.stringify(["-y", "@plaud-ai/mcp@latest"]),
        `${what}: the args changed`,
      );
    });
  }
});
