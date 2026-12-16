import { Menu } from "electron";
import type { MenuItemConstructorOptions } from "electron";

/**
 * The application menu Studio sets, so that Electron's default one never ships
 * (KYB-585).
 *
 * @remarks
 * When an app never calls `Menu.setApplicationMenu`, Electron installs its own
 * default menu (Electron 34.5.8, `lib/browser/init.ts:196`). Its View menu
 * offers Reload, Force Reload and Toggle Developer Tools on every platform,
 * and Ctrl+Shift+I (Alt+Cmd+I on macOS) opens DevTools in a packaged build.
 * Studio is not meant to offer any of those to the people using it.
 *
 * So Studio keeps a menu on every platform, built from Electron's default and
 * trimmed to the items below. Beyond the three above, that also drops Edit's
 * Delete and Window's Zoom everywhere, and on macOS Paste and Match Style,
 * Substitutions, Speech, Services, Bring All to Front and the File menu:
 *
 * - **File** (Linux and Windows): Quit. On Linux the role carries Ctrl+Q; on
 *   Windows it is Exit with no shortcut, as in Electron's own default.
 *   On macOS the app menu takes File's place: About, Hide, Hide Others,
 *   Show All, Quit.
 * - **Edit:** Undo, Redo, Cut, Copy, Paste, Select All. On macOS these are
 *   menu-driven, so without them text editing stops working in the composer.
 * - **View:** Actual Size, Zoom In, Zoom Out and Toggle Full Screen only.
 *   Keyboard zoom is still governed by the toolkit handler described below,
 *   exactly as before this menu existed.
 * - **Window:** Minimize, Close.
 * - **No Help menu.** Electron's is empty in a packaged build.
 *
 * On Linux and Windows the menu bar stays visible in the window, as it was.
 *
 * **DevTools.** The menu is the same whether or not the app is packaged, and it
 * never offers DevTools, so nothing binds Ctrl+Shift+I. When Studio runs from
 * source (`!app.isPackaged`), F12 still toggles DevTools: that comes from
 * `@electron-toolkit/utils`' `optimizer.watchWindowShortcuts`, installed on
 * every window in `index.ts`, which does this only in unpackaged builds. A
 * packaged build has no menu item or shortcut that opens DevTools, unless it
 * was built with the flag below. (Whether Electron's own
 * `--remote-debugging-port` switch still works in a packaged build has not
 * been measured; this file neither adds nor removes it.)
 *
 * **Developer builds (KYB-718).** Build with the flag set, for example
 *
 *     KYBER_STUDIO_DEV_MENU=1 npm run package:linux
 *
 * and the build has one more top-level menu, **Developer**, between View and
 * Window: Reload, Force Reload and Toggle Developer Tools. Every other menu is
 * exactly as above. The flag is read when the app is BUILT, through the
 * `define` in `electron.vite.config.ts`, and only the value `1` turns it on.
 * Nothing on a user's machine can switch a release into a developer build,
 * and an unflagged build does not contain the Developer menu at all: the
 * bundler drops it, because it is guarded by the constant itself. No release
 * or preview workflow sets the flag, and a test fails if one does.
 *
 * One limit: in a flagged PACKAGED build, Developer → Reload works from the
 * menu but Ctrl+R and Ctrl+Shift+R do not, because the toolkit handler
 * swallows them in every packaged build. The toolkit does not handle
 * Ctrl+Shift+I, so that shortcut is left to the Toggle Developer Tools item.
 */

/**
 * Replaced by `true` or `false` at build time (`electron.vite.config.ts`).
 * Anywhere it is not replaced, such as a test importing this file directly,
 * it does not exist, and the `typeof` below reads that as off.
 */
declare const __KYBER_STUDIO_DEV_MENU__: boolean | undefined;

/** Edit, the same on every platform. */
const EDIT_MENU: MenuItemConstructorOptions = {
  role: "editMenu",
  submenu: [
    { role: "undo" },
    { role: "redo" },
    { type: "separator" },
    { role: "cut" },
    { role: "copy" },
    { role: "paste" },
    { role: "selectAll" },
  ],
};

/** View without Reload, Force Reload or Toggle Developer Tools. */
const VIEW_MENU: MenuItemConstructorOptions = {
  label: "View",
  submenu: [
    { role: "resetZoom" },
    { role: "zoomIn" },
    { role: "zoomOut" },
    { type: "separator" },
    { role: "togglefullscreen" },
  ],
};

/**
 * Reload, Force Reload and Toggle Developer Tools, in a developer build only.
 *
 * Guarded by the build-time constant itself, not by an argument, so that an
 * unflagged build does not contain these roles at all. A plain label, as View
 * is, never a role.
 */
const DEVELOPER_MENU: MenuItemConstructorOptions | null =
  typeof __KYBER_STUDIO_DEV_MENU__ === "boolean" && __KYBER_STUDIO_DEV_MENU__
    ? {
        label: "Developer",
        submenu: [{ role: "reload" }, { role: "forceReload" }, { type: "separator" }, { role: "toggleDevTools" }],
      }
    : null;

const WINDOW_MENU: MenuItemConstructorOptions = {
  role: "windowMenu",
  submenu: [{ role: "minimize" }, { role: "close" }],
};

/**
 * The menu template for a platform.
 *
 * Pure, so a test can check every platform from any host. It spells out each
 * submenu rather than relying on `editMenu`, `appMenu` or `windowMenu` alone,
 * so what ships is what is written here, not what a future Electron expands
 * those roles to. View is a plain label, never the `viewMenu` role, because
 * that role expands to Reload and Toggle Developer Tools.
 */
export function appMenuTemplate(platform: NodeJS.Platform): MenuItemConstructorOptions[] {
  const first: MenuItemConstructorOptions =
    platform === "darwin"
      ? {
          role: "appMenu",
          submenu: [
            { role: "about" },
            { type: "separator" },
            { role: "hide" },
            { role: "hideOthers" },
            { role: "unhide" },
            { type: "separator" },
            { role: "quit" },
          ],
        }
      : { role: "fileMenu", submenu: [{ role: "quit" }] };
  return [first, EDIT_MENU, VIEW_MENU, ...(DEVELOPER_MENU ? [DEVELOPER_MENU] : []), WINDOW_MENU];
}

/**
 * Set Studio's menu in place of Electron's default. Call it before the first
 * window opens.
 */
export function installAppMenu(platform: NodeJS.Platform = process.platform): void {
  Menu.setApplicationMenu(Menu.buildFromTemplate(appMenuTemplate(platform)));
}
