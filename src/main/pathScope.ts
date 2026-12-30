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
 *   inode). A protected location that does not exist yet has no identity of
 *   its own, so it is matched through its nearest existing ancestor instead:
 *   that ancestor's identity, then the missing segments, compared segment by
 *   segment with the platform's case rules. The spelling check stays for the
 *   case rules, and for an entry with no existing ancestor to anchor it.
 */

/**
 * Where a file identity occurs among a path's existing ancestors, the path
 * itself included. Supplied by the caller, so the decisions below stay pure:
 * `ancestorIdentities` builds one from `fileIdentity` for real use, and a test
 * passes a fake.
 */
export interface AncestorIdentities {
  /**
   * The depth of each ancestor-or-self of `path` whose identity is
   * `identity`, nearest first, empty when there is none. A depth is a segment
   * count as `pathSegments` makes it, the root being 1, so the segments of
   * `path` below that ancestor are `pathSegments(path).slice(depth)`.
   */
  depths(path: string, identity: string): number[];
}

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
 * `ids`, because one of its existing ancestors-or-self has `p`'s identity, or,
 * when `p` does not exist, because one of them has the identity of `p`'s
 * nearest existing ancestor and the segments below it are `p`'s missing ones.
 */
export function withinProtected(
  path: string,
  p: ProtectedPath,
  platform: string,
  ids?: AncestorIdentities,
): boolean {
  if (isWithin(path, p.path, platform)) return true;
  if (!ids) return false;
  if (p.identity && ids.depths(path, p.identity).length > 0) return true;
  const anchor = p.anchor;
  if (!anchor) return false;
  const found = ids.depths(path, anchor.identity);
  if (found.length === 0) return false;
  const segments = pathSegments(path, platform);
  return found.some((depth) => anchor.rest.every((segment, i) => segments[depth + i] === segment));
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
 * `list` with each entry's identity filled in from `identityOf`. An entry that
 * has none (it does not exist, or cannot be read) is anchored instead to its
 * nearest ancestor that has one, with the segments below that ancestor, so a
 * request that would create it by another spelling is still recognised. An
 * entry with neither is matched by spelling alone.
 */
export function withIdentities(
  list: readonly ProtectedPath[],
  identityOf: (path: string) => string | null,
  platform: string,
): ProtectedPath[] {
  const a = api(platform);
  return list.map((p) => {
    const identity = identityOf(p.path);
    if (identity) return { ...p, identity, anchor: undefined };
    let above = a.normalize(p.path);
    for (let parent = a.dirname(above); parent !== above; parent = a.dirname(above)) {
      above = parent;
      const found = identityOf(above);
      if (found) {
        const rest = pathSegments(p.path, platform).slice(pathSegments(above, platform).length);
        return { ...p, identity: undefined, anchor: { identity: found, rest } };
      }
    }
    return { ...p, identity: undefined, anchor: undefined };
  });
}

/** One level of a path's ancestry: its identity, its depth, and the level above. */
interface Level {
  id: string | null;
  depth: number;
  up: Level | null;
}

/** How many recently asked paths that are not known folders are kept, so one decision asking about a path repeatedly looks it up once. */
const RECENT = 64;

/**
 * `AncestorIdentities` from a per-path identity lookup, memoised.
 *
 * Only FOLDERS are kept: a path asked about as the parent of another, which a
 * walk always reaches before what is inside it. Each keeps its own identity
 * and a link to its parent's level, so nothing is copied per path, and a file
 * costs one lookup and a walk up its folders' chain. The last few paths asked
 * about directly are also kept, in a small bounded table, because one decision
 * asks about the same target, and the same grant, once per protected entry.
 * Pure given `identityOf`; `fileIdentity` is the real one.
 */
export function ancestorIdentities(identityOf: (path: string) => string | null, platform: string): AncestorIdentities {
  const a = api(platform);
  const folders = new Map<string, Level>();
  const recent = new Map<string, Level>();
  const build = (key: string): Level => {
    const parent = a.dirname(key);
    const up = parent === key ? null : folder(parent);
    return { id: identityOf(key), depth: up ? up.depth + 1 : 1, up };
  };
  const folder = (key: string): Level => {
    let level = folders.get(key);
    if (level) return level;
    level = recent.get(key) ?? build(key);
    recent.delete(key);
    folders.set(key, level);
    return level;
  };
  const levelOf = (path: string): Level => {
    const key = a.normalize(path);
    const known = folders.get(key) ?? recent.get(key);
    if (known) return known;
    const level = build(key);
    if (recent.size >= RECENT) recent.clear();
    recent.set(key, level);
    return level;
  };
  return {
    depths(path, identity) {
      const out: number[] = [];
      for (let level: Level | null = levelOf(path); level; level = level.up) {
        if (level.id === identity) out.push(level.depth);
      }
      return out;
    },
  };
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
