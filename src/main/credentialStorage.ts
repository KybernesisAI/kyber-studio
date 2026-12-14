/**
 * Report which credential store the OS actually gave us.
 *
 * @remarks
 * On Linux, `safeStorage.isEncryptionAvailable()` does not say which store
 * Chromium chose, and `getSelectedStorageBackend()` does. This file asks both.
 * It reports the backend name at launch, and it **decides** from the two
 * whether a secret may be persisted: `isCredentialStoreAvailable` is the answer
 * `controlPlane.ts` and `localMcp.ts` consult before writing one.
 *
 * What Electron 34.5.8 does on the `basic_text` fallback, measured on Linux
 * Mint (KYB-592): the backend reads `basic_text`, `isEncryptionAvailable()`
 * answers `false`, and `encryptString` throws. 34.5.8 is the only Electron
 * this project has resolved to. Availability answers `true` on `basic_text`
 * only after `safeStorage.setUsePlainTextEncryption(true)`, which nothing in
 * this app calls; from then on it seals with a key compiled into the binary,
 * readable by anyone holding the file. The `basic_text` check in
 * `canProtectWith` is the guard against that state (see `WEAK_BACKENDS`).
 *
 * Electron's own `safe-storage.md` says items on `basic_text` are encrypted
 * with a hardcoded password. That describes the state after
 * `setUsePlainTextEncryption(true)`: in 34.5.8 `IsEncryptionAvailable()` in
 * `shell/browser/api/electron_api_safe_storage.cc` answers `true` on
 * `basic_text` only when that flag is set. Do not "fix" this header from the
 * docs.
 *
 * No Electron import: the `safeStorage` object is passed in. That keeps the
 * logic loadable by `node --test`, which is the difference between this being
 * tested and being hoped at.
 */

import type { CredentialStoreAnswer } from "../shared/ipc";
import { credentialStoreWording } from "./credentialStoreWording";

/** The parts of Electron's `safeStorage` this file needs, and nothing more. */
export type SafeStorageLike = {
  isEncryptionAvailable: () => boolean;
  getSelectedStorageBackend: () => string;
};

/**
 * Ask the OS whether it can encrypt — at most once for the life of the process.
 *
 * @remarks
 * Availability is **latched by the OS**, not merely expensive to ask about.
 * Measured on Linux Mint, Electron 34.5.8: a run that begins with the keyring
 * locked stays broken after the keyring is unlocked mid-run, and a run that
 * begins unlocked keeps working after it is locked again. So a second ask can
 * only ever repeat the first answer — at the price of a second unlock dialog,
 * because asking is the thing that raises one.
 *
 * It lives here, beside `SafeStorageLike`, rather than in either caller. The
 * session layer (`controlPlane.ts`) and the MCP layer (`localMcp.ts`) need the
 * same single answer, and a cache held by either is a cache the other misses:
 * `localMcp.ts` had one and `controlPlane.ts` asked raw, twice, so a signed-in
 * user with an MCP server could be prompted more than once. Having the session
 * layer import the MCP layer would have fixed the count and inverted the
 * dependency; this file already owns the abstraction, and depends only on the
 * wording module, which is pure.
 *
 * `safeStorage` is injected for the same reason as everywhere else in this
 * file: no Electron import, so `node --test` can load it.
 *
 * There is deliberately no reset hook. The answer is process-wide by design,
 * and this suite's convention for wanting a different one is a different
 * process — one test file per answer, which is why
 * `local-mcp-call-sites.test.mjs` (available) and
 * `local-mcp-locked-store.test.mjs` (locked) are two files and not two tests.
 */
let availabilityAnswer: boolean | null = null;

export function isCredentialStoreAvailable(
  safeStorage: SafeStorageLike,
  env: { platform: string } = process,
): boolean {
  if (availabilityAnswer === null) {
    availabilityAnswer = canProtectWith(selectedStorageBackend(safeStorage, env), safeStorage);
  }
  return availabilityAnswer;
}

/**
 * The Linux backend's name, read at most once for the life of the process.
 * `null` off Linux, where it is never asked, and `null` if the call failed.
 *
 * @remarks
 * Memoised because two callers now need it: the availability answer above,
 * and the wording of every message about an unavailable store (KYB-696), which
 * must tell `basic_text` from a keyring. Asking is free, measured prompt-free
 * on a locked keyring, but it sits inside the same latch, and a read per
 * message would turn one answer into a read per caller.
 */
let backendAnswer: { backend: string | null } | null = null;

export function selectedStorageBackend(
  safeStorage: Pick<SafeStorageLike, "getSelectedStorageBackend">,
  env: { platform: string } = process,
): string | null {
  if (env.platform !== "linux") return null;
  if (backendAnswer === null) {
    let backend: string | null = null;
    try {
      backend = safeStorage.getSelectedStorageBackend();
    } catch {
      backend = null;
    }
    backendAnswer = { backend };
  }
  return backendAnswer.backend;
}

/**
 * The availability answer the add and edit forms ask for (KYB-696), with the
 * description and remedy for the case when the store is unavailable.
 *
 * @remarks
 * One fixed shape, always: the same three fields, each built here rather than
 * spread from anything, so nothing else can ride along to the renderer. It
 * carries no env data. When the store is available the two strings are empty,
 * because there is nothing to describe.
 *
 * Availability comes from the memoised answer above and never from
 * `isEncryptionAvailable()` directly: asking is what raises the unlock prompt.
 */
export function credentialStoreAnswer(
  safeStorage: SafeStorageLike,
  env: { platform: string } = process,
): CredentialStoreAnswer {
  if (isCredentialStoreAvailable(safeStorage, env)) {
    return { available: true, description: "", remedy: "" };
  }
  const wording = credentialStoreWording(env.platform, selectedStorageBackend(safeStorage, env));
  return { available: false, description: wording.description, remedy: wording.remedy };
}

/**
 * Backends that cannot protect a secret, whatever availability answers.
 *
 * `basic_text` is Chromium's last resort: a hard-coded key compiled into the
 * binary, identical on every machine on earth. Anything sealed with it is
 * readable by anyone holding the file. On Electron 34.5.8 it reports itself
 * unavailable and refuses to encrypt; it seals with that key only after
 * `safeStorage.setUsePlainTextEncryption(true)`.
 */
const WEAK_BACKENDS = new Set(["basic_text"]);

/**
 * Decide whether the OS credential store can actually protect a secret.
 *
 * @remarks
 * Two questions: the backend name first, then availability.
 *
 * On Electron 34.5.8 `isEncryptionAvailable()` already answers `false` on
 * `basic_text` (measured, KYB-592), so for this app as it ships the name
 * changes no answer. It is checked anyway, and before availability, because
 * availability answers `true` on `basic_text` once
 * `safeStorage.setUsePlainTextEncryption(true)` has been called, and a secret
 * sealed then is readable by anyone holding the file. Nothing in this app calls
 * it. The check means that if anything ever does, this function still says no
 * on `basic_text`, decided from the name alone without trusting availability;
 * the ask-count tests pin exactly that.
 *
 * Reading the name first costs nothing on any backend. Measured on Linux Mint,
 * Electron 34.5.8, `gnome_libsecret` keyring locked: six calls to
 * `getSelectedStorageBackend()` over thirty seconds raised no dialog, while the
 * first call to `isEncryptionAvailable()` raised one immediately (KYB-590).
 *
 * Off Linux the name is never asked at all. `getSelectedStorageBackend()` is a
 * Linux-only API and `isEncryptionAvailable()` is trustworthy on macOS and
 * Windows, so the platform guard is what keeps a Linux fix from becoming a macOS
 * crash on the path that restores a session.
 *
 * A name we cannot read is treated as **not weak**, and the decision falls
 * through to `isEncryptionAvailable()`. That direction is deliberate: refusing on
 * an unreadable name would take persistence away from every Linux user on the
 * strength of an API error, which is a worse failure than the one this function
 * exists to prevent.
 *
 * Unmemoised on purpose. The whole platform-and-backend matrix is testable here
 * without one process per case; `isCredentialStoreAvailable` above is the
 * memoised caller, and is tested for memoisation rather than for the matrix.
 */
export function credentialStoreCanProtect(
  safeStorage: SafeStorageLike,
  env: { platform: string } = process,
): boolean {
  let backend: string | null = null;
  if (env.platform === "linux") {
    try {
      backend = safeStorage.getSelectedStorageBackend();
    } catch {
      backend = null;
    }
  }
  return canProtectWith(backend, safeStorage);
}

/**
 * The decision itself, given a backend name already read: `null` off Linux,
 * or when the name could not be read. Shared by the unmemoised matrix above
 * and the memoised answer, so the two cannot disagree, and the memoised one can
 * read the name through `selectedStorageBackend` without asking it twice.
 */
function canProtectWith(
  backend: string | null,
  safeStorage: Pick<SafeStorageLike, "isEncryptionAvailable">,
): boolean {
  if (backend !== null && WEAK_BACKENDS.has(backend)) return false;
  return safeStorage.isEncryptionAvailable();
}

/**
 * Read an explicit `--password-store` from the command line.
 *
 * Recorded because it overrides Chromium's detection entirely. Without it the
 * measurements are ambiguous — a machine forced onto libsecret looks exactly
 * like one that chose libsecret on its own, and those are different facts.
 *
 * Both spellings are accepted because Chromium accepts both.
 */
export function readPasswordStoreOverride(argv: readonly string[]): string | null {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg.startsWith("--password-store=")) {
      const value = arg.slice("--password-store=".length);
      return value.length > 0 ? value : null;
    }
    if (arg === "--password-store") return argv[i + 1] ?? null;
  }
  return null;
}

/**
 * Build the reporter the main process calls.
 *
 * @remarks
 * Three things are deliberate here, and all three were learned on a Linux Mint
 * MATE box with a locked keyring.
 *
 * **It reports at most once.** `createWindow` runs again on macOS `activate`,
 * and a diagnostic that reprints every time a window opens stops reading as a
 * fact about the machine and starts reading as noise.
 *
 * **Construction asks nothing.** Only the call reaches the OS, so building the
 * reporter at module scope cannot trigger a keyring unlock before the app has
 * decided it is ready to survive one.
 *
 * **The questions are asked on a later tick than the call.** Asking is what
 * makes the OS unlock its keyring, and on Linux that can raise a system
 * password dialog and block the main process until it is answered — so the
 * call must not block inside the `ready-to-show` handler that made it, where
 * everything else queued on the main process would wait behind a dialog the
 * user may take a minute to answer. The scheduler is injectable so that is a
 * tested property rather than an assumption.
 *
 * What deferring does **not** buy is a painted window. That was the original
 * argument for it and it was wrong: measured on Linux Mint MATE with a locked
 * keyring, the window is still blank behind the prompt, because `show()` only
 * starts the presentation and that VM is on Chromium's software rasteriser, so
 * first paint takes far longer than a turn of the loop. Getting a painted frame
 * would need the renderer to signal back after its first paint — an IPC
 * round-trip for a diagnostic, to turn a blank rectangle into a white one.
 * Judged not worth it; the blank window behind an unlock prompt is accepted.
 * The case that mattered — a prompt with *no* window behind it, from
 * `whenReady` — is fixed by the call site, not by this deferral.
 */
export function createCredentialStorageReporter(
  safeStorage: SafeStorageLike,
  log: (line: string) => void = console.log,
  schedule: (task: () => void) => void = setImmediate,
  env: { platform: string; argv: readonly string[] } = process,
): () => void {
  let reported = false;
  return () => {
    // Latched before scheduling rather than inside the task: two calls in the
    // same tick must not queue two questions at the OS.
    if (reported) return;
    reported = true;
    schedule(() => {
      log(describeStorageDiagnostic(collectStorageDiagnostic(safeStorage, env)));
    });
  };
}

/**
 * The half of the report that can be gathered without opening the keyring.
 *
 * @remarks
 * Measured on Linux Mint, Electron 34.5.8, keyring locked: six calls to
 * `getSelectedStorageBackend()` over thirty seconds raised **no** dialog and
 * returned `gnome_libsecret` every time, while the first call to
 * `isEncryptionAvailable()` raised the unlock prompt immediately. The two
 * questions have different costs, and until KYB-590 they were asked together.
 *
 * That mattered once detection became lazy. The diagnostic is worth printing at
 * launch — knowing a machine chose `gnome_libsecret` rather than `kwallet6` is
 * the first thing anyone asks in support — but the availability question now
 * belongs at first credential use, where a prompt is something the user just
 * asked for. Splitting them keeps the line and drops its cost.
 *
 * It also means a user who never signs in and configures no MCP server is never
 * asked to unlock anything, which is the behaviour KYB-504's decision (a)
 * accepted the loss of and this reverses.
 */
export type StorageDiagnostic = {
  platform: string;
  /** Linux only. `null` off Linux, and `null` if the call failed. */
  backend: string | null;
  override: string | null;
};

export function collectStorageDiagnostic(
  safeStorage: Pick<SafeStorageLike, "getSelectedStorageBackend">,
  env: { platform: string; argv: readonly string[] } = process,
): StorageDiagnostic {
  let backend: string | null = null;
  if (env.platform === "linux") {
    try {
      backend = safeStorage.getSelectedStorageBackend();
    } catch {
      backend = null;
    }
  }
  return { platform: env.platform, backend, override: readPasswordStoreOverride(env.argv) };
}

/**
 * What `safeStorage` uses where the backend cannot be asked. Electron documents
 * one mechanism per platform here, with no alternative and no switch to choose
 * another, so naming it is stating the platform rather than guessing at the
 * machine. KYB-619.
 */
const PLATFORM_BACKENDS: Readonly<Record<string, string>> = {
  win32: "dpapi",
  darwin: "keychain",
};

/**
 * The startup line. Says plainly that availability was not asked, so nobody
 * reads its absence as a `false`.
 *
 * @remarks
 * Off Linux the backend is named but marked `(platform default, not queried)`,
 * because nothing was read from the machine to produce it. Every other value
 * on the line is either read or, like `encryptionAvailable=deferred`, says it
 * was not asked. Until KYB-619 Windows and macOS printed
 * `n/a (Linux-only API)` — measured on Windows 11 on 8 October 2026 — which is
 * true of the API but invites the reading "secrets are not protected here" on
 * a machine where DPAPI was sealing them. The Linux rendering is unchanged,
 * byte for byte: five distributions were measured against it.
 */
export function describeStorageDiagnostic(report: StorageDiagnostic): string {
  const platformBackend = PLATFORM_BACKENDS[report.platform];
  const backend =
    report.platform === "linux"
      ? (report.backend ?? "unknown")
      : platformBackend !== undefined
        ? `${platformBackend} (platform default, not queried)`
        : "n/a (Linux-only API)";
  return (
    `[storage] platform=${report.platform} backend=${backend} ` +
    `passwordStore=${report.override ?? "auto"} encryptionAvailable=deferred`
  );
}
