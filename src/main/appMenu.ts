import { Menu } from "electron";
import type { MenuItemConstructorOptions } from "electron";

/**
 * The application menu Studio sets, so that Electron's default one never ships
 * (KYB-585).
 *
 * @remarks
 * When an app never calls `Menu.setApplicationMenu`, Electron installs its own
 * default menu (Electron 34.5.8, `lib/browser/init.ts:196`). On Linux and
 * Windows that is a File / Edit / View / Window / Help bar drawn inside the
 * window, and on every platform its View menu offers Reload, Force Reload and
 * Toggle Developer Tools, with Ctrl+Shift+I (Alt+Cmd+I on macOS) opening
 * DevTools in a packaged build. Studio is not meant to offer any of those to
 * the people using it.
 *
 * - **Linux and Windows: no menu at all.** Every function Studio offers is in
 *   its own UI. Measured on Linux with Electron 34.5.8: with no menu,
 *   Ctrl+A, Ctrl+C, Ctrl+V and Ctrl+Z still work in a text field, because
 *   Chromium handles them there, not the menu.
 * - **macOS: a minimal menu.** There, Copy, Paste, Select All and Undo are
 *   menu-driven, so a null menu would break text editing in the composer. The
 *   menu keeps the app menu, Edit and Window, and has no View menu.
 *
 * Zoom and full screen go with the View menu. That was decided (KYB-585): the
 * toolkit handler described below already blocks keyboard zoom, and the window
 * manager still maximises.
 *
 * **DevTools.** The menu is the same whether or not the app is packaged, and it
 * never offers DevTools. When Studio runs from source (`!app.isPackaged`), F12
 * still toggles DevTools: that comes from `@electron-toolkit/utils`'
 * `optimizer.watchWindowShortcuts`, installed on every window in `index.ts`,
 * which does this only in unpackaged builds. A packaged build has no route to
 * DevTools. A UAT that needs the DOM of a packaged build will need a build flag
 * or a remote debugging port, and this file adds neither.
 */

/**
 * The menu template for a platform, or `null` for no menu.
 *
 * Pure, so a test can check every platform from any host. It deliberately
 * spells out each submenu rather than using `editMenu` or `appMenu` alone, so
 * what ships is what is written here, not what a future Electron expands
 * those roles to.
 */
export function appMenuTemplate(platform: NodeJS.Platform): MenuItemConstructorOptions[] | null {
  if (platform !== "darwin") return null;
  return [
    {
      role: "appMenu",
      submenu: [
        { role: "about" },
        { type: "separator" },
        { role: "services" },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    {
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
    },
    {
      role: "windowMenu",
      submenu: [{ role: "minimize" }, { role: "close" }],
    },
  ];
}

/**
 * Set Studio's menu in place of Electron's default. Call it before the first
 * window opens.
 */
export function installAppMenu(platform: NodeJS.Platform = process.platform): void {
  const template = appMenuTemplate(platform);
  Menu.setApplicationMenu(template === null ? null : Menu.buildFromTemplate(template));
}
