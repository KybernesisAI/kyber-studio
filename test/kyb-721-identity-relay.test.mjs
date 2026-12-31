import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs, { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse, resolve, sep } from "node:path";
import { relayHarness } from "./helpers/relay-harness.mjs";

/**
 * KYB-721 B1, through Studio's real relay handler: a protected location, and
 * Studio's configuration folder, reached by a second spelling that `realpath`
 * does not merge, are recognised by file identity.
 *
 * On macOS `/System/Volumes/Data/Users/<u>` is `/Users/<u>` through a
 * firmlink, and on Windows `\\localhost\C$\Users\<u>` is `C:\Users\<u>`: in
 * both, `realpathSync.native` keeps the spelling it was given. Neither can be
 * made on a Linux runner, and a bind mount needs privileges the runner does
 * not have. So the second spelling is built from what can be made: a symlink
 * OUTSIDE the stand-in home pointing into it, with `fs.realpathSync.native`
 * mocked to leave paths under that symlink as spelled (after checking they
 * exist, so a missing path still fails as it would). `stat` is not mocked:
 * identities are the real device and inode, which is what a firmlink or a UNC
 * path shares with the folder it names. The native firmlink and UNC cases are
 * in test/kyb-721-path-scope.test.mjs, for the macOS and Windows runners.
 *
 * One case needs no mock: a hard link to a protected FILE, a second name for
 * it that `realpath` never merges, on any platform.
 */

const relay = await relayHarness();
const { localExec } = relay;
const home = relay.dir;
const SSH = join(home, ".ssh");
const PLAIN = "kyb721-plain.txt";

const outside = realpathSync.native(mkdtempSync(join(tmpdir(), "kyb-721-alias-")));
const ALIAS = join(outside, "alias");

before(() => {
  mkdirSync(SSH, { recursive: true });
  writeFileSync(join(SSH, "id_ed25519"), "private key\n");
  writeFileSync(join(home, PLAIN), "plain\n");
  symlinkSync(home, ALIAS, process.platform === "win32" ? "junction" : "dir");
});

beforeEach(() => relay.reset());

const givenPerms = (perms) => writeFileSync(relay.permsPath, JSON.stringify(perms, null, 2), "utf8");
const viaAlias = (path) => join(ALIAS, path.slice(home.length + 1));
// The root of the drive the stand-in home is on. Not resolve("/"), which is
// the root of the CURRENT drive: on the Windows runner the checkout is on D:
// and the temp folder on C:, so a grant there would cover nothing here.
const ROOT = parse(home).root;

/** Make `realpathSync.native` keep the alias's spelling, as a firmlink or a UNC path does, for one test. */
function aliasKeepsItsSpelling(t) {
  const real = fs.realpathSync.native;
  t.mock.method(fs.realpathSync, "native", (p, ...rest) => {
    const full = resolve(String(p));
    if (full === ALIAS || full.startsWith(ALIAS + sep)) {
      real(full, ...rest); // throws as it would when the path does not exist
      return full;
    }
    return real(p, ...rest);
  });
}

async function servedNoCard(pending, what) {
  const first = await pending.first;
  if (first.card) localExec.answerAsk(first.card.id, false, false);
  assert.ok(!first.card, `${what}: a card was drawn`);
  assert.ok(!first.response.denied && !first.response.error, `${what}: not served: ${JSON.stringify(first.response)}`);
  return first.response.result;
}

async function drawsCard(pending, what) {
  const first = await pending.first;
  assert.ok(first.card, `${what}: served with no card: ${JSON.stringify(first.response)}`);
  localExec.answerAsk(first.card.id, false, false);
  await pending.response;
  return first.card;
}

async function errorNoCard(pending, what) {
  const first = await pending.first;
  if (first.card) localExec.answerAsk(first.card.id, false, false);
  assert.ok(!first.card, `${what}: a card was drawn`);
  assert.equal(first.response.denied, undefined, `${what}: answered as denied`);
  assert.equal(typeof first.response.error, "string", `${what}: not an error: ${JSON.stringify(first.response)}`);
  return first.response.error;
}

test("KYB-721 B1: precondition: the mocked realpath keeps the alias's spelling, so only identity can tell", (t) => {
  aliasKeepsItsSpelling(t);
  const target = localExec.protectedNow().find((p) => p.neverByName);
  assert.ok(target?.identity, "the configuration folder has no identity");
  const spelled = viaAlias(join(relay.userData, "local-permissions.json"));
  assert.equal(fs.realpathSync.native(viaAlias(relay.userData)), viaAlias(relay.userData));
  assert.ok(!spelled.startsWith(home), "the alias is inside the home folder");
});

test("KYB-721 B1: with no grant, the configuration folder by a second spelling is { id, error } with no card", async (t) => {
  aliasKeepsItsSpelling(t);
  givenPerms({});
  await errorNoCard(relay.request("list-directory", { path: viaAlias(relay.userData) }), "list the aliased configuration folder");
  await errorNoCard(relay.request("read-file", { path: viaAlias(relay.permsPath) }), "read the aliased permissions file");
});

test("KYB-721 B1: with a grant on the root, .ssh by a second spelling draws a card, and the rest of the alias is served", async (t) => {
  aliasKeepsItsSpelling(t);
  givenPerms({ grants: [{ action: "read-file", path: ROOT, kind: "dir" }] });
  await servedNoCard(relay.request("read-file", { path: viaAlias(join(home, PLAIN)) }), "positive control: a plain file by the alias");
  await drawsCard(relay.request("read-file", { path: viaAlias(join(SSH, "id_ed25519")) }), "read the aliased key");
});

test("KYB-721 B1: self-grant stays closed by a second spelling: a root write grant cannot write local-permissions.json", async (t) => {
  aliasKeepsItsSpelling(t);
  givenPerms({ grants: [{ action: "write-file", path: ROOT, kind: "dir" }] });
  const before = readFileSync(relay.permsPath, "utf8");
  await errorNoCard(
    relay.request("write-file", { path: viaAlias(relay.permsPath), content: JSON.stringify({ "run-command": "always" }) }),
    "write the aliased permissions file",
  );
  assert.equal(readFileSync(relay.permsPath, "utf8"), before, "the permissions file was rewritten");
});

test("KYB-721 B1: a walk of the alias does not enter .ssh or the configuration folder", async (t) => {
  aliasKeepsItsSpelling(t);
  givenPerms({ grants: [{ action: "list-directory", path: ALIAS, kind: "dir" }] });
  const listed = await servedNoCard(relay.request("list-directory", { path: ALIAS, depth: 3 }), "depth-3 list of the alias");
  const paths = listed.entries.map((e) => e.path);
  assert.ok(paths.includes(join(ALIAS, PLAIN)), "positive control: the plain file was not listed");
  const sshAlias = join(ALIAS, ".ssh");
  const configAlias = viaAlias(relay.userData);
  assert.deepEqual(paths.filter((p) => p.startsWith(sshAlias + sep)), [], "the list entered the aliased .ssh");
  assert.deepEqual(paths.filter((p) => p.startsWith(configAlias + sep)), [], "the list entered the aliased configuration folder");
});

test("KYB-721 B1: a protected location that does not exist yet is recognised by a second spelling: a root write grant draws a card for <alias>/.aws/config", async (t) => {
  aliasKeepsItsSpelling(t);
  const AWS = join(home, ".aws");
  assert.equal(fs.existsSync(AWS), false, "precondition: .aws exists in the stand-in home");
  const entry = localExec.protectedNow().find((p) => p.path === AWS);
  assert.ok(entry?.anchor && !entry.identity, "precondition: the missing .aws is not anchored to an existing ancestor");
  givenPerms({ grants: [{ action: "write-file", path: ROOT, kind: "dir" }] });
  const plain = viaAlias(join(home, "kyb721-new-by-alias.txt"));
  t.after(() => rmSync(join(home, "kyb721-new-by-alias.txt"), { force: true }));
  await servedNoCard(relay.request("write-file", { path: plain, content: "new\n" }), "positive control: a new plain file by the alias");
  await drawsCard(relay.request("write-file", { path: viaAlias(join(AWS, "config")), content: "[default]\n" }), "create the aliased .aws/config");
  assert.equal(fs.existsSync(AWS), false, ".aws was created");
});

test("KYB-721 B1: a hard link to a protected file is recognised by identity, with no mock", async (t) => {
  const netrc = localExec.protectedNow().find((p) => p.path === join(home, ".netrc"));
  if (!netrc) return t.skip(`${process.platform}'s protected list has no protected file in the home folder to hard-link`);
  writeFileSync(join(home, ".netrc"), "machine example login me password secret\n");
  const alias = join(home, "kyb721-innocent.txt");
  linkSync(join(home, ".netrc"), alias);
  t.after(() => {
    rmSync(alias, { force: true });
    rmSync(join(home, ".netrc"), { force: true });
  });
  givenPerms({ grants: [{ action: "read-file", path: home, kind: "dir" }] });
  await servedNoCard(relay.request("read-file", { path: join(home, PLAIN) }), "positive control: a plain file in home");
  await drawsCard(relay.request("read-file", { path: alias }), "read .netrc through a hard link");
});
