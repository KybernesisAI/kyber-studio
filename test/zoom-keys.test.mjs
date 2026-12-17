import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { withoutComments } from "../scripts/lib/preload-shape.mjs";

/**
 * KYB-719: the View menu's Zoom Out (Ctrl+-) and Zoom In (Ctrl+Shift+=) keys
 * only work if `@electron-toolkit/utils`' `watchWindowShortcuts` is told not
 * to cancel them. By default it calls `preventDefault()` on both, in every
 * build, and a cancelled key never reaches the menu's accelerator.
 *
 * These tests read the options `src/main/index.ts` actually passes and run the
 * toolkit's own handler, from `node_modules`, with them. The toolkit is
 * CommonJS and requires `electron` when it loads, so it is evaluated here with
 * a stand-in `electron` whose only field is `app.isPackaged`.
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const requireHere = createRequire(import.meta.url);

/** The toolkit's `optimizer`, loaded as if `app.isPackaged` were `packaged`. */
function toolkitOptimizer(packaged) {
  const file = requireHere.resolve("@electron-toolkit/utils");
  const source = readFileSync(file, "utf8");
  const module = { exports: {} };
  const electron = { app: { isPackaged: packaged } };
  const fakeRequire = (name) => {
    if (name === "electron") return electron;
    return createRequire(file)(name);
  };
  new Function("require", "module", "exports", source)(fakeRequire, module, module.exports);
  return module.exports.optimizer;
}

/**
 * From `start`, the text up to the end of the first arrow function's body:
 * braces counted, so a `});` inside the body does not end it early.
 */
function arrowBodyFrom(code, start) {
  const open = code.indexOf("{", code.indexOf("=>", start));
  assert.notEqual(open, -1, "no arrow function body after browser-window-created");
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === "{") depth++;
    else if (code[i] === "}" && --depth === 0) return code.slice(start, i + 1);
  }
  assert.fail("the browser-window-created handler never closes");
}

/** The `browser-window-created` handler in `src/main/index.ts`, comments removed. */
function windowCreatedHandler() {
  const code = withoutComments(readFileSync(join(root, "src/main/index.ts"), "utf8"));
  const start = code.indexOf('app.on("browser-window-created"');
  assert.notEqual(start, -1, "index.ts no longer handles browser-window-created");
  return arrowBodyFrom(code, start);
}

/**
 * The arguments after `window` in the handler's `optimizer.watchWindowShortcuts`
 * call, evaluated: `[]` for no options, `[{ zoom: true }]` for the fix.
 */
function shortcutArgumentsInIndex() {
  const handler = windowCreatedHandler();
  const call = handler.match(/optimizer\.watchWindowShortcuts\(\s*window\s*(?:,\s*(\{[^}]*\})\s*)?\)/);
  assert.ok(call, "browser-window-created no longer calls optimizer.watchWindowShortcuts(window, ...)");
  return call[1] === undefined ? [] : [new Function(`return (${call[1]});`)()];
}

/** A window whose webContents records before-input-event listeners. */
function standInWindow() {
  const listeners = [];
  const closed = [];
  const window = {
    webContents: {
      on: (name, listener) => listeners.push([name, listener]),
      isDevToolsOpened: () => false,
      openDevTools: () => {},
      closeDevTools: () => {},
    },
    close: () => closed.push("close"),
  };
  /** Send one key-down through every listener; true when one cancelled it. */
  function press(input) {
    let cancelled = false;
    const event = { preventDefault: () => (cancelled = true) };
    const full = { type: "keyDown", key: "", control: false, meta: false, shift: false, alt: false, isAutoRepeat: false, ...input };
    for (const [name, listener] of listeners) if (name === "before-input-event") listener(event, full);
    return cancelled;
  }
  return { window, press, closed };
}

const ZOOM_KEYS = [
  ["Ctrl+- (Zoom Out)", { code: "Minus", key: "-", control: true }],
  ["Ctrl+Shift+= (Zoom In)", { code: "Equal", key: "+", control: true, shift: true }],
  ["Cmd+- (Zoom Out, macOS)", { code: "Minus", key: "-", meta: true }],
  ["Cmd+Shift+= (Zoom In, macOS)", { code: "Equal", key: "+", meta: true, shift: true }],
];

for (const packaged of [true, false]) {
  const build = packaged ? "a packaged app" : "an app run from source";

  for (const [name, input] of ZOOM_KEYS) {
    test(`KYB-719 AC1: with the options index.ts passes, the toolkit lets ${name} through in ${build}`, () => {
      const args = shortcutArgumentsInIndex();
      const w = standInWindow();
      toolkitOptimizer(packaged).watchWindowShortcuts(w.window, ...args);
      assert.equal(
        w.press(input),
        false,
        `${name} is cancelled before the View menu's accelerator sees it, so the key does nothing (options passed: ${JSON.stringify(args)})`,
      );
    });

    test(`KYB-719 AC1 control: with no options, the toolkit cancels ${name} in ${build}`, () => {
      const w = standInWindow();
      toolkitOptimizer(packaged).watchWindowShortcuts(w.window);
      assert.equal(w.press(input), true, `${name} got through with no options, so the test above cannot tell the fix from its absence`);
    });
  }
}

test("KYB-719 AC1: the toolkit still swallows Ctrl+R in a packaged app with the options index.ts passes", () => {
  // `zoom` must not change the rest of the handler: KYB-718's developer-build
  // listener exists because the toolkit cancels Ctrl+R once packaged.
  const w = standInWindow();
  toolkitOptimizer(true).watchWindowShortcuts(w.window, ...shortcutArgumentsInIndex());
  assert.equal(w.press({ code: "KeyR", key: "r", control: true }), true, "Ctrl+R is no longer cancelled in a packaged app");
});

test("KYB-719: Escape still does not close the window with the options index.ts passes", () => {
  for (const packaged of [true, false]) {
    const w = standInWindow();
    toolkitOptimizer(packaged).watchWindowShortcuts(w.window, ...shortcutArgumentsInIndex());
    assert.equal(w.press({ code: "Escape", key: "Escape" }), false, "Escape is cancelled");
    assert.deepEqual(w.closed, [], "Escape closes the window");
  }
});

test("KYB-719 AC1: the developer-build reload listener is still installed after the toolkit call", () => {
  const handler = windowCreatedHandler();
  const toolkit = handler.search(/optimizer\.watchWindowShortcuts\(/);
  const developer = handler.search(/if\s*\(\s*installDeveloperShortcuts\s*\)\s*installDeveloperShortcuts\(window\)/);
  assert.notEqual(toolkit, -1, "the toolkit handler is no longer installed on each window");
  assert.notEqual(developer, -1, "the developer-build reload listener is no longer installed on each window");
  assert.ok(toolkit < developer, "the developer-build reload listener now comes before the toolkit call");
});
