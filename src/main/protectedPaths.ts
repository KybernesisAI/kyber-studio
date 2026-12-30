import { posix, win32 } from "node:path";

/**
 * Locations an agent never reaches by inheritance (KYB-721, lane I).
 *
 * A grant on a folder covers everything beneath it EXCEPT these. Each is
 * reached only by a grant that names it, made from a card that named it, and
 * listed in Settings as its own entry. Studio's own configuration folder is
 * stricter still: it is never reachable, by inheritance or by name, because it
 * holds the record of what agents may do (`local-permissions.json`) and an
 * agent able to write it could grant itself everything.
 *
 * Kept as DATA, one table per platform, so the list is reviewed in one place
 * and grows without touching the containment code in `pathScope.ts`. Each
 * entry is a base folder and the segments beneath it; `protectedPaths` turns
 * the table into absolute paths from whatever bases it is given, so a test can
 * build any platform's list on any machine.
 *
 * Not a sandbox. A home-folder grant still exposes documents, source and shell
 * history; this list only carves out the places whose contents are
 * credentials or would let an agent widen its own access.
 */

/** The three platforms Studio ships for. Anything else is treated as Linux. */
export type PathPlatform = "linux" | "darwin" | "win32";

/** The folders every entry is relative to. */
export interface PathBases {
  /** The user's home folder: `app.getPath("home")`. */
  home: string;
  /** Roaming application data on Windows (`%APPDATA%`): `app.getPath("appData")`. */
  appData: string;
  /** Local application data on Windows (`%LOCALAPPDATA%`). Electron has no name for it. */
  localAppData: string;
  /** Studio's own configuration folder: `app.getPath("userData")`. */
  userData: string;
}

export interface ProtectedEntry {
  base: keyof PathBases;
  /** Path segments beneath the base. Empty means the base itself. */
  segments: readonly string[];
  /** Never grantable, not even by a card that names it. Only Studio's configuration folder. */
  neverByName?: boolean;
}

export interface ProtectedPath {
  path: string;
  neverByName: boolean;
  /**
   * The location's file identity (device and inode, as `fileIdentity` in
   * `pathScope.ts` writes them) when it exists. Set by the caller that knows
   * the filesystem (`protectedNow` in `localExec.ts`); `protectedPaths` builds
   * spellings only and leaves it unset.
   */
  identity?: string;
  /**
   * For a location that does not exist yet: the identity of its nearest
   * existing ancestor, and the segments below that ancestor (case-folded where
   * the platform folds case), so a request creating it by another spelling is
   * still recognised. Set by `withIdentities` in `pathScope.ts`.
   */
  anchor?: { identity: string; rest: readonly string[] };
}

/** On every platform: Studio's own configuration folder, never grantable at all. */
const CONFIG: ProtectedEntry = { base: "userData", segments: [], neverByName: true };

const home = (...segments: string[]): ProtectedEntry => ({ base: "home", segments });
const appData = (...segments: string[]): ProtectedEntry => ({ base: "appData", segments });
const localAppData = (...segments: string[]): ProtectedEntry => ({ base: "localAppData", segments });

export const PROTECTED: Readonly<Record<PathPlatform, readonly ProtectedEntry[]>> = {
  linux: [
    CONFIG,
    home(".ssh"),
    home(".gnupg"),
    home(".aws"),
    home(".kube"),
    home(".config", "gcloud"),
    home(".docker", "config.json"),
    home(".netrc"),
    home(".git-credentials"),
    home(".npmrc"),
    home(".pypirc"),
    home(".local", "share", "keyrings"),
    home(".password-store"),
    // Browser profiles: cookies, saved passwords and session tokens.
    home(".mozilla", "firefox"),
    home("snap", "firefox", "common", ".mozilla", "firefox"),
    home(".config", "google-chrome"),
    home(".config", "google-chrome-beta"),
    home(".config", "google-chrome-unstable"),
    home(".config", "chromium"),
    home("snap", "chromium", "common", "chromium"),
    home(".config", "microsoft-edge"),
    home(".config", "microsoft-edge-beta"),
    home(".config", "microsoft-edge-dev"),
    home(".config", "BraveSoftware", "Brave-Browser"),
    // Flatpak installs keep each browser's whole home under its application id.
    home(".var", "app", "org.mozilla.firefox"),
    home(".var", "app", "com.google.Chrome"),
    home(".var", "app", "org.chromium.Chromium"),
    home(".var", "app", "com.microsoft.Edge"),
    home(".var", "app", "com.brave.Browser"),
  ],
  darwin: [
    CONFIG,
    home(".ssh"),
    home(".gnupg"),
    home(".aws"),
    home("Library", "Keychains"),
    home("Library", "Cookies"),
    home("Library", "Containers"),
    // Browser profiles under Application Support.
    home("Library", "Application Support", "Firefox"),
    home("Library", "Application Support", "Google", "Chrome"),
    home("Library", "Application Support", "Google", "Chrome Beta"),
    home("Library", "Application Support", "Google", "Chrome Canary"),
    home("Library", "Application Support", "Chromium"),
    home("Library", "Application Support", "Microsoft Edge"),
    home("Library", "Application Support", "Microsoft Edge Beta"),
    home("Library", "Application Support", "Microsoft Edge Dev"),
    home("Library", "Application Support", "BraveSoftware", "Brave-Browser"),
  ],
  win32: [
    CONFIG,
    home(".ssh"),
    home(".aws"),
    appData("Microsoft", "Protect"),
    appData("Microsoft", "Crypto"),
    appData("Microsoft", "Credentials"),
    localAppData("Microsoft", "Credentials"),
    // Browser profiles: the Chromium family's `User Data` trees, and Firefox's
    // profiles, which live under roaming application data instead.
    localAppData("Google", "Chrome", "User Data"),
    localAppData("Google", "Chrome Beta", "User Data"),
    // Canary installs side by side as "Chrome SxS".
    localAppData("Google", "Chrome SxS", "User Data"),
    localAppData("Chromium", "User Data"),
    localAppData("Microsoft", "Edge", "User Data"),
    localAppData("Microsoft", "Edge Beta", "User Data"),
    localAppData("Microsoft", "Edge Dev", "User Data"),
    localAppData("BraveSoftware", "Brave-Browser", "User Data"),
    appData("Mozilla", "Firefox"),
  ],
};

/** Which table applies on `platform`. */
export function pathPlatform(platform: string): PathPlatform {
  return platform === "win32" || platform === "darwin" ? platform : "linux";
}

/**
 * Every protected location on `platform`, as absolute paths from `bases`.
 *
 * Joined with that platform's own path rules (`path.win32` or `path.posix`),
 * not the host's, so Windows paths are built correctly on a Linux test runner
 * and the other way round. An entry whose base is empty or not absolute is
 * dropped rather than turned into a relative path, which would resolve against
 * the working directory.
 */
export function protectedPaths(platform: string, bases: PathBases): ProtectedPath[] {
  const which = pathPlatform(platform);
  const api = which === "win32" ? win32 : posix;
  const out: ProtectedPath[] = [];
  for (const entry of PROTECTED[which]) {
    const base = bases[entry.base];
    if (!base || !api.isAbsolute(base)) continue;
    out.push({ path: api.join(base, ...entry.segments), neverByName: entry.neverByName === true });
  }
  return out;
}
