import { lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, posix, resolve, win32 } from "node:path";
import { type ProtectedPath, pathPlatform } from "./protectedPaths";

/**
 * Whether a path is inside a grant, decided on resolved paths, segment by
 * segment (KYB-721, lanes G and I).
 *
 * Everything here except `resolveAtCallTime` is a pure function of its
 * arguments and the platform it is told, so the same rules can be exercised
 * for Windows, macOS and Linux on any machine.
 *
 * Three rules, each one a way an agent would otherwise reach past what a
 * person approved:
 *
 * - Containment compares path SEGMENTS. A string prefix makes
 *   `/home/user/here-else` a child of `/home/user/here`.
 * - The comparison follows the platform: Windows and the default macOS
 *   filesystem (APFS, case-insensitive and case-preserving) fold case, Linux
 *   does not. Treating `.SSH` as `.ssh` on Linux would be wrong the other way:
 *   they are different folders there.
 * - A target is resolved at CALL time, every time (`resolveAtCallTime`), so a
 *   symlink or `..` cannot carry a request outside a grant after the grant was
 *   made.
 * - A protected location is also recognised by FILE IDENTITY, not only by
 *   spelling. `realpath` resolves links but does not merge every name a folder
 *   has: on macOS `/System/Volumes/Data/Users/<u>` is the same folder as
 *   `/Users/<u>` through a firmlink, and on Windows `\\localhost\C$\Users\<u>`
 *   is the same folder as `C:\Users\<u>`, and each keeps its own spelling.
 *   So a target is inside a protected location when its spelling says so OR
 *   any existing ancestor-or-self of it is that location (same device and
 *   inode). The spelling check stays: it covers protected locations that do
 *   not exist yet, and the case rules.
 */

/**
 * The identities of a path's existing ancestors, the path itself included.
 * Supplied by the caller, so the decisions below stay pure: `ancestorIdentities`
 * builds one from `fileIdentity` for real use, and a test passes a fake.
 */
export type AncestorIdentities = (path: string) => ReadonlySet<string>;

export type GrantKind = "file" | "dir";

/** What a grant covers: a resolved absolute path, and whether it is a folder (with its subtree) or one file. */
export interface PathGrant {
  path: string;
  kind: GrantKind;
}

const api = (platform: string): typeof posix => (pathPlatform(platform) === "win32" ? win32 : posix);

/** Windows and macOS compare paths without regard to case; Linux does not. */
export function foldsCase(platform: string): boolean {
  const which = pathPlatform(platform);
  return which === "win32" || which === "darwin";
}

/**
 * An absolute path as its root and its segments, normalised by the platform's
 * own rules (`..` and `.` removed, separators unified), case-folded where the
 * platform folds case.
 *
 * The root is the first element: `/` on POSIX, `c:` for a drive, and
 * `\\server\share` for a UNC path, so a drive and a share never compare equal.
 */
export function pathSegments(path: string, platform: string): string[] {
  const a = api(platform);
  const normal = a.normalize(path);
  const root = a.parse(normal).root;
  const rootToken = root.replace(/[\\/]+$/, "") || a.sep;
  const rest = normal.slice(root.length).split(a.sep).filter((s) => s !== "" && s !== ".");
  const all = [rootToken, ...rest];
  return foldsCase(platform) ? all.map((s) => s.toLowerCase()) : all;
}

/** Whether `child` is `parent` or inside it, segment by segment. Both must be absolute. */
export function isWithin(child: string, parent: string, platform: string): boolean {
  const c = pathSegments(child, platform);
  const p = pathSegments(parent, platform);
  if (p.length > c.length) return false;
  for (let i = 0; i < p.length; i++) if (p[i] !== c[i]) return false;
  return true;
}

/** Whether two absolute paths name the same location, by the platform's rules. */
export function samePath(a: string, b: string, platform: string): boolean {
  return isWithin(a, b, platform) && isWithin(b, a, platform);
}

/**
 * Whether `path` is `p` or inside it: by spelling (`isWithin`), or, given
 * `ids`, because one of its existing ancestors-or-self has `p`'s identity.
 */
export function withinProtected(
  path: string,
  p: ProtectedPath,
  platform: string,
  ids?: AncestorIdentities,
): boolean {
  if (isWithin(path, p.path, platform)) return true;
  return Boolean(ids && p.identity && ids(path).has(p.identity));
}

/** Whether `target` is inside a location that is never grantable at all (Studio's configuration folder). */
export function inNeverGrantable(
  target: string,
  protectedList: readonly ProtectedPath[],
  platform: string,
  ids?: AncestorIdentities,
): boolean {
  return protectedList.some((p) => p.neverByName && withinProtected(target, p, platform, ids));
}

/**
 * Whether `grant` covers `target`.
 *
 * A file grant covers that file alone. A folder grant covers the folder and
 * everything beneath it, except a protected location the grant itself is not
 * inside: a grant on the home folder does not reach `~/.ssh`, and a grant
 * on `~/.ssh` does. Nothing covers a location that is never grantable.
 *
 * Both paths must already be resolved (`resolveAtCallTime`). This compares
 * strings, and identities through `ids` when given; it does not touch the
 * filesystem itself. "Inside a protected location" is `withinProtected`, for
 * the target and for the grant alike, so a grant naming a protected location
 * by another spelling still names it.
 */
export function covers(
  grant: PathGrant,
  target: string,
  protectedList: readonly ProtectedPath[],
  platform: string,
  ids?: AncestorIdentities,
): boolean {
  if (inNeverGrantable(target, protectedList, platform, ids)) return false;
  if (grant.kind === "file") return samePath(target, grant.path, platform);
  if (!isWithin(target, grant.path, platform)) return false;
  for (const p of protectedList) {
    if (withinProtected(target, p, platform, ids) && !withinProtected(grant.path, p, platform, ids)) return false;
  }
  return true;
}

/** Whether any of `grants` covers `target`. */
export function coveredByAny(
  grants: readonly PathGrant[],
  target: string,
  protectedList: readonly ProtectedPath[],
  platform: string,
  ids?: AncestorIdentities,
): boolean {
  return grants.some((g) => covers(g, target, protectedList, platform, ids));
}

/**
 * A location's file identity: device and inode from `statSync` with
 * `bigint: true` (on Windows, the volume serial number and file index), so two
 * names for one folder compare equal. Follows links, as the operations do.
 * Null when it cannot be read (missing, or refused): "no identity here",
 * never a throw.
 */
export function fileIdentity(path: string): string | null {
  try {
    const st = statSync(path, { bigint: true });
    return `${st.dev}:${st.ino}`;
  } catch {
    return null;
  }
}

/**
 * `list` with each entry's identity filled in from `identityOf` (null: it does
 * not exist or cannot be read, and the entry is matched by spelling alone).
 */
export function withIdentities(
  list: readonly ProtectedPath[],
  identityOf: (path: string) => string | null,
): ProtectedPath[] {
  return list.map((p) => ({ ...p, identity: identityOf(p.path) ?? undefined }));
}

/**
 * `AncestorIdentities` from a per-path identity lookup, memoised.
 *
 * A path's set is its own identity added to its parent's set, and each set is
 * kept, so a walk pays one lookup per entry: the folder it is in was looked up
 * when the walk entered it. Pure given `identityOf`; `fileIdentity` is the
 * real one.
 */
export function ancestorIdentities(identityOf: (path: string) => string | null, platform: string): AncestorIdentities {
  const a = api(platform);
  const cache = new Map<string, ReadonlySet<string>>();
  const of = (path: string): ReadonlySet<string> => {
    const key = a.normalize(path);
    const known = cache.get(key);
    if (known) return known;
    const parent = a.dirname(key);
    const above: ReadonlySet<string> = parent === key ? new Set<string>() : of(parent);
    const own = identityOf(key);
    const set = own && !above.has(own) ? new Set([...above, own]) : above;
    cache.set(key, set);
    return set;
  };
  return of;
}

/** How many links one resolution may follow before it is treated as a loop, as the kernel's ELOOP. */
const MAX_LINKS = 40;

/**
 * `path` as the filesystem will reach it NOW: absolute, with `..`, symlinks
 * and (on Windows) junctions, 8.3 short names and drive-letter case resolved.
 *
 * The nearest existing ancestor is resolved with `realpathSync.native` (the
 * operating system's own resolution, so Windows reparse points and short names
 * are expanded by Windows itself), and the segments that do not exist yet are
 * appended as given, so a new file is judged by the folder it would be created
 * in. A dangling symlink is followed by hand: `realpath` cannot resolve it, but
 * writing through it would create its target, which may be anywhere.
 *
 * Called on every request, not once when a grant is made, so a link created
 * inside a granted folder afterwards is judged by where it points.
 *
 * Only "does not exist" (`ENOENT`, and `ENOTDIR` for a path under a file)
 * moves the resolution up a level. Any other error, `EPERM` and `EACCES`
 * included, is thrown: a component the process may not look at could be a
 * link to anywhere, and judging the path by its typed spelling below it would
 * let that link carry the request past a check. The caller answers the
 * request with the error (on macOS an `EPERM` is TCC's, and is reported so).
 */
export function resolveAtCallTime(path: string): string {
  let current = resolve(path);
  const tail: string[] = [];
  let links = 0;
  for (;;) {
    try {
      const real = realpathSync.native(current);
      return tail.length ? join(real, ...[...tail].reverse()) : real;
    } catch (error) {
      // Not resolvable as a whole: either it does not exist, or it is a link
      // whose target does not. A link is followed; anything else moves up one.
      if (!isMissing(error)) throw error;
    }
    let link: string | null = null;
    try {
      if (lstatSync(current).isSymbolicLink()) link = readlinkSync(current);
    } catch (error) {
      if (!isMissing(error)) throw error;
      link = null;
    }
    if (link !== null) {
      links += 1;
      if (links > MAX_LINKS) throw new Error("Too many levels of symbolic links.");
      // A relative link is relative to the folder it is IN, as the operating
      // system reads it: the real folder, not the spelling it was reached by,
      // which may itself pass through a link.
      current = resolve(realParent(dirname(current)), link);
      continue;
    }
    const parent = dirname(current);
    if (parent === current) return tail.length ? join(current, ...[...tail].reverse()) : current;
    tail.push(basename(current));
    current = parent;
  }
}

/** Whether a filesystem error means the path does not exist, rather than that it could not be looked at. */
export function isMissing(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** The real path of a folder that `lstat` just reached through, or the folder as given if that fails. */
function realParent(dir: string): string {
  try {
    return realpathSync.native(dir);
  } catch {
    return dir;
  }
}
