import { Menu } from "electron";
import type { BrowserWindow, MenuItemConstructorOptions } from "electron";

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
 *   Their keys work through these items' own accelerators: Ctrl+0, Ctrl+-
 *   and Ctrl+Shift+= (Ctrl++), with Cmd on macOS. That needs `zoom: true` on
 *   the toolkit handler in `index.ts`, which otherwise cancels Ctrl+- and
 *   Ctrl+Shift+= before the menu sees them (KYB-719). Ctrl+= without Shift
 *   does not zoom in: Zoom In's accelerator is Ctrl+Plus, which on Linux
 *   needs Shift.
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
 * So the flag goes on a command that BUILDS: the packaging scripts,
 * `npx electron-vite build`, `npm run dev`, or `npm run start`
 * (`electron-vite preview` builds before it launches). Setting it when
 * launching something already built, such as an AppImage, does nothing. Run
 * from source, F12 opens DevTools without it.
 *
 * **Reload keys.** The toolkit handler swallows Ctrl+R and Ctrl+Shift+R
 * (Cmd on macOS) in every packaged build, and that wins over the menu's own
 * accelerators. So a developer build also gets `installDeveloperShortcuts`
 * below, which `index.ts` adds to every window: it takes those two keys
 * itself and reloads. The toolkit call is the same in every build, so
 * everything else it does, including passing the zoom keys through to the
 * View menu, matches a release. The toolkit does not handle Ctrl+Shift+I, so
 * that shortcut needs nothing extra.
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

/**
 * Ctrl+R reloads and Ctrl+Shift+R force-reloads (Cmd on macOS), in a developer
 * build only, or `null`.
 *
 * Needed because the toolkit's `watchWindowShortcuts` cancels any Ctrl/Cmd+R
 * in a packaged build before the menu accelerator sees it. This listener
 * cancels the key too and does the reload itself, so exactly one reload
 * happens whatever the toolkit or the menu do. Held keys are cancelled too
 * but do not reload again: left uncancelled, each repeat would reach the
 * menu's own Reload accelerator, and from source, where the toolkit does not
 * cancel the key, holding Ctrl+R would reload in a loop. Guarded by the
 * build-time constant, like the Developer menu, so an unflagged build does
 * not contain it.
 */
export const installDeveloperShortcuts: ((window: BrowserWindow) => void) | null =
  typeof __KYBER_STUDIO_DEV_MENU__ === "boolean" && __KYBER_STUDIO_DEV_MENU__
    ? (window) => {
        const { webContents } = window;
        webContents.on("before-input-event", (event, input) => {
          if (input.type !== "keyDown") return;
          if (input.code !== "KeyR" || !(input.control || input.meta) || input.alt) return;
          event.preventDefault();
          if (input.isAutoRepeat) return;
          if (input.shift) webContents.reloadIgnoringCache();
          else webContents.reload();
        });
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
