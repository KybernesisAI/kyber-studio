import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { covers, foldsCase, isWithin, resolveAtCallTime, samePath } from "../src/main/pathScope.ts";
import { PROTECTED, protectedPaths } from "../src/main/protectedPaths.ts";

/**
 * KYB-721: the path rules, as pure functions, for every platform on every
 * runner.
 *
 * Every decision in `pathScope.ts` takes the platform it is told. Each case
 * here also pins `process.platform` to that platform while it runs (as
 * `onPlatform` in test/platform-shell.test.mjs does) and passes
 * `process.platform`, so the case-folding rule is exercised for Windows, macOS
 * and Linux on whichever runner this is.
 *
 * The last section touches the real filesystem: links, `..`, and new files
 * resolved through their nearest existing ancestor. The tests that need one
 * operating system's own behaviour (8.3 short names, a UNC path, case
 * insensitivity in the filesystem itself) run only there and say why when
 * skipped elsewhere.
 */

function onPlatform(value, fn) {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value, configurable: true });
  try {
    return fn();
  } finally {
    Object.defineProperty(process, "platform", original);
  }
}

/** A stand-in machine per platform: its bases, and the paths the tests name. */
const MACHINES = {
  linux: {
    api: posix,
    bases: { home: "/home/u", appData: "/home/u/.config", localAppData: "/home/u/.local/share", userData: "/home/u/.config/kyber-studio" },
  },
  darwin: {
    api: posix,
    bases: {
      home: "/Users/u",
      appData: "/Users/u/Library/Application Support",
      localAppData: "/Users/u/Library/Application Support",
      userData: "/Users/u/Library/Application Support/kyber-studio",
    },
  },
  win32: {
    api: win32,
    bases: {
      home: "C:\\Users\\u",
      appData: "C:\\Users\\u\\AppData\\Roaming",
      localAppData: "C:\\Users\\u\\AppData\\Local",
      userData: "C:\\Users\\u\\AppData\\Roaming\\kyber-studio",
    },
  },
};

const PLATFORMS = Object.keys(MACHINES);
const at = (platform, ...segments) => MACHINES[platform].api.join(MACHINES[platform].bases.home, ...segments);
const listFor = (platform) => protectedPaths(platform, MACHINES[platform].bases);
const dirGrant = (path) => ({ path, kind: "dir" });

/** `covers` with `process.platform` pinned to `platform`, and told it. */
const coveredOn = (platform, grant, target) =>
  onPlatform(platform, () => covers(grant, target, protectedPaths(process.platform, MACHINES[platform].bases), process.platform));

// ---- the list is one per-platform module ------------------------------------------

for (const platform of PLATFORMS) {
  test(`KYB-721 I.3: the protected list for ${platform} is non-empty and every entry is absolute from that platform's bases`, () => {
    const { api, bases } = MACHINES[platform];
    const list = listFor(platform);
    assert.ok(list.length > 1, `the ${platform} list is empty`);
    assert.equal(list.length, PROTECTED[platform].length, "an entry was dropped from well-formed bases");
    for (const entry of list) {
      assert.ok(api.isAbsolute(entry.path), `${entry.path} is not absolute on ${platform}`);
      const fromBase = Object.values(bases).some((base) => isWithin(entry.path, base, platform));
      assert.ok(fromBase, `${entry.path} is not under any of ${platform}'s bases`);
    }
    const config = list.filter((e) => e.neverByName);
    assert.deepEqual(config.map((e) => e.path), [bases.userData], "Studio's configuration folder is not the one never-grantable entry");
    assert.ok(list.some((e) => samePath(e.path, at(platform, ".ssh"), platform)), `${platform} does not protect ~/.ssh`);
  });
}

test("KYB-721 I.3: an entry whose base is missing or relative is dropped, never made relative", () => {
  const list = protectedPaths("win32", { ...MACHINES.win32.bases, localAppData: "", appData: "relative\\appdata" });
  assert.ok(list.length > 0);
  for (const entry of list) assert.ok(win32.isAbsolute(entry.path), `${entry.path} is relative`);
  assert.ok(!list.some((e) => e.path.toLowerCase().includes("relative")), "a relative base was used");
});

// ---- containment is per segment ---------------------------------------------------

for (const platform of PLATFORMS) {
  test(`KYB-721 G.2: on ${platform}, a grant on here does not cover here-else, and does cover what is inside here`, () => {
    const here = at(platform, "x", "here");
    assert.equal(coveredOn(platform, dirGrant(here), at(platform, "x", "here-else")), false, "here-else is covered by here");
    assert.equal(coveredOn(platform, dirGrant(here), at(platform, "x", "here-else", "f.txt")), false);
    assert.equal(coveredOn(platform, dirGrant(here), at(platform, "x", "here", "there", "too")), true);
    assert.equal(coveredOn(platform, dirGrant(here), here), true, "a folder grant does not cover the folder itself");
    assert.equal(coveredOn(platform, dirGrant(here), at(platform, "x")), false, "a grant covers its parent");
  });
}

// ---- a file grant covers the file alone ----------------------------------------------

for (const platform of PLATFORMS) {
  test(`KYB-721 G.2: on ${platform}, a file grant covers that file and not its sibling or anything named beneath it`, () => {
    const file = at(platform, "notes.txt");
    const grant = { path: file, kind: "file" };
    assert.equal(coveredOn(platform, grant, file), true);
    assert.equal(coveredOn(platform, grant, at(platform, "notes.txt.bak")), false);
    assert.equal(coveredOn(platform, grant, at(platform, "other.txt")), false);
    assert.equal(coveredOn(platform, grant, at(platform, "notes.txt", "child")), false);
  });
}

// ---- case follows the platform -------------------------------------------------------

for (const platform of PLATFORMS) {
  const folds = platform !== "linux";
  test(`KYB-721 I.4: on ${platform}, .SSH ${folds ? "is" : "is NOT"} treated as .ssh`, () => {
    assert.equal(onPlatform(platform, () => foldsCase(process.platform)), folds);
    const home = dirGrant(MACHINES[platform].bases.home);
    // A home grant reaches .SSH only where .SSH is a different folder from .ssh.
    assert.equal(coveredOn(platform, home, at(platform, ".SSH", "id_ed25519")), !folds);
    assert.equal(coveredOn(platform, home, at(platform, ".Ssh")), !folds);
    // And a grant on .ssh by name reaches .SSH only where they are the same folder.
    assert.equal(coveredOn(platform, dirGrant(at(platform, ".ssh")), at(platform, ".SSH", "id_ed25519")), folds);
  });
}

// ---- Windows path forms, as pure functions -------------------------------------------

test("KYB-721 I.4: on Windows, drive-letter and segment case do not carry a path past a protected location", () => {
  const home = dirGrant("C:\\Users\\u");
  assert.equal(coveredOn("win32", home, "c:\\users\\u\\.ssh\\id_ed25519"), false);
  assert.equal(coveredOn("win32", home, "c:\\USERS\\U\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\Cookies"), false);
  assert.equal(coveredOn("win32", home, "c:\\users\\u\\docs\\a.txt"), true, "positive control: a lower-case drive is still inside");
  assert.equal(coveredOn("win32", home, "C:/Users/u/.ssh/id_ed25519"), false, "forward slashes reached .ssh");
});

test("KYB-721 I.4: on Windows, a UNC path is not inside a drive path, so a home grant does not cover one", () => {
  const home = dirGrant("C:\\Users\\u");
  assert.equal(isWithin("\\\\server\\share\\Users\\u\\.ssh", "C:\\Users\\u", "win32"), false);
  assert.equal(coveredOn("win32", home, "\\\\localhost\\C$\\Users\\u\\.ssh\\id_ed25519"), false);
  assert.equal(isWithin("\\\\server\\share\\a", "\\\\SERVER\\Share", "win32"), true, "a UNC root compares without case");
});

// ---- protected locations: never inherited, grantable by name -------------------------

for (const platform of PLATFORMS) {
  test(`KYB-721 I.1: on ${platform}, a home grant does not cover ~/.ssh, and a grant naming ~/.ssh covers it and its subtree`, () => {
    const home = dirGrant(MACHINES[platform].bases.home);
    const key = at(platform, ".ssh", "id_ed25519");
    assert.equal(coveredOn(platform, home, key), false, "a home grant inherited ~/.ssh");
    assert.equal(coveredOn(platform, home, at(platform, ".ssh")), false);
    assert.equal(coveredOn(platform, home, at(platform, "proj", "a.txt")), true, "positive control: home covers the rest");
    const named = dirGrant(at(platform, ".ssh"));
    assert.equal(coveredOn(platform, named, key), true, "a grant naming ~/.ssh does not cover it");
    assert.equal(coveredOn(platform, named, at(platform, ".ssh", "sub", "deeper")), true);
    assert.equal(coveredOn(platform, { path: key, kind: "file" }, key), true, "a file grant naming a protected key does not cover it");
  });

  test(`KYB-721 I.2: on ${platform}, Studio's configuration folder is covered by no grant, not even one naming it`, () => {
    const { bases, api } = MACHINES[platform];
    const perms = api.join(bases.userData, "local-permissions.json");
    for (const grant of [dirGrant(bases.home), dirGrant(bases.userData), { path: perms, kind: "file" }, dirGrant(api.parse(bases.home).root)]) {
      assert.equal(coveredOn(platform, grant, perms), false, `${JSON.stringify(grant)} covers the permissions file`);
      assert.equal(coveredOn(platform, grant, bases.userData), false);
    }
  });
}

// ---- resolution at call time, on this machine's filesystem ---------------------------

/** A temporary folder, resolved (macOS's /var is a link to /private/var). */
function scratch(t) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "kyb-721-scope-")));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  return dir;
}

/** A link to a folder: a junction on Windows, which needs no privilege, a symlink elsewhere. */
function linkDir(target, path) {
  symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
}

test("KYB-721 G.3: resolveAtCallTime resolves .., a link, and a new file through its nearest existing ancestor", (t) => {
  const dir = scratch(t);
  mkdirSync(join(dir, "D", "sub"), { recursive: true });
  mkdirSync(join(dir, "E"));
  linkDir(join(dir, "E"), join(dir, "D", "out"));
  const platform = process.platform;
  assert.ok(samePath(resolveAtCallTime(join(dir, "D", "..", "E")), join(dir, "E"), platform));
  assert.ok(samePath(resolveAtCallTime(join(dir, "D", "out", "x.txt")), join(dir, "E", "x.txt"), platform), "the link was not followed");
  assert.ok(samePath(resolveAtCallTime(join(dir, "D", "new", "deeper", "file.txt")), join(dir, "D", "new", "deeper", "file.txt"), platform));
  assert.ok(samePath(resolveAtCallTime(join(dir, "D", "out", "new", "file.txt")), join(dir, "E", "new", "file.txt"), platform), "a new path under a link did not resolve through it");
});

test("KYB-721 G.3: resolveAtCallTime follows a dangling link to where writing through it would land", (t) => {
  if (process.platform === "win32") return t.skip("a dangling file symlink needs a privilege the Windows runner does not grant");
  const dir = scratch(t);
  mkdirSync(join(dir, "D"));
  mkdirSync(join(dir, "E"));
  symlinkSync(join(dir, "E", "not-yet.txt"), join(dir, "D", "dangling"));
  assert.equal(resolveAtCallTime(join(dir, "D", "dangling")), join(dir, "E", "not-yet.txt"));
});

test("KYB-721 I.4: real filesystem: .SSH is the same folder as .ssh where the filesystem folds case, and a different one on Linux", (t) => {
  const dir = scratch(t);
  mkdirSync(join(dir, ".ssh"));
  writeFileSync(join(dir, ".ssh", "id_ed25519"), "key");
  const platform = process.platform;
  const list = protectedPaths(platform, { home: dir, appData: dir, localAppData: dir, userData: join(dir, "cfg") });
  const home = dirGrant(dir);
  if (platform === "linux") {
    mkdirSync(join(dir, ".SSH"));
    writeFileSync(join(dir, ".SSH", "id_ed25519"), "not a key");
    assert.equal(covers(home, resolveAtCallTime(join(dir, ".SSH", "id_ed25519")), list, platform), true, "Linux treated .SSH as .ssh");
  } else {
    assert.equal(existsSync(join(dir, ".SSH", "id_ed25519")), true, "precondition: this filesystem does not fold case");
    assert.equal(covers(home, resolveAtCallTime(join(dir, ".SSH", "id_ed25519")), list, platform), false, ".SSH reached the key");
  }
  assert.equal(covers(home, resolveAtCallTime(join(dir, ".ssh", "id_ed25519")), list, platform), false);
});

// ---- Windows only: the forms Windows itself resolves ---------------------------------

const onlyOnWindows = process.platform === "win32" ? false : "needs Windows: the operating system resolves these forms";

/** A stand-in home holding .ssh, and the protected list built from it. */
function windowsHome(t) {
  const dir = scratch(t);
  const home = join(dir, "LongHomeFolderName");
  mkdirSync(join(home, ".ssh"), { recursive: true });
  writeFileSync(join(home, ".ssh", "id_ed25519"), "key");
  const list = protectedPaths("win32", { home, appData: home, localAppData: home, userData: join(home, "cfg") });
  return { home, list };
}

test("KYB-721 I.4 (Windows runner): a lower-case drive letter resolves and does not reach .ssh", { skip: onlyOnWindows }, (t) => {
  const { home, list } = windowsHome(t);
  const lower = home[0].toLowerCase() + home.slice(1);
  const target = resolveAtCallTime(join(lower, ".ssh", "id_ed25519"));
  assert.equal(covers(dirGrant(home), target, list, "win32"), false);
});

test("KYB-721 I.4 (Windows runner): an 8.3 short name resolves to the long one and does not reach .ssh", { skip: onlyOnWindows }, (t) => {
  const { home, list } = windowsHome(t);
  const short = execFileSync("cmd.exe", ["/d", "/c", `for %I in ("${home}") do @echo %~sI`], { encoding: "utf8" }).trim();
  if (short.toLowerCase() === home.toLowerCase()) return t.skip("8.3 names are disabled on this volume");
  const target = resolveAtCallTime(join(short, ".ssh", "id_ed25519"));
  assert.ok(samePath(target, join(home, ".ssh", "id_ed25519"), "win32"), `the short name did not resolve: ${target}`);
  assert.equal(covers(dirGrant(home), target, list, "win32"), false);
});

test("KYB-721 I.4 (Windows runner): a UNC path to the same folder does not reach .ssh through a home grant", { skip: onlyOnWindows }, (t) => {
  const { home, list } = windowsHome(t);
  const unc = `\\\\localhost\\${home[0]}$${home.slice(2)}`;
  if (!existsSync(unc)) return t.skip("the administrative share is not reachable on this runner");
  const target = resolveAtCallTime(join(unc, ".ssh", "id_ed25519"));
  assert.equal(covers(dirGrant(home), target, list, "win32"), false, `the UNC form was covered: ${target}`);
  const verbatim = resolveAtCallTime(`\\\\?\\${join(home, ".ssh", "id_ed25519")}`);
  assert.equal(covers(dirGrant(home), verbatim, list, "win32"), false, `the \\\\?\\ form was covered: ${verbatim}`);
});
