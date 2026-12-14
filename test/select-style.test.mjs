import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";

/**
 * KYB-714: Studio's dropdowns are drawn in the page's text colour and font,
 * not the browser's.
 *
 * A `select.input` with no colour or font of its own keeps the browser's
 * default control colour, which is black because the stylesheet declares no
 * `color-scheme`: 1.39:1 on `.input`'s dark box. It also keeps the browser's
 * control font rather than Inter. `styles.css` resets `input` and `textarea`
 * to the page's colour and font, and `select` belongs in that reset.
 *
 * jsdom has no browser stylesheet for `select`, so its computed colour
 * inherits the page's whether the reset covers `select` or not, and cannot
 * show this. These tests therefore read the cascade's inputs instead: among
 * the real stylesheet's rules that match each dropdown, one must set `color`
 * and one must set the font family. The colours actually drawn, the face and
 * the heights are measured in Chromium (see the ticket).
 *
 * "Agent access" is deliberately not one of the dropdowns checked here:
 * `.pl__grant select` already gives it a colour and font, so it would pass
 * without the reset. It and the room's dropdown, which set their own colour,
 * are checked separately: the reset must not change what they compute.
 */

const CSS = readFileSync(new URL("../src/renderer/src/styles.css", import.meta.url), "utf8");

// Each dropdown the reset is for, in the container the renderer puts it in
// (Panel.tsx), with the Display name text field as a control that the reset
// already covers.
const AFFECTED = [
  { id: "perm", name: "Settings, what agents may do", html: `<div class="stack-row"><div>Use local services</div><select id="perm" class="input"></select></div>` },
  { id: "voice", name: "Settings, Voice", html: `<div class="card stack-row"><div>Voice</div><select id="voice" class="input"></select></div>` },
  { id: "freq", name: "New routine, frequency", html: `<div class="sched"><select id="freq" class="input sched__freq"></select></div>` },
  { id: "when", name: "New routine, minute / time / day", html: `<div class="sched"><select class="input sched__freq"></select><select id="when" class="input"></select></div>` },
];
const CONTROL = { id: "display", name: "Settings, Display name (text field)", html: `<div class="field"><input id="display" class="input"></div>` };

// The two dropdowns that set their own colour, with what they compute on the
// merge base. jsdom does not resolve `var()`, so values are token names.
const OWN = [
  {
    id: "grant",
    name: "Agent access",
    html: `<label class="pl__grant"><span>Agent access</span><select id="grant" class="input input--compact"></select></label>`,
    expect: { color: "var(--ink)", fontFamily: "var(--font)", fontSize: "var(--fs-xs)" },
  },
  {
    id: "policy",
    name: "room's who answers",
    html: `<select id="policy" class="policy"></select>`,
    expect: { color: "var(--ink-secondary)", fontFamily: "var(--font)", fontSize: "var(--fs-sm)" },
  },
];

const window = new JSDOM(
  `<!doctype html><html><head><style>${CSS}</style></head><body>` +
    [...AFFECTED, CONTROL, ...OWN].map((c) => c.html).join("") +
    `</body></html>`,
).window;

/** Every style rule in the sheet, including those inside `@media`. */
function styleRules() {
  const out = [];
  const walk = (rules) => {
    for (const r of rules) {
      if (r.selectorText !== undefined) out.push(r);
      else if (r.cssRules) walk(r.cssRules);
    }
  };
  walk(window.document.styleSheets[0].cssRules);
  return out;
}

/** The selectors of the rules matching element `id` that set `property`. */
function setting(id, property) {
  const el = window.document.getElementById(id);
  return styleRules()
    .filter((r) => el.matches(r.selectorText) && r.style.getPropertyValue(property) !== "")
    .map((r) => r.selectorText);
}

test("the rule matcher sees the text field's colour and font (control)", () => {
  // If this failed, the matcher could not find a rule even where one exists,
  // and the tests below would prove nothing.
  assert.notDeepEqual(setting(CONTROL.id, "color"), [], `${CONTROL.name}: no rule sets its colour`);
  assert.notDeepEqual(setting(CONTROL.id, "font-family"), [], `${CONTROL.name}: no rule sets its font`);
});

test("AC1: a rule gives every affected dropdown the page's text colour", () => {
  for (const { id, name } of AFFECTED) {
    assert.notDeepEqual(setting(id, "color"), [], `${name}: no rule sets its colour, so the browser's black is drawn`);
  }
});

test("AC2: a rule gives every affected dropdown the page's font", () => {
  for (const { id, name } of AFFECTED) {
    assert.notDeepEqual(setting(id, "font-family"), [], `${name}: no rule sets its font, so the browser's control font is drawn`);
  }
});

test("AC2: the affected dropdowns keep .input's font size", () => {
  for (const { id, name } of AFFECTED) {
    assert.equal(window.getComputedStyle(window.document.getElementById(id)).fontSize, "var(--fs-base)", name);
  }
});

test("AC3: Agent access and the room's dropdown compute what they did", () => {
  for (const { id, name, expect } of OWN) {
    const cs = window.getComputedStyle(window.document.getElementById(id));
    assert.deepEqual(
      { color: cs.color, fontFamily: cs.fontFamily, fontSize: cs.fontSize },
      expect,
      `${name} changed`,
    );
  }
});
