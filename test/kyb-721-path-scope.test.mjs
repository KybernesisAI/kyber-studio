import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import {
  ancestorIdentities,
  covers,
  fileIdentity,
  foldsCase,
  inNeverGrantable,
  isWithin,
  resolveAtCallTime,
  samePath,
  withIdentities,
  withinProtected,
} from "../src/main/pathScope.ts";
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

/**
 * A folder's 8.3 short form, from Windows itself (`Scripting.FileSystemObject`).
 *
 * The path goes in through an environment variable, so it is never quoted on
 * a command line. Through cmd's `for %I ... %~sI` it was: Node escaped the
 * inner quotes, cmd read them as part of a relative name, and the answer came
 * back as the current drive's root joined to the quoted path. The answer is
 * the path unchanged when the volume makes no short names.
 */
function shortForm(path) {
  return execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", "(New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:KYB721_SHORT_OF).ShortPath"],
    { encoding: "utf8", env: { ...process.env, KYB721_SHORT_OF: path } },
  ).trim();
}

test("KYB-721 I.4 (Windows runner): an 8.3 short name resolves to the long one and does not reach .ssh", { skip: onlyOnWindows }, (t) => {
  const { home, list } = windowsHome(t);
  const short = shortForm(home);
  // A malformed answer is this test's fault, not the product's: fail, saying what came back.
  assert.ok(win32.isAbsolute(short) && !short.includes('"') && existsSync(short), `Windows did not give a usable short form for ${home}: ${JSON.stringify(short)}`);
  if (short.toLowerCase() === home.toLowerCase()) {
    t.diagnostic(`KYB-721 native: win32 8.3: skipped, no short form for ${home}; 8.3 names are disabled on this volume`);
    return t.skip("8.3 names are disabled on this volume");
  }
  t.diagnostic(`KYB-721 native: win32 8.3: ran, short form ${short} for ${home}`);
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

// ---- B1: protected locations recognised by file identity, not only spelling ----------

/**
 * A fake identity lookup: each path in `table` (a spelling) has the identity
 * given; any other path has none. Fed through `ancestorIdentities`, as the app
 * feeds `fileIdentity`, so the ancestor walk is the real one.
 */
const fakeIds = (platform, table) =>
  ancestorIdentities((p) => {
    for (const [spelling, id] of Object.entries(table)) if (samePath(p, spelling, platform)) return id;
    return null;
  }, platform);

/** A second spelling `realpath` does not merge, per platform: a macOS firmlink, a Windows UNC path, a Linux bind mount. */
const ALIAS = {
  linux: (p) => posix.join("/mnt/bind", p),
  darwin: (p) => posix.join("/System/Volumes/Data", p),
  win32: (p) => `\\\\localhost\\C$${p.slice(2)}`,
};

for (const platform of PLATFORMS) {
  test(`KYB-721 B1: on ${platform}, .ssh and the configuration folder under a second spelling are recognised by identity`, () => {
    const { bases } = MACHINES[platform];
    const ssh = at(platform, ".ssh");
    const sshAlias = ALIAS[platform](ssh);
    const configAlias = ALIAS[platform](bases.userData);
    const ids = fakeIds(platform, { [ssh]: "d:1", [sshAlias]: "d:1", [bases.userData]: "d:2", [configAlias]: "d:2" });
    const list = withIdentities(listFor(platform), (p) => (samePath(p, ssh, platform) ? "d:1" : samePath(p, bases.userData, platform) ? "d:2" : null), platform);
    const root = dirGrant(MACHINES[platform].api.parse(sshAlias).root);
    const key = MACHINES[platform].api.join(sshAlias, "id_ed25519");
    const perms = MACHINES[platform].api.join(configAlias, "local-permissions.json");

    // Spelling alone misses both: the reason for the identity check.
    assert.equal(covers(root, key, list, platform), true, "precondition: the spelling check alone covers the aliased key");
    assert.equal(inNeverGrantable(perms, list, platform), false, "precondition: the spelling check alone misses the aliased configuration folder");

    assert.equal(covers(root, key, list, platform, ids), false, "a root grant reached .ssh by another spelling");
    assert.equal(inNeverGrantable(perms, list, platform, ids), true, "the configuration folder by another spelling is grantable");
    assert.equal(covers(root, perms, list, platform, ids), false);
    // A grant naming .ssh by the other spelling still names it.
    assert.equal(covers(dirGrant(sshAlias), key, list, platform, ids), true, "a grant naming the aliased .ssh does not cover it");
    assert.equal(withinProtected(sshAlias, list.find((p) => samePath(p.path, ssh, platform)), platform, ids), true);
    // Positive control: an ordinary file under the alias is still covered.
    assert.equal(covers(root, MACHINES[platform].api.join(ALIAS[platform](at(platform, "proj")), "a.txt"), list, platform, ids), true);
  });
}

test("KYB-721 B1: an entry with no identity (missing, or refused) is matched by spelling alone, and no lookup throws", () => {
  const list = withIdentities(listFor("linux"), () => null, "linux");
  assert.ok(list.every((p) => p.identity === undefined && p.anchor === undefined));
  const ids = ancestorIdentities(() => null, "linux");
  assert.equal(covers(dirGrant("/home/u"), "/home/u/.ssh/id", list, "linux", ids), false, "spelling check lost");
  assert.equal(covers(dirGrant("/home/u"), "/home/u/proj/a", list, "linux", ids), true);
  assert.deepEqual(ids.depths("/home/u/a/b", "d:1"), []);
});

test("KYB-721 B1: ancestorIdentities looks each path up once, so a walk pays one lookup per entry", () => {
  const seen = [];
  const ids = ancestorIdentities((p) => {
    seen.push(p);
    return `id:${p}`;
  }, "linux");
  assert.deepEqual(
    ["id:/", "id:/a", "id:/a/b", "id:/a/b/c", "id:/x"].map((id) => ids.depths("/a/b/c", id)),
    [[1], [2], [3], [4], []],
  );
  seen.length = 0;
  ids.depths("/a/b/c/d1", "id:/a");
  ids.depths("/a/b/c/d2", "id:/a");
  ids.depths("/a/b/c", "id:/a");
  ids.depths("/a/b/c/d1", "id:/a/b/c/d1");
  assert.deepEqual(seen, ["/a/b/c/d1", "/a/b/c/d2"], "an ancestor, or a path just asked about, was looked up again");
});

test("KYB-721 B1: ancestorIdentities stays correct past its bound on recently asked paths", () => {
  const seen = [];
  const ids = ancestorIdentities((p) => {
    seen.push(p);
    return `id:${p}`;
  }, "linux");
  for (let i = 0; i < 200; i++) assert.deepEqual(ids.depths(`/w/f${i}`, `id:/w/f${i}`), [3]);
  assert.deepEqual(ids.depths("/w/f0", "id:/w/f0"), [3], "an evicted path answered wrongly");
  assert.deepEqual(ids.depths("/w/f0", "id:/w"), [2]);
  assert.equal(seen.filter((p) => p === "/w").length, 1, "the folder was looked up again");
});

// ---- A protected location that does not exist yet, by a second spelling --------------

for (const platform of PLATFORMS) {
  test(`KYB-721 B1: on ${platform}, a protected location that does not exist yet is recognised under a second spelling through its nearest existing ancestor`, () => {
    const { api, bases } = MACHINES[platform];
    const home = bases.home;
    const homeAlias = ALIAS[platform](home);
    // Only the home folder exists: .aws and the configuration folder do not.
    const ids = fakeIds(platform, { [home]: "d:h", [homeAlias]: "d:h" });
    const list = withIdentities(listFor(platform), (p) => (samePath(p, home, platform) ? "d:h" : null), platform);
    const aws = list.find((p) => samePath(p.path, at(platform, ".aws"), platform));
    assert.deepEqual(aws.anchor, { identity: "d:h", rest: [".aws"] }, "the missing .aws is not anchored to the home folder");
    assert.equal(aws.identity, undefined);
    const root = dirGrant(api.parse(homeAlias).root);
    const config = api.join(homeAlias, ".aws", "config");
    const perms = api.join(ALIAS[platform](bases.userData), "local-permissions.json");

    // Spelling alone misses both.
    assert.equal(covers(root, config, list, platform), true, "precondition: the spelling check alone covers the aliased .aws/config");
    assert.equal(inNeverGrantable(perms, list, platform), false, "precondition: the spelling check alone misses the aliased configuration folder");

    assert.equal(covers(root, config, list, platform, ids), false, "a root grant reaches a .aws that does not exist yet by another spelling");
    assert.equal(withinProtected(api.join(homeAlias, ".aws"), aws, platform, ids), true);
    assert.equal(inNeverGrantable(perms, list, platform, ids), true, "the missing configuration folder by another spelling is grantable");
    // A grant naming the aliased .aws names it.
    assert.equal(covers(dirGrant(api.join(homeAlias, ".aws")), config, list, platform, ids), true);
    // Segments compare whole, with the platform's case rules.
    assert.equal(covers(root, api.join(homeAlias, ".awsx", "config"), list, platform, ids), true, ".awsx was taken for .aws");
    assert.equal(
      covers(root, api.join(homeAlias, ".AWS", "config"), list, platform, ids),
      !foldsCase(platform),
      foldsCase(platform) ? ".AWS reached .aws on a platform that folds case" : ".AWS was taken for .aws on Linux",
    );
    // Positive control: an ordinary new file under the alias is covered.
    assert.equal(covers(root, api.join(homeAlias, "proj", "new.txt"), list, platform, ids), true);
  });
}

test("KYB-721 B1: fileIdentity is device and inode, equal for two names of one folder, and null for a missing path", (t) => {
  const dir = scratch(t);
  mkdirSync(join(dir, "real"));
  linkDir(join(dir, "real"), join(dir, "alias"));
  assert.equal(fileIdentity(join(dir, "missing", "deeper")), null);
  assert.equal(fileIdentity(join(dir, "alias")), fileIdentity(join(dir, "real")));
  assert.notEqual(fileIdentity(dir), fileIdentity(join(dir, "real")));
});

/** The real protected list for a stand-in home, with real identities, as `protectedNow` builds it. */
function nativeList(home, userData) {
  return withIdentities(protectedPaths(process.platform, { home, appData: home, localAppData: home, userData }), fileIdentity, process.platform);
}

test("KYB-721 B1 (macOS runner): .ssh and the configuration folder reached through /System/Volumes/Data are caught", { skip: process.platform === "darwin" ? false : "needs macOS: /System/Volumes/Data is a firmlink there" }, (t) => {
  const home = realpathSync.native(mkdtempSync(join(homedir(), ".kyb-721-firmlink-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const userData = join(home, "cfg");
  mkdirSync(join(home, ".ssh"));
  mkdirSync(userData);
  writeFileSync(join(home, ".ssh", "id_ed25519"), "key");
  writeFileSync(join(userData, "local-permissions.json"), "{}");
  const data = join("/System/Volumes/Data", home);
  if (!existsSync(join(data, ".ssh", "id_ed25519"))) {
    t.diagnostic(`KYB-721 native: darwin firmlink: skipped, ${data} does not expose the stand-in home folder`);
    return t.skip("the Data volume does not expose this home folder");
  }
  const list = nativeList(home, userData);
  const ids = ancestorIdentities(fileIdentity, "darwin");
  const key = resolveAtCallTime(join(data, ".ssh", "id_ed25519"));
  const perms = resolveAtCallTime(join(data, "cfg", "local-permissions.json"));
  const kept = key.startsWith("/System/Volumes/Data/");
  t.diagnostic(
    `KYB-721 native: darwin firmlink: realpathSync.native ${kept ? "kept" : "did not keep"} the /System/Volumes/Data spelling (${key}), so identity was ${kept ? "needed" : "not needed"}`,
  );
  assert.equal(covers(dirGrant("/"), key, list, "darwin", ids), false, `a root grant reached ${key}`);
  assert.equal(inNeverGrantable(perms, list, "darwin", ids), true, `${perms} is grantable`);
});

test("KYB-721 B1 (Windows runner): .ssh and the configuration folder reached through \\\\localhost\\C$ are caught", { skip: onlyOnWindows }, (t) => {
  const { home } = windowsHome(t);
  const userData = join(home, "cfg");
  mkdirSync(userData);
  writeFileSync(join(userData, "local-permissions.json"), "{}");
  const unc = `\\\\localhost\\${home[0]}$${home.slice(2)}`;
  if (!existsSync(unc)) {
    t.diagnostic(`KYB-721 native: win32 UNC: skipped, the administrative share ${unc} is not reachable`);
    return t.skip("the administrative share is not reachable on this runner");
  }
  const list = nativeList(home, userData);
  const ids = ancestorIdentities(fileIdentity, "win32");
  const key = resolveAtCallTime(join(unc, ".ssh", "id_ed25519"));
  const perms = resolveAtCallTime(join(unc, "cfg", "local-permissions.json"));
  const kept = key.startsWith("\\\\");
  t.diagnostic(
    `KYB-721 native: win32 UNC: the administrative share was reachable and the test ran; realpathSync.native ${kept ? "kept" : "did not keep"} the UNC spelling (${key}), so identity was ${kept ? "needed" : "not needed"}`,
  );
  assert.equal(covers(dirGrant(win32.parse(key).root), key, list, "win32", ids), false, `a root grant reached ${key}`);
  assert.equal(inNeverGrantable(perms, list, "win32", ids), true, `${perms} is grantable`);
});

// ---- resolveAtCallTime: a dangling relative link is read from its real folder --------

test("KYB-721: a dangling relative link inside a folder reached through another link resolves where the operating system writes", (t) => {
  if (process.platform === "win32") return t.skip("a file symlink needs a privilege the Windows runner does not grant");
  const dir = scratch(t);
  mkdirSync(join(dir, "D"));
  mkdirSync(join(dir, "E", "inner"), { recursive: true });
  symlinkSync(join(dir, "E", "inner"), join(dir, "D", "link"), "dir");
  symlinkSync(join("..", "landed.txt"), join(dir, "E", "inner", "dangling"));
  const resolved = resolveAtCallTime(join(dir, "D", "link", "dangling"));
  assert.equal(resolved, join(dir, "E", "landed.txt"), "resolved against the spelling, not the real folder");
  // Where the operating system actually writes through it.
  writeFileSync(join(dir, "D", "link", "dangling"), "x");
  assert.equal(existsSync(join(dir, "E", "landed.txt")), true);
  assert.equal(existsSync(join(dir, "D", "landed.txt")), false);
});

test("KYB-721 B2: resolveAtCallTime throws a refusal from realpath instead of resolving by spelling below it", (t) => {
  const dir = scratch(t);
  mkdirSync(join(dir, "Documents"));
  const real = realpathSync.native;
  t.mock.method(realpathSync, "native", (p, ...rest) => {
    if (String(p).startsWith(join(dir, "Documents"))) throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
    return real(p, ...rest);
  });
  assert.throws(() => resolveAtCallTime(join(dir, "Documents", "a.txt")), { code: "EPERM" });
  assert.equal(resolveAtCallTime(join(dir, "other.txt")), join(dir, "other.txt"), "positive control");
});
