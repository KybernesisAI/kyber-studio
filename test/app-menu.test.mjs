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
 * nothing fails when it does: the app simply grows a View menu and a working
 * Ctrl+Shift+I. So the guarantee is held here in three parts:
 *
 * - the template, per platform, from any host: no Reload, Force Reload,
 *   DevTools or View menu anywhere; no menu at all on Linux and Windows; and
 *   on macOS an Edit menu, because text editing is menu-driven there;
 * - `installAppMenu` hands Electron exactly that, `null` included;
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

for (const platform of ["linux", "win32", "darwin"]) {
  test(`${platform}: the menu offers no Reload, Force Reload, DevTools or View menu`, () => {
    const found = rolesIn(appMenuTemplate(platform)).filter((role) => FORBIDDEN.includes(role));
    assert.deepEqual(found, [], `forbidden roles in the ${platform} menu`);
  });
}

for (const platform of ["linux", "win32"]) {
  test(`${platform}: there is no menu, so no menu bar in the window`, () => {
    assert.equal(appMenuTemplate(platform), null);
  });
}

test("darwin: an Edit menu keeps undo, redo, cut, copy, paste and select all", () => {
  const template = appMenuTemplate("darwin");
  assert.ok(Array.isArray(template), "darwin must get a menu: with none, Copy and Paste stop working there");
  const edit = template.find((item) => item.role?.toLowerCase() === "editmenu");
  assert.ok(edit, "darwin's menu has no Edit menu");
  const roles = rolesIn(edit.submenu);
  for (const role of ["undo", "redo", "cut", "copy", "paste", "selectall"]) {
    assert.ok(roles.includes(role), `the Edit menu has no ${role}`);
  }
});

test("installAppMenu sets no menu on Linux and Windows", () => {
  for (const platform of ["linux", "win32"]) {
    calls.length = 0;
    installAppMenu(platform);
    assert.deepEqual(calls, [["setApplicationMenu", null]], platform);
  }
});

test("installAppMenu sets the darwin template on macOS", () => {
  calls.length = 0;
  installAppMenu("darwin");
  assert.deepEqual(calls, [
    ["buildFromTemplate", appMenuTemplate("darwin")],
    ["setApplicationMenu", built],
  ]);
});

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
