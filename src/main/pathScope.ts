import { lstatSync, readlinkSync, realpathSync } from "node:fs";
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
 */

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

/** Whether `target` is inside a location that is never grantable at all (Studio's configuration folder). */
export function inNeverGrantable(target: string, protectedList: readonly ProtectedPath[], platform: string): boolean {
  return protectedList.some((p) => p.neverByName && isWithin(target, p.path, platform));
}

/**
 * Whether `grant` covers `target`.
 *
 * A file grant covers that file alone. A folder grant covers the folder and
 * everything beneath it, except a protected location the grant itself is not
 * inside: a grant on the home folder does not reach `~/.ssh`, and a grant
 * on `~/.ssh` does. Nothing covers a location that is never grantable.
 *
 * Both paths must already be resolved (`resolveAtCallTime`): this compares
 * strings and does not touch the filesystem.
 */
export function covers(
  grant: PathGrant,
  target: string,
  protectedList: readonly ProtectedPath[],
  platform: string,
): boolean {
  if (inNeverGrantable(target, protectedList, platform)) return false;
  if (grant.kind === "file") return samePath(target, grant.path, platform);
  if (!isWithin(target, grant.path, platform)) return false;
  for (const p of protectedList) {
    if (isWithin(target, p.path, platform) && !isWithin(grant.path, p.path, platform)) return false;
  }
  return true;
}

/** Whether any of `grants` covers `target`. */
export function coveredByAny(
  grants: readonly PathGrant[],
  target: string,
  protectedList: readonly ProtectedPath[],
  platform: string,
): boolean {
  return grants.some((g) => covers(g, target, protectedList, platform));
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
 */
export function resolveAtCallTime(path: string): string {
  let current = resolve(path);
  const tail: string[] = [];
  let links = 0;
  for (;;) {
    try {
      const real = realpathSync.native(current);
      return tail.length ? join(real, ...[...tail].reverse()) : real;
    } catch {
      // Not resolvable as a whole: either it does not exist, or it is a link
      // whose target does not. A link is followed; anything else moves up one.
    }
    let link: string | null = null;
    try {
      if (lstatSync(current).isSymbolicLink()) link = readlinkSync(current);
    } catch {
      link = null;
    }
    if (link !== null) {
      links += 1;
      if (links > MAX_LINKS) throw new Error("Too many levels of symbolic links.");
      current = resolve(dirname(current), link);
      continue;
    }
    const parent = dirname(current);
    if (parent === current) return tail.length ? join(current, ...[...tail].reverse()) : current;
    tail.push(basename(current));
    current = parent;
  }
}
