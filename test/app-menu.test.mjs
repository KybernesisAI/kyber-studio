import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { withoutComments } from "../scripts/lib/preload-shape.mjs";

/**
 * Studio sets its own application menu, so Electron's default one, with
 * Reload, Force Reload and Toggle Developer Tools, never ships (KYB-585).
 *
 * Electron installs that default whenever an app does not set a menu, and
 * nothing fails when it does: the app simply grows those items and a working
 * Ctrl+Shift+I. Studio's menu is the default with them taken out, so the
 * guarantee is held here in three parts:
 *
 * - the template, per platform, from any host: File (the app menu on macOS)
 *   with Quit, Edit, a View with zoom and full screen only, Window, and no
 *   Help; and nowhere a Reload, Force Reload, DevTools or `viewMenu` role;
 * - `installAppMenu` builds that template and sets it;
 * - `src/main/index.ts` calls `installAppMenu()` before its first
 *   `createWindow()`. Deleting that call is the one quiet way to bring the
 *   default menu back.
 */

const calls = [];
const built = { built: true };

mock.module("electron", {
  exports: {
    Menu: {
      buildFromTemplate: (template) => {
        calls.push(["buildFromTemplate", template]);
        return built;
      },
      setApplicationMenu: (menu) => calls.push(["setApplicationMenu", menu]),
    },
  },
});

const { appMenuTemplate, installAppMenu } = await import("../src/main/appMenu.ts");

/** Every role in a template, at any depth, lower-cased as Electron matches them. */
function rolesIn(items) {
  const roles = [];
  for (const item of items ?? []) {
    if (item.role) roles.push(item.role.toLowerCase());
    if (Array.isArray(item.submenu)) roles.push(...rolesIn(item.submenu));
  }
  return roles;
}

// `viewmenu` expands to Reload, Force Reload and Toggle Developer Tools, so it
// is as forbidden as they are.
const FORBIDDEN = ["reload", "forcereload", "toggledevtools", "viewmenu"];
const PLATFORMS = ["linux", "win32", "darwin"];

/** The top-level menu whose role or label is `name`, case-insensitively. */
function menuNamed(template, name) {
  return template.find((item) => (item.role ?? item.label)?.toLowerCase() === name);
}

for (const platform of PLATFORMS) {
  test(`${platform}: the menu offers no Reload, Force Reload, DevTools or View role`, () => {
    const found = rolesIn(appMenuTemplate(platform)).filter((role) => FORBIDDEN.includes(role));
    assert.deepEqual(found, [], `forbidden roles in the ${platform} menu`);
  });

  test(`${platform}: the menus are ${platform === "darwin" ? "the app menu" : "File"}, Edit, View and Window, with no Help`, () => {
    const names = appMenuTemplate(platform).map((item) => (item.role ?? item.label).toLowerCase());
    assert.deepEqual(names, [platform === "darwin" ? "appmenu" : "filemenu", "editmenu", "view", "windowmenu"]);
  });

  test(`${platform}: Quit is in the ${platform === "darwin" ? "app" : "File"} menu`, () => {
    const first = appMenuTemplate(platform)[0];
    assert.ok(rolesIn(first.submenu).includes("quit"), `no quit role in the ${platform} ${first.role} menu`);
  });

  test(`${platform}: Edit keeps undo, redo, cut, copy, paste and select all`, () => {
    const edit = menuNamed(appMenuTemplate(platform), "editmenu");
    assert.ok(edit, `the ${platform} menu has no Edit menu`);
    const roles = rolesIn(edit.submenu);
    for (const role of ["undo", "redo", "cut", "copy", "paste", "selectall"]) {
      assert.ok(roles.includes(role), `the ${platform} Edit menu has no ${role}`);
    }
  });

  test(`${platform}: View has zoom and full screen, and nothing else`, () => {
    const view = menuNamed(appMenuTemplate(platform), "view");
    assert.ok(view, `the ${platform} menu has no View menu`);
    assert.deepEqual(rolesIn(view.submenu), ["resetzoom", "zoomin", "zoomout", "togglefullscreen"]);
  });

  test(`installAppMenu builds and sets the ${platform} template`, () => {
    calls.length = 0;
    installAppMenu(platform);
    assert.deepEqual(calls, [
      ["buildFromTemplate", appMenuTemplate(platform)],
      ["setApplicationMenu", built],
    ]);
  });
}

test("src/main/index.ts installs the menu before it opens the first window", () => {
  // Read as text with comments stripped, as test/renderer-sandbox.test.mjs
  // does for the same reason: a comment explaining the call must not count as
  // the call. Its limit is the same too: a string literal containing
  // `installAppMenu()` would pass. Nobody writes that by accident.
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const code = withoutComments(readFileSync(join(root, "src/main/index.ts"), "utf8"));

  assert.match(code, /import\s*\{[^}]*\binstallAppMenu\b[^}]*\}\s*from\s*"\.\/appMenu"/, "index.ts does not import installAppMenu");

  const ready = code.indexOf("app.whenReady()");
  assert.notEqual(ready, -1, "index.ts has no app.whenReady()");
  const install = code.indexOf("installAppMenu()", ready);
  const firstWindow = code.indexOf("createWindow()", ready);
  assert.notEqual(install, -1, "index.ts no longer calls installAppMenu() once the app is ready, so Electron's default menu ships");
  assert.notEqual(firstWindow, -1, "index.ts no longer calls createWindow() once the app is ready");
  assert.ok(install < firstWindow, "installAppMenu() must run before the first createWindow(), or that window opens with Electron's default menu");
});

// KYB-718: a developer build has one more menu, Developer, and nothing else
// changes. The build replaces `__KYBER_STUDIO_DEV_MENU__` with a literal; here
// it is a global set before a second, separate import of the same file (the
// query string makes it a new module instance), and removed straight after so
// nothing else in this file sees it.
async function importWithFlag(value, tag) {
  globalThis.__KYBER_STUDIO_DEV_MENU__ = value;
  try {
    return await import(`../src/main/appMenu.ts?${tag}`);
  } finally {
    delete globalThis.__KYBER_STUDIO_DEV_MENU__;
  }
}

const flagged = await importWithFlag(true, "dev-menu-on");
const flagFalse = await importWithFlag(false, "dev-menu-false");
const flagString = await importWithFlag("1", "dev-menu-string");

const DEVELOPER_ROLES = ["reload", "forcereload", "toggledevtools"];

for (const platform of PLATFORMS) {
  test(`KYB-718 AC2 (${platform}): a developer build adds Developer before Window, and nothing else changes`, () => {
    const off = appMenuTemplate(platform);
    const on = flagged.appMenuTemplate(platform);

    const at = on.findIndex((item) => item.label === "Developer");
    assert.equal(at, off.length - 1, "Developer is not the menu just before Window");
    assert.equal(on.at(-1).role, "windowMenu", "Window is no longer the last menu");
    assert.equal(on[at].role, undefined, "Developer must be a plain label, never a role that expands");
    assert.deepEqual(rolesIn(on[at].submenu), DEVELOPER_ROLES);

    const rest = on.filter((_, index) => index !== at);
    assert.deepEqual(rest, off, "a menu other than Developer differs from the release build");
    const elsewhere = rolesIn(rest).filter((role) => DEVELOPER_ROLES.includes(role) || role === "viewmenu");
    assert.deepEqual(elsewhere, [], "a developer role outside the Developer menu");
  });

  test(`KYB-718 AC1 (${platform}): only the boolean true turns the Developer menu on`, () => {
    assert.deepEqual(flagFalse.appMenuTemplate(platform), appMenuTemplate(platform));
    assert.deepEqual(flagString.appMenuTemplate(platform), appMenuTemplate(platform));
  });
}

test("KYB-718: installAppMenu sets the developer template in a developer build", () => {
  calls.length = 0;
  flagged.installAppMenu("linux");
  assert.deepEqual(calls, [
    ["buildFromTemplate", flagged.appMenuTemplate("linux")],
    ["setApplicationMenu", built],
  ]);
});

// KYB-718: in a developer build Ctrl+R and Ctrl+Shift+R must work, which the
// toolkit's handler prevents in a packaged build. installDeveloperShortcuts
// adds a listener that takes those keys and reloads; it exists only in a
// developer build. Driven here with a stand-in window that records what the
// listener does.
function standInWindow() {
  const listeners = [];
  const did = [];
  const window = {
    webContents: {
      on: (name, listener) => listeners.push([name, listener]),
      reload: () => did.push("reload"),
      reloadIgnoringCache: () => did.push("reloadIgnoringCache"),
    },
  };
  /** Send one input through every before-input-event listener; true when one cancelled it. */
  function press(input) {
    let cancelled = false;
    const event = { preventDefault: () => (cancelled = true) };
    const full = { type: "keyDown", code: "KeyR", key: "r", control: false, meta: false, shift: false, alt: false, isAutoRepeat: false, ...input };
    for (const [name, listener] of listeners) if (name === "before-input-event") listener(event, full);
    return cancelled;
  }
  return { window, listeners, did, press };
}

test("KYB-718 AC8: only a developer build has the reload-key listener", async () => {
  const unflagged = await import("../src/main/appMenu.ts");
  assert.equal(unflagged.installDeveloperShortcuts, null, "the listener exists with the constant undefined");
  assert.equal(flagFalse.installDeveloperShortcuts, null, "the listener exists with the flag false");
  assert.equal(flagString.installDeveloperShortcuts, null, 'the listener exists with the flag "1" rather than true');
  assert.equal(typeof flagged.installDeveloperShortcuts, "function");

  const w = standInWindow();
  flagged.installDeveloperShortcuts(w.window);
  assert.deepEqual(w.listeners.map(([name]) => name), ["before-input-event"]);
});

const RELOAD_KEYS = [
  ["Ctrl+R", { control: true }, "reload"],
  ["Cmd+R", { meta: true }, "reload"],
  ["Ctrl+Shift+R", { control: true, shift: true, key: "R" }, "reloadIgnoringCache"],
  ["Cmd+Shift+R", { meta: true, shift: true, key: "R" }, "reloadIgnoringCache"],
];

for (const [name, input, expected] of RELOAD_KEYS) {
  test(`KYB-718 AC8: in a developer build ${name} cancels the key and calls ${expected}() once`, () => {
    const w = standInWindow();
    flagged.installDeveloperShortcuts(w.window);
    assert.equal(w.press(input), true, `${name} was not cancelled, so the menu accelerator could reload a second time`);
    assert.deepEqual(w.did, [expected]);
  });
}

const NOT_RELOAD_KEYS = [
  ["the key-up of Ctrl+R", { type: "keyUp", control: true }],
  ["Ctrl+Alt+R", { control: true, alt: true }],
  ["plain R", {}],
  ["Shift+R", { shift: true, key: "R" }],
  ["Ctrl+T", { control: true, code: "KeyT", key: "t" }],
  ["Ctrl+Shift+I", { control: true, shift: true, code: "KeyI", key: "I" }],
  ["F5", { code: "F5", key: "F5" }],
];

// A held key: cancelled, so the menu's own Reload accelerator cannot fire on
// each repeat (from source the toolkit does not cancel it), but no reload.
for (const [name, input] of [
  ["an auto-repeat of Ctrl+R", { control: true, isAutoRepeat: true }],
  ["an auto-repeat of Ctrl+Shift+R", { control: true, shift: true, key: "R", isAutoRepeat: true }],
]) {
  test(`KYB-718 AC8: in a developer build ${name} is cancelled and does not reload`, () => {
    const w = standInWindow();
    flagged.installDeveloperShortcuts(w.window);
    assert.equal(w.press(input), true, `${name} was not cancelled, so the menu accelerator reloads on every repeat`);
    assert.deepEqual(w.did, [], `${name} reloaded`);
  });
}

for (const [name, input] of NOT_RELOAD_KEYS) {
  test(`KYB-718 AC8: in a developer build ${name} neither reloads nor is cancelled`, () => {
    const w = standInWindow();
    flagged.installDeveloperShortcuts(w.window);
    assert.equal(w.press(input), false, `${name} was cancelled`);
    assert.deepEqual(w.did, [], `${name} reloaded`);
  });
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

test("KYB-718 AC8: src/main/index.ts adds the reload-key listener to every window it creates", () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const code = withoutComments(readFileSync(join(root, "src/main/index.ts"), "utf8"));

  assert.match(code, /import\s*\{[^}]*\binstallDeveloperShortcuts\b[^}]*\}\s*from\s*"\.\/appMenu"/, "index.ts does not import installDeveloperShortcuts");
  const start = code.indexOf('app.on("browser-window-created"');
  assert.notEqual(start, -1, "index.ts no longer handles browser-window-created");
  const handler = arrowBodyFrom(code, start);
  assert.match(handler, /optimizer\.watchWindowShortcuts\(window[,)]/, "the toolkit handler is no longer installed on each window");
  assert.match(
    handler,
    /if\s*\(\s*installDeveloperShortcuts\s*\)\s*installDeveloperShortcuts\(window\)/,
    "browser-window-created does not add installDeveloperShortcuts to the window, so a developer build's Ctrl+R stays swallowed",
  );
});
