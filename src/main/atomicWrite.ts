import { chmodSync, renameSync, rmSync, writeFileSync } from "node:fs";

/**
 * The pause before each retry of a refused rename, in milliseconds. Five
 * retries, about 0.8 s in all.
 *
 * @remarks
 * KYB-621, measured on windows-latest on 14 October 2026: while ANY other
 * process holds the target open — whatever share mode it used, including
 * `FILE_SHARE_DELETE` — `renameSync` onto it fails with `EPERM`. An indexer,
 * a virus scanner or a backup agent glancing at the file is enough. A 300 ms
 * hold cleared after about 335 ms of retrying. POSIX has no such failure:
 * rename replaces the name and an open handle keeps the old inode, measured on
 * Linux the same day.
 *
 * The budget is short because `writeAtomic` is synchronous on Electron's main
 * process, so every millisecond here freezes the window. That is the accepted
 * cost, decided by the repository owner: a target that can NEVER be written
 * (read-only, which also reports `EPERM`) costs about 0.8 s per save before
 * the error surfaces as it always did. Making the write asynchronous would
 * remove the freeze at the price of changing every caller.
 */
export const RENAME_RETRY_DELAYS_MS: readonly number[] = [25, 50, 100, 200, 400];

/** What Windows reports for a rename refused because the target is in use. */
const TRANSIENT_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

/** Block this thread for `ms` without spinning. Allowed on Node's main thread and on Electron's main process (measured on 34.5.8). */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * `renameSync`, retried on Windows while the target is held open. Off Windows,
 * and for any other error, it is exactly `renameSync`. When the budget runs out
 * the last error is thrown unchanged.
 *
 * The three seams exist so the retry can be tested on any platform with a fake
 * rename; production passes none of them.
 */
export function renameWithRetry(
  from: string,
  to: string,
  rename: (from: string, to: string) => void = renameSync,
  sleep: (ms: number) => void = sleepSync,
  platform: string = process.platform,
): void {
  for (let attempt = 0; ; attempt++) {
    try {
      rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code ?? "";
      if (platform !== "win32" || !TRANSIENT_RENAME_CODES.has(code) || attempt >= RENAME_RETRY_DELAYS_MS.length) {
        throw error;
      }
      sleep(RENAME_RETRY_DELAYS_MS[attempt]);
    }
  }
}

/**
 * Write a file so a reader sees either the old contents or the new ones, never
 * half of either — and leave nothing behind when it fails.
 *
 * @remarks
 * Write beside the file, then RENAME. Rename is atomic on the same filesystem:
 * a concurrent reader gets the old file or the new file, never a half-written
 * one. Writing over the target in place would truncate it first, so a crash
 * mid-write leaves invalid JSON — and a caller that answers invalid JSON with a
 * fallback silently discards whatever was in it.
 *
 * What this DOES guarantee is that no reader observes a partial file, and that
 * a crashed process cannot leave one. It is not a durability claim: there is no
 * fsync of the temp before the rename and none of the directory after, so a
 * power cut or a kernel panic can still lose the most recent write. That is the
 * right trade for recoverable app state and the wrong one for anything you
 * cannot reconstruct.
 *
 * The rename is what PUBLISHES the write, so a failure before it means the temp
 * file is a leftover: not the real file, never read by anything, and still
 * sitting there next launch. The failure paths that produce it are the
 * persistent kind — a full disk, a permissions change, a lock held by another
 * process — so it will not clean itself up on the next attempt either. That
 * leftover is what KYB-580 was filed about.
 *
 * On Windows the rename itself fails whenever another process holds the
 * TARGET open, which an indexer or scanner can do at any moment, so the rename
 * is retried there briefly before the failure is let through: see
 * {@link renameWithRetry} and {@link RENAME_RETRY_DELAYS_MS} (KYB-621).
 *
 * The temp name is derived from the target rather than randomised, deliberately:
 * a crash between write and rename then leaves ONE stale file per target, which
 * the next successful save overwrites, instead of an unbounded pile of
 * `foo.a1b2c3.tmp` that nothing ever collects.
 *
 * That choice assumes a single writer, and the assumption is load-bearing
 * rather than cosmetic: two processes sharing one derived temp path can
 * interleave inside `writeFileSync` and then atomically publish a torn file,
 * which is the exact bug this exists to prevent. KYB-575's single-instance lock
 * is what makes it true today. It holds within one installed app — so if an
 * AppImage and a .deb of this app ever resolve the same `userData`, this needs
 * revisiting before that ships.
 *
 * Throws on failure. Callers decide whether losing this particular write is
 * survivable; this function does not decide that for them.
 *
 * ## The mode, and why it takes three steps rather than one — KYB-582
 *
 * A rename publishes the TEMP FILE'S INODE, so the published file carries the
 * temp's permissions and not the target's. Callers that used to write their own
 * file with `{ mode: 0o600 }` — the permission store and the MCP config, which
 * hold consent decisions and provider credentials — would therefore be widened
 * to the umask default by the mere act of becoming atomic. Measured at `0644`
 * under umask 022. That is a security regression hiding inside a reliability
 * fix, which is why the mode is a parameter here rather than an afterthought at
 * the call sites.
 *
 * Passing a mode does three things. They are not interchangeable and they are
 * not redundant, but the division of labour is narrower than it first looks —
 * stated precisely here because an earlier draft of this comment got it wrong
 * and review caught it:
 *
 * 1. **Remove any stale temp first.** Its job is NOT to keep the final mode
 *    tight; step 3 does that unaided, and a stale temp of a wider mode still
 *    ends up published at the requested one. Its job is the SYMLINK: a stale
 *    `foo.tmp` that is a link — and `userData` is writable by anything running
 *    as the user — is followed by `writeFileSync`, which writes the file's
 *    contents through to wherever it points, after which the rename publishes
 *    the link rather than a file. Unlinking first means the write below is
 *    always a creation of a real file at a known path.
 *
 *    It is also what lets step 2 be true at all, and review caught this comment
 *    claiming otherwise in BOTH directions before it got here. Because `mode`
 *    is ignored on a file that already exists, a stale temp makes step 2's
 *    create-with-mode silently do nothing, and the payload then sits at the
 *    STALE file's permissions for the whole duration of the write. So step 2's
 *    guarantee is joint with this one, not independent of it. Both halves are
 *    measured in the tests: the observer runs twice, once against a clean
 *    directory and once with a `0644` temp pre-placed.
 *
 * 2. **Create with the mode.** So the bytes are never on disk under wider
 *    permissions, not even during the write itself. This is a real window and
 *    not a theoretical one: it lasts as long as the write takes, so it grows
 *    with the payload, and `test/atomic-write.test.mjs` observes it from a
 *    worker thread rather than arguing about it. A `chmod` afterwards closes
 *    the hole late, and late is long enough for a concurrent reader.
 *
 * 3. **Then set it explicitly.** Creation modes are masked by the process
 *    umask — a restrictive umask turns a requested `0600` into `0400`, and the
 *    next writer to that path is then fighting a read-only file it created
 *    itself. `chmod` is not umask-masked, so this makes the mode the one the
 *    caller asked for rather than the one the environment allowed. It also
 *    re-establishes the mode on every publish, where the old in-place
 *    `writeFileSync(path, data, { mode })` only ever set it when the file was
 *    first created.
 *
 * Callers that pass no mode keep exactly the previous behaviour, including the
 * stale temp being written THROUGH rather than removed. No caller in `src/`
 * takes that path today: `saveState` did until KYB-639, which made the state
 * files `0600` because they hold conversations. The path stays, and
 * `test/atomic-write.test.mjs` still pins it by calling `writeAtomic` directly.
 *
 * **That coupling is incidental, and worth saying out loud.** `options.mode`
 * currently selects the safer write path as well as the permissions, so a
 * future caller that wants atomicity without `0600` would silently get the
 * symlink-following variant. Nothing at such a call site would say so. If one
 * ever appears, separate the two rather than passing a mode nobody wants.
 *
 * ## On Windows the mode does almost nothing — KYB-616
 *
 * Node documents that on Windows only the write permission can be changed: a
 * mode sets or clears the read-only attribute and that is all. `0o600` keeps
 * the owner's write bit, so on Windows all three steps above leave the file an
 * ordinary writable file. None of them restricts who can read it.
 *
 * **What keeps a secrets container owner-only there is the directory's ACL,
 * inherited.** Every file this function publishes is a new file when a mode is
 * passed, as every secrets caller does: the stale temp is removed first and the
 * rename replaces the target rather than writing into it. A new file takes its
 * ACL from the directory it is created in. The containers live in Electron's
 * `userData`, under `%APPDATA%`, which belongs to the user's profile. Measured
 * on Windows 11 on 13 October 2026, as an unelevated user: the directory and
 * every file in it carry exactly three entries, all inherited — the user,
 * `NT AUTHORITY\SYSTEM` and `BUILTIN\Administrators`. No `Users`, no
 * `Authenticated Users`, no `Everyone`. Observed on the same machine on 14
 * October 2026, KYB-616's two-account check: a second, non-administrator local
 * account was refused reading the container from both PowerShell and `cmd`,
 * and was refused listing the first user's `%APPDATA%` and profile
 * directories.
 *
 * Relying on that was a decision rather than a default, and it has a limit
 * that must be stated alongside the reassurance: **a local administrator can
 * read these files.** That is the same position as `root` against a POSIX
 * `0600` file. Neither mode bits nor this ACL were ever going to stop it.
 *
 * Two things follow for anyone changing this.
 *
 * - **Keep passing the mode.** It is correct on Linux and macOS and inert on
 *   Windows, so removing it to tidy one platform would regress two.
 * - **An ACL of our own would belong on the DIRECTORY, not the files.**
 *   Because every publish is a fresh file, a per-file ACL would be thrown away
 *   by the next write and would have to be reapplied every time.
 *
 * The reliance is pinned by `test/windows-userdata-acl.test.mjs`, which runs
 * on the Windows CI arm and is shown failing against a directory that grants
 * read to each of the three broad groups. It observes only the profile of
 * the machine running it — a CI runner, or a developer's own — so it guards
 * against `writeAtomic` breaking the inheritance, not against a permissive
 * `%APPDATA%` on a user's machine, nor against our code moving `userData`
 * out of `%APPDATA%` altogether.
 */
export function writeAtomic(target: string, data: string, options: { mode?: number } = {}): void {
  const tmp = `${target}.tmp`;
  try {
    if (options.mode === undefined) {
      writeFileSync(tmp, data, "utf8");
    } else {
      rmSync(tmp, { force: true });
      writeFileSync(tmp, data, { encoding: "utf8", mode: options.mode });
      chmodSync(tmp, options.mode);
    }
    renameWithRetry(tmp, target);
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* the write failure is the one worth reporting, not the tidy-up's */
    }
    throw error;
  }
}
