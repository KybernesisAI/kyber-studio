import { test } from "node:test";
import assert from "node:assert/strict";
import * as dom from "./helpers/mcp-form-dom.mjs";

/**
 * Two local MCP servers with one name (KYB-701), on the real Plugins panel
 * over a stub bridge.
 *
 *  - AC1: the add form refuses a name a stored server already has, compared
 *    trimmed and in any case: `github`, and GitHub with a space at each end.
 *  - AC2: the refusal is a note inside the Name field, after the input, there
 *    before Add is pressed, naming the stored server; Add sends nothing and
 *    the note stays; no modal banner.
 *  - AC3: the edit form refuses a rename onto another server's name the same
 *    way.
 *  - AC4: an unchanged name saves and says nothing, on each of two servers
 *    already stored with one name, so a legacy duplicate stays repairable.
 *  - AC5: names that differ are never refused, even when their ids collide.
 *  - A server is never a clash with itself: changing only the case of its own
 *    name saves, including after the list is saved again with the form open.
 *
 * The harness is `helpers/mcp-form-dom.mjs`. No jsdom node is ever the
 * `actual` of an assertion.
 */

const AVAILABLE = () => ({ available: true, description: "", remedy: "" });

const server = (id, name, over = {}) => ({
  id,
  name,
  command: "sh",
  args: ["-c", `echo ${id} >&2; exit 1`],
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

/**
 * The `index`th row showing `name`. `dom.row` returns the first, and AC4 needs
 * each of two rows with one name.
 */
function rowAt(host, name, index) {
  return [...host.querySelectorAll(".pl__row")].filter(
    (r) => (r.querySelector(".pl__name")?.textContent ?? "") === name,
  )[index];
}

/** ⋯ → Edit on the `index`th row showing `name`. */
async function editAt(host, name, index) {
  const r = rowAt(host, name, index);
  assert.ok(r, `no row ${index} named ${name}`);
  await dom.click([...r.querySelectorAll("button")].find((b) => b.getAttribute("title") === "More"));
  const entry = [...rowAt(host, name, index).querySelectorAll(".pl__menu button")].find(
    (b) => (b.textContent ?? "").trim() === "Edit",
  );
  assert.ok(entry, `row ${index} named ${name} has no Edit`);
  await dom.click(entry);
  assert.ok(dom.form(host), "the edit form did not open");
}

async function openAdd(host) {
  await dom.click(dom.buttonIn(host, "Add one on this computer"));
  assert.ok(dom.form(host), "the add form did not open");
}

/** Fill the add form, without pressing Add. */
async function fillAdd(host, name, command = "npx -y some-mcp") {
  await dom.type(dom.field(host, "Name"), name);
  await dom.type(dom.field(host, "Command"), command);
}

const nameNote = (host) => dom.form(host)?.querySelector("[data-name-note]") ?? null;
/** Asserted on instead of the node itself, which a failing assertion would try to print. */
const noteShown = (host) => nameNote(host) !== null;
const press = (host, wanted) => dom.click(dom.buttonIn(dom.form(host), wanted));

/** Whether the note sits in the Name input's own `.field`, after the input. */
function noteAfterNameInput(host) {
  const note = nameNote(host);
  const input = dom.field(host, "Name");
  if (!note || !input) return false;
  const sameField = note.closest(".field") !== null && note.closest(".field") === input.closest(".field");
  const after = (input.compareDocumentPosition(note) & input.DOCUMENT_POSITION_FOLLOWING) !== 0;
  return sameField && after;
}

const CLASH = "You already have a server called GitHub.";

// ---- AC1 ---------------------------------------------------------------------

test("AC1: with GitHub stored, adding github is refused", async () => {
  await withPanel([server("github", "GitHub")], async (host, b) => {
    await openAdd(host);
    await fillAdd(host, "github");
    await press(host, "Add");
    assert.equal(b.saves.length, 0, "the duplicate name was saved");
  });
});

test("AC1: with GitHub stored, adding GitHub with a space at each end is refused", async () => {
  await withPanel([server("github", "GitHub")], async (host, b) => {
    await openAdd(host);
    await fillAdd(host, " GitHub ");
    await press(host, "Add");
    assert.equal(b.saves.length, 0, "the duplicate name was saved");
  });
});

// ---- AC2 ---------------------------------------------------------------------

test("AC2: the note is under the Name input, in its field, before Add is pressed", async () => {
  await withPanel([server("github", "GitHub")], async (host, b) => {
    await openAdd(host);
    assert.equal(noteShown(host), false, "a note shows before anything is typed");
    await fillAdd(host, "github");
    assert.equal(noteShown(host), true, "no [data-name-note] before Add is pressed");
    assert.ok(noteAfterNameInput(host), "the note is not in the Name field after its input");
    assert.equal(b.saves.length, 0);
  });
});

test("AC2: the note names the stored server, as stored, before Add is pressed", async () => {
  await withPanel([server("github", "GitHub")], async (host) => {
    await openAdd(host);
    await fillAdd(host, "github");
    assert.equal(nameNote(host)?.textContent ?? "", CLASH);
  });
});

test("AC2: pressing Add sends nothing, and the note stays", async () => {
  await withPanel([server("github", "GitHub")], async (host, b) => {
    await openAdd(host);
    await fillAdd(host, "github");
    await press(host, "Add");
    assert.equal(b.saves.length, 0, "Add saved the duplicate");
    assert.ok(dom.form(host), "the form closed");
    assert.equal(nameNote(host)?.textContent ?? "", CLASH, "the note went on pressing Add");
    assert.ok(noteAfterNameInput(host), "the note moved out of the Name field");
  });
});

test("AC2: the refusal is the note, not a modal banner", async () => {
  await withPanel([server("github", "GitHub")], async (host) => {
    await openAdd(host);
    await fillAdd(host, "github");
    await press(host, "Add");
    assert.equal(noteShown(host), true, "no note after pressing Add");
    assert.equal(host.querySelectorAll(".modal__banner").length, 0, "a modal banner was shown");
  });
});

// ---- AC3 ---------------------------------------------------------------------

test("AC3: renaming Linear to github shows the note naming GitHub before Save is pressed", async () => {
  await withPanel([server("github", "GitHub"), server("linear", "Linear")], async (host, b) => {
    await editAt(host, "Linear", 0);
    assert.equal(noteShown(host), false, "a note shows on opening the form");
    await dom.type(dom.field(host, "Name"), "github");
    assert.ok(noteAfterNameInput(host), "no note in the Name field before Save is pressed");
    assert.equal(nameNote(host)?.textContent ?? "", CLASH);
    assert.equal(b.saves.length, 0);
  });
});

test("AC3: renaming Linear to github and pressing Save sends nothing", async () => {
  await withPanel([server("github", "GitHub"), server("linear", "Linear")], async (host, b) => {
    await editAt(host, "Linear", 0);
    await dom.type(dom.field(host, "Name"), "github");
    await press(host, "Save");
    assert.equal(b.saves.length, 0, "the rename onto GitHub was saved");
    assert.equal(nameNote(host)?.textContent ?? "", CLASH, "the note went on pressing Save");
  });
});

// ---- AC4 ---------------------------------------------------------------------

/** Two servers stored with one name, as KYB-692 reads a legacy pair. */
const legacyPair = () => [server("github", "GitHub"), server("github-2", "GitHub")];

for (const index of [0, 1]) {
  test(`AC4: on GitHub row ${index + 1} of 2, changing only the command saves with no note`, async () => {
    await withPanel(legacyPair(), async (host, b) => {
      await editAt(host, "GitHub", index);
      assert.equal(dom.field(host, "Name").value, "GitHub", "precondition: the form is not on a GitHub row");
      assert.equal(noteShown(host), false, "a note shows on opening the form");
      await dom.type(dom.field(host, "Command"), `sh -c changed-${index}`);
      assert.equal(noteShown(host), false, "a note shows after changing the command");
      await press(host, "Save");
      assert.equal(host.querySelectorAll("[data-name-note]").length, 0, "a note shows after Save");
      assert.equal(b.saves.length, 1, "the save was not sent");
      const expected = legacyPair().map((s) => [s.id, s.name, s.command, s.args]);
      expected[index] = [expected[index][0], "GitHub", "sh", ["-c", `changed-${index}`]];
      assert.deepEqual(
        b.lastSaved().map((s) => [s.id, s.name, s.command, s.args]),
        expected,
      );
    });
  });
}

test("AC4: opening Edit on each GitHub row in turn, with Cancel between, never shows a note", async () => {
  await withPanel(legacyPair(), async (host, b) => {
    for (const index of [0, 1]) {
      await editAt(host, "GitHub", index);
      assert.equal(noteShown(host), false, `a note shows on GitHub row ${index + 1}`);
      await press(host, "Cancel");
    }
    assert.equal(b.saves.length, 0);
  });
});

// ---- AC5 ---------------------------------------------------------------------

test("AC5: with Foo! stored, Foo? is added, and the ids are foo- and foo--2", async () => {
  await withPanel([server("foo-", "Foo!")], async (host, b) => {
    await openAdd(host);
    await fillAdd(host, "Foo?");
    assert.equal(noteShown(host), false, "Foo? is refused as a duplicate of Foo!");
    await press(host, "Add");
    assert.equal(b.saves.length, 1, "Foo? was not added");
    assert.deepEqual(
      b.lastSaved().map((s) => [s.id, s.name]),
      [
        ["foo-", "Foo!"],
        ["foo--2", "Foo?"],
      ],
    );
  });
});

// ---- A server is not a clash with itself ---------------------------------------

test("Self-rename: GitHub renamed github on itself saves with no note", async () => {
  await withPanel([server("github", "GitHub"), server("linear", "Linear")], async (host, b) => {
    await editAt(host, "GitHub", 0);
    await dom.type(dom.field(host, "Name"), "github");
    assert.equal(noteShown(host), false, "the server clashes with itself");
    await press(host, "Save");
    assert.equal(b.saves.length, 1, "the rename was not saved");
    assert.deepEqual(
      b.lastSaved().map((s) => [s.id, s.name]),
      [
        ["github", "github"],
        ["linear", "Linear"],
      ],
    );
  });
});

test("Self-rename: still no note after the list is saved again while the form is open", async () => {
  await withPanel([server("github", "GitHub"), server("linear", "Linear")], async (host, b) => {
    await editAt(host, "GitHub", 0);
    // Turn off on another row saves and reads the list back, so every entry
    // the panel holds is a new object while the form stays open.
    await dom.menu(host, "Linear", "Turn off");
    assert.equal(b.saves.length, 1, "precondition: Turn off did not save");
    assert.ok(dom.form(host), "precondition: the form closed");
    await dom.type(dom.field(host, "Name"), "github");
    assert.equal(noteShown(host), false, "the server clashes with itself after the list was read back");
    await press(host, "Save");
    assert.equal(b.saves.length, 2, "the rename was not saved");
    assert.deepEqual(
      b.lastSaved().map((s) => [s.id, s.name, s.enabled]),
      [
        ["github", "github", true],
        ["linear", "Linear", false],
      ],
    );
  });
});
