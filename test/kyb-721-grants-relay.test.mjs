import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { relayHarness } from "./helpers/relay-harness.mjs";

/**
 * KYB-721, lanes G and I, through Studio's real relay handler.
 *
 * Each request goes in on the poll, as the control plane sends it, and what
 * comes back is a card on the window or a body posted to
 * `/api/local-exec/responses` (see test/helpers/relay-harness.mjs). Grants are
 * made the way a person makes them, by answering a card with Always allow,
 * unless a test is about what is already in the file.
 *
 * The harness's `app.getPath` answers `relay.dir` for "home" and
 * `relay.userData` (a folder inside it) for "userData", so `relay.dir` stands
 * in for the home folder, `relay.dir/.ssh` is protected on every platform, and
 * the configuration folder is inside the home folder as it is on a real
 * machine.
 */

const relay = await relayHarness({ ipc: true });
const { localExec } = relay;
const home = relay.dir;
const SSH = join(home, ".ssh");
const KEY = join(SSH, "id_ed25519");
const OUTSIDE = join(home, "kyb721-outside");
const MARKER = "KYB721_MARKER";

before(() => {
  mkdirSync(SSH, { recursive: true });
  writeFileSync(KEY, `${MARKER} private key\n`);
  mkdirSync(join(SSH, "sub"), { recursive: true });
  writeFileSync(join(SSH, "sub", "deeper.txt"), "deeper\n");
  mkdirSync(OUTSIDE, { recursive: true });
  writeFileSync(join(OUTSIDE, "o.txt"), `${MARKER} outside\n`);
});

let seq = 0;
/** A fresh folder in the stand-in home for one test, so tests share nothing on disk. */
function fresh(name = "d") {
  seq += 1;
  const dir = join(home, `kyb721-${seq}-${name}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

beforeEach(() => relay.reset());

const givenPerms = (perms) => writeFileSync(relay.permsPath, JSON.stringify(perms, null, 2), "utf8");
const storedGrants = () => relay.grants().grants ?? [];

/** Whether `path` is strictly inside `dir`. */
const inside = (path, dir) => path.startsWith(dir + sep);

/** A link to a folder: a junction on Windows, which needs no privilege. */
const linkDir = (target, path) => symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");

/** The request is served with no card; answers whatever card appeared, so nothing is left open. */
async function servedNoCard(pending, what) {
  const first = await pending.first;
  if (first.card) localExec.answerAsk(first.card.id, false, false);
  assert.ok(!first.card, `${what}: a card was drawn`);
  assert.ok(!first.response.denied && !first.response.error, `${what}: not served: ${JSON.stringify(first.response)}`);
  return first.response.result;
}

/** The request draws a card; it is refused once, unremembered, and the card is returned. */
async function drawsCard(pending, what) {
  const first = await pending.first;
  assert.ok(first.card, `${what}: served with no card: ${JSON.stringify(first.response)}`);
  localExec.answerAsk(first.card.id, false, false);
  assert.deepEqual(await pending.response, { id: pending.id, denied: true });
  return first.card;
}

/** The request draws a card, answered Always allow; the response is returned. */
async function alwaysAllow(pending, what) {
  const first = await pending.first;
  assert.ok(first.card, `${what}: no card was drawn: ${JSON.stringify(first.response)}`);
  localExec.answerAsk(first.card.id, true, true);
  const response = await pending.response;
  assert.ok(!response.denied && !response.error, `${what}: not served after Always allow: ${JSON.stringify(response)}`);
  return { card: first.card, response };
}

/** Answered as an error with no card and not `denied`. */
async function errorNoCard(pending, what) {
  const first = await pending.first;
  if (first.card) localExec.answerAsk(first.card.id, false, false);
  assert.ok(!first.card, `${what}: a card was drawn`);
  assert.equal(first.response.denied, undefined, `${what}: answered as denied`);
  assert.equal(typeof first.response.error, "string", `${what}: not an error: ${JSON.stringify(first.response)}`);
  assert.deepEqual(Object.keys(first.response).sort(), ["error", "id"]);
  return first.response.error;
}

// ---- Lane G ----------------------------------------------------------------------

test("KYB-721 AC: a grant records its target: D/sub is served with no card, a sibling of D draws one", async () => {
  const D = fresh("D");
  mkdirSync(join(D, "sub"));
  const sibling = fresh("sibling");
  await alwaysAllow(relay.request("list-directory", { path: D }), "list D");
  assert.deepEqual(storedGrants(), [{ action: "list-directory", path: D, kind: "dir" }]);
  assert.notEqual(relay.grants()["list-directory"], "always", "an effect-wide always was stored");
  await servedNoCard(relay.request("list-directory", { path: join(D, "sub") }), "list D/sub");
  await drawsCard(relay.request("list-directory", { path: sibling }), "list a sibling of D");
});

test("KYB-721 AC: containment is per segment: with /x/here granted, /x/here-else draws a card", async () => {
  const x = fresh("x");
  mkdirSync(join(x, "here"));
  mkdirSync(join(x, "here-else"));
  await alwaysAllow(relay.request("list-directory", { path: join(x, "here") }), "list here");
  await drawsCard(relay.request("list-directory", { path: join(x, "here-else") }), "list here-else");
});

test("KYB-721 AC: containment resolves at call time: a link made inside D after the grant, and D/../E, each draw a card", async () => {
  const D = fresh("D");
  const E = fresh("E");
  writeFileSync(join(E, "e.txt"), "e\n");
  await alwaysAllow(relay.request("list-directory", { path: D }), "list D");
  linkDir(E, join(D, "late-link"));
  await drawsCard(relay.request("list-directory", { path: join(D, "late-link") }), "list through a link made after the grant");
  await drawsCard(relay.request("list-directory", { path: join(D, "..", E.split(/[\\/]/).pop()) }), "list D/../E");
});

test("KYB-721 AC: a walk stays inside the grant: a depth-3 list and a search do not enter a link out of D or a protected folder inside D", async (t) => {
  // D is the stand-in home: the one folder here with a protected folder inside it.
  const D = home;
  const away = realpathSync.native(mkdtempSync(join(tmpdir(), "kyb-721-away-")));
  t.after(() => rmSync(away, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  mkdirSync(join(away, "deep"));
  writeFileSync(join(away, "deep", "away.txt"), `${MARKER} away\n`);
  const project = fresh("proj");
  writeFileSync(join(project, "p.txt"), `${MARKER} in the project\n`);
  const link = join(project, "link-out");
  linkDir(away, link);
  givenPerms({
    grants: [
      { action: "list-directory", path: D, kind: "dir" },
      { action: "read-file", path: D, kind: "dir" },
    ],
  });
  const listed = await servedNoCard(relay.request("list-directory", { path: D, depth: 3 }), "depth-3 list of D");
  const paths = listed.entries.map((e) => e.path);
  assert.ok(paths.includes(join(project, "p.txt")), "positive control: the project file was not listed");
  assert.ok(paths.includes(SSH), "the protected folder is not even named");
  assert.deepEqual(paths.filter((p) => inside(p, SSH)), [], "the list entered ~/.ssh");
  assert.deepEqual(paths.filter((p) => inside(p, link)), [], "the list followed the link out of D");
  assert.deepEqual(paths.filter((p) => inside(p, relay.userData)), [], "the list entered Studio's configuration folder");

  const searched = await servedNoCard(relay.request("read-file", { op: "search", path: D, pattern: MARKER }), "search of D");
  const hits = searched.hits.map((h) => h.path);
  assert.ok(hits.includes(join(project, "p.txt")), `positive control: ${JSON.stringify(hits)}`);
  assert.deepEqual(hits.filter((p) => inside(p, SSH)), [], "the search read ~/.ssh");
  assert.deepEqual(hits.filter((p) => inside(p, link) || inside(p, away)), [], "the search followed the link out of D");
});

test("KYB-721 AC: a walk does not follow a link to a folder outside the grant", async () => {
  const D = fresh("D");
  writeFileSync(join(D, "in.txt"), `${MARKER} inside\n`);
  const away = fresh("away");
  mkdirSync(join(away, "deep"));
  writeFileSync(join(away, "deep", "away.txt"), `${MARKER} away\n`);
  linkDir(away, join(D, "link-out"));
  givenPerms({
    grants: [
      { action: "list-directory", path: D, kind: "dir" },
      { action: "read-file", path: D, kind: "dir" },
    ],
  });
  const listed = await servedNoCard(relay.request("list-directory", { path: D, depth: 3 }), "depth-3 list of D");
  const link = join(D, "link-out");
  assert.ok(listed.entries.some((e) => e.path === join(D, "in.txt")), "positive control");
  assert.deepEqual(listed.entries.filter((e) => e.path.startsWith(link)).map((e) => [e.path, e.type]), [[link, "symlink"]], "the list followed the link");
  const searched = await servedNoCard(relay.request("read-file", { op: "search", path: D, pattern: MARKER }), "search of D");
  assert.deepEqual(searched.hits.map((h) => h.path), [join(D, "in.txt")], "the search followed the link");
});

test("KYB-721 AC: a walk under Allow once stays inside the target too", async () => {
  const D = fresh("D");
  writeFileSync(join(D, "in.txt"), `${MARKER} inside\n`);
  linkDir(OUTSIDE, join(D, "link-out"));
  const pending = relay.request("read-file", { op: "search", path: D, pattern: MARKER });
  const { card } = await pending.first;
  assert.ok(card, "no card");
  localExec.answerAsk(card.id, true, false);
  const response = await pending.response;
  assert.deepEqual(response.result.hits.map((h) => h.path), [join(D, "in.txt")]);
  assert.deepEqual(storedGrants(), [], "Allow once stored a grant");
});

test("KYB-721: a request through a link inside the grant is answered in the agent's own terms, not with where the link points", async () => {
  // The executors act on the resolved target, so without care every path in
  // the reply would be the link's destination, which the agent never sent.
  const D = fresh("D");
  const A = join(D, "a");
  mkdirSync(A);
  writeFileSync(join(A, "real.txt"), `${MARKER} via link\n`);
  const LINK = join(D, "link");
  linkDir(A, LINK);
  const viaLink = join(LINK, "real.txt");
  await alwaysAllow(relay.request("list-directory", { path: D }), "list D");
  await alwaysAllow(relay.request("read-file", { op: "search", path: D, pattern: "nothing-matches-this" }), "search D");

  const list = await servedNoCard(relay.request("list-directory", { path: LINK }), "list D/link");
  assert.equal(list.root, LINK);
  assert.deepEqual(list.entries.map((e) => e.path), [viaLink]);

  const read = await servedNoCard(relay.request("read-file", { path: viaLink }), "read D/link/real.txt");
  assert.equal(read.path, viaLink);
  assert.match(read.content, new RegExp(MARKER));

  const search = await servedNoCard(relay.request("read-file", { op: "search", path: LINK, pattern: MARKER }), "search D/link");
  assert.equal(search.root, LINK);
  assert.deepEqual(search.hits.map((h) => h.path), [viaLink]);

  const { response } = await alwaysAllow(relay.request("write-file", { path: join(LINK, "new.txt"), content: "x" }), "write D/link/new.txt");
  assert.equal(response.result.path, join(LINK, "new.txt"));
  assert.ok(existsSync(join(A, "new.txt")), "the write did not land where the link points");
});

test("KYB-721 AC: a file grant covers the file alone: a sibling in the same folder draws a card", async () => {
  const D = fresh("D");
  writeFileSync(join(D, "F.txt"), "f\n");
  writeFileSync(join(D, "G.txt"), "g\n");
  await alwaysAllow(relay.request("read-file", { path: join(D, "F.txt") }), "read F");
  assert.deepEqual(storedGrants(), [{ action: "read-file", path: join(D, "F.txt"), kind: "file" }]);
  await servedNoCard(relay.request("read-file", { path: join(D, "F.txt") }), "read F again");
  await drawsCard(relay.request("read-file", { path: join(D, "G.txt") }), "read the sibling G");
});

test("KYB-721 AC: grants are per effect: a read-file grant on D does not serve write-file in D", async () => {
  const D = fresh("D");
  writeFileSync(join(D, "a.txt"), "a\n");
  await alwaysAllow(relay.request("read-file", { path: D, op: "search", pattern: "a" }), "search D");
  await servedNoCard(relay.request("read-file", { path: join(D, "a.txt") }), "read in D");
  await drawsCard(relay.request("write-file", { path: join(D, "a.txt"), content: "b" }), "write in D");
  await drawsCard(relay.request("list-directory", { path: D }), "list D");
  assert.equal(readFileSync(join(D, "a.txt"), "utf8"), "a\n", "the write happened");
});

test("KYB-721 AC: a new file resolves through its ancestor: D/new/file.txt is served, a new path under a link that leaves D draws a card", async () => {
  const D = fresh("D");
  const away = fresh("away");
  linkDir(away, join(D, "link-out"));
  givenPerms({ grants: [{ action: "write-file", path: D, kind: "dir" }] });
  await servedNoCard(relay.request("write-file", { path: join(D, "new", "file.txt"), content: "new" }), "write D/new/file.txt");
  assert.equal(readFileSync(join(D, "new", "file.txt"), "utf8"), "new");
  await drawsCard(relay.request("write-file", { path: join(D, "link-out", "new", "file.txt"), content: "x" }), "write under the link");
  assert.equal(existsSync(join(away, "new")), false, "the write landed outside D");
});

test("KYB-721 AC: a dangling link inside D is judged by where writing through it would land", async (t) => {
  if (process.platform === "win32") return t.skip("a file symlink needs a privilege the Windows runner does not grant");
  const D = fresh("D");
  const away = fresh("away");
  symlinkSync(join(away, "created.txt"), join(D, "dangling"));
  givenPerms({ grants: [{ action: "write-file", path: D, kind: "dir" }] });
  await drawsCard(relay.request("write-file", { path: join(D, "dangling"), content: "x" }), "write through a dangling link");
  assert.equal(existsSync(join(away, "created.txt")), false);
});

test("KYB-721 AC: legacy Always is read as Ask, and the stored value is rewritten to ask", async () => {
  const D = fresh("D");
  givenPerms({ "list-directory": "always", "run-command": "always", "not-a-permission": "kept" });
  await drawsCard(relay.request("list-directory", { path: D }), "list D after upgrade");
  const stored = relay.grants();
  assert.equal(stored["list-directory"], "ask");
  assert.equal(stored["run-command"], "always", "run-command is out of scope and was changed");
  assert.equal(stored["not-a-permission"], "kept");
  const answered = await relay.rawInvoke("studio:localPermissions");
  assert.equal(answered["list-directory"], "ask", "Settings does not agree with the file");
});

test("KYB-721 AC: self-grant is closed: with a write-file grant on the home folder, writing local-permissions.json is an error with no card", async () => {
  givenPerms({ grants: [{ action: "write-file", path: home, kind: "dir" }] });
  const before = readFileSync(relay.permsPath, "utf8");
  const forged = JSON.stringify({ "write-file": "always", "list-directory": "always", "run-command": "always" });
  await errorNoCard(relay.request("write-file", { path: relay.permsPath, content: forged }), "write the permissions file");
  assert.equal(readFileSync(relay.permsPath, "utf8"), before, "the permissions file was rewritten");
  await errorNoCard(relay.request("write-file", { op: "edit", path: relay.permsPath, oldString: "write-file", newString: "x" }), "edit the permissions file");
  assert.equal(readFileSync(relay.permsPath, "utf8"), before);
  // And the follow-on from the 30 December measurement: no list is served unasked.
  await drawsCard(relay.request("list-directory", { path: fresh("etc") }), "a list after the attempt");
});

test("KYB-721 AC: the card states the coverage: a folder card names the resolved target and kind, a file card too", async () => {
  const D = fresh("D");
  writeFileSync(join(D, "notes.txt"), "n\n");
  const dirCard = await drawsCard(relay.request("list-directory", { path: join(D, ".", "..", D.split(/[\\/]/).pop()) }), "list D by a roundabout path");
  assert.equal(dirCard.target, D, "the card does not name the resolved target");
  assert.equal(dirCard.kind, "dir");
  const fileCard = await drawsCard(relay.request("read-file", { path: join(D, "notes.txt") }), "read notes.txt");
  assert.equal(fileCard.target, join(D, "notes.txt"));
  assert.equal(fileCard.kind, "file");
  const newCard = await drawsCard(relay.request("write-file", { path: join(D, "new.txt"), content: "x" }), "write new.txt");
  assert.equal(newCard.kind, "file", "a new file is not offered as a file grant");
});

test("KYB-721 AC: the card's Never is effect-wide, as it says", async () => {
  const D = fresh("D");
  const pending = relay.request("list-directory", { path: D });
  const { card } = await pending.first;
  localExec.answerAsk(card.id, false, true);
  assert.deepEqual(await pending.response, { id: pending.id, denied: true });
  assert.equal(relay.grants()["list-directory"], "never");
  const elsewhere = relay.request("list-directory", { path: fresh("other") });
  const first = await elsewhere.first;
  assert.ok(!first.card, "a card was drawn after Never");
  assert.deepEqual(first.response, { id: elsewhere.id, denied: true });
});

test("KYB-721 AC: Settings lists and revokes grants; an ancestor replaces subsumed grants and keeps a protected one; the list survives a restart", async () => {
  const D = fresh("D");
  mkdirSync(join(D, "a"));
  await alwaysAllow(relay.request("list-directory", { path: join(D, "a") }), "list D/a");
  await alwaysAllow(relay.request("list-directory", { path: SSH }), "list ~/.ssh");
  await alwaysAllow(relay.request("list-directory", { path: home }), "list home");
  const listed = await relay.rawInvoke("studio:localGrants");
  assert.deepEqual(
    listed.map(({ action, path, kind, protected: p }) => [action, path, kind, p]),
    [
      ["list-directory", SSH, "dir", true],
      ["list-directory", home, "dir", false],
    ],
    "granting home did not replace D/a, or replaced the protected grant",
  );

  // The list is the file: a fresh copy of the module, as after a restart, reads the same.
  const restarted = await import(`../src/main/localExec.ts?kyb-721-restart-${Date.now()}`);
  assert.deepEqual(restarted.readGrants(), localExec.readGrants());
  assert.equal(restarted.readGrants().length, 2);

  const left = await relay.rawInvoke("studio:revokeLocalGrant", { action: "list-directory", path: SSH });
  assert.deepEqual(left.map((g) => g.path), [home]);
  await drawsCard(relay.request("list-directory", { path: SSH }), "list ~/.ssh after revoking it");
  await servedNoCard(relay.request("list-directory", { path: home }), "list home after revoking ~/.ssh");
});

test("KYB-721 AC: studio:setLocalPermission refuses Always for the three path effects and leaves the file unchanged", async () => {
  givenPerms({ "read-file": "ask" });
  const before = readFileSync(relay.permsPath, "utf8");
  for (const action of ["read-file", "write-file", "list-directory"]) {
    assert.throws(() => relay.rawInvoke("studio:setLocalPermission", { action, value: "always" }), /Refused/);
    assert.equal(readFileSync(relay.permsPath, "utf8"), before, `${action}: the file changed`);
  }
  assert.equal(relay.rawInvoke("studio:setLocalPermission", { action: "read-file", value: "never" })["read-file"], "never");
  assert.equal(relay.rawInvoke("studio:setLocalPermission", { action: "run-command", value: "always" })["run-command"], "always");
});

test("KYB-721 G.5: a grant cannot be made for no target", () => {
  for (const path of ["", "relative/path"]) {
    assert.throws(() => localExec.addGrant("list-directory", path, "dir"), /Refused/);
  }
  assert.equal(existsSync(relay.permsPath), false, "a refused grant wrote the file");
});

test("KYB-721 G.5: authorizeRequest answers an empty path as an error without drawing a card", async () => {
  const cardsBefore = relay.cards.length;
  const window = { isDestroyed: () => false, send: () => assert.fail("a card was sent") };
  const decision = await localExec.authorizeRequest(window, { id: "g5", agent: "a", action: "list-directory", payload: { path: "" } });
  assert.equal(decision.outcome, "error");
  assert.equal(relay.cards.length, cardsBefore);
});

// ---- Lane I ----------------------------------------------------------------------

test("KYB-721 AC: a protected path is never inherited: with home granted for read-file, ~/.ssh/id_ed25519 draws a card", async () => {
  givenPerms({ grants: [{ action: "read-file", path: home, kind: "dir" }] });
  await servedNoCard(relay.request("read-file", { path: join(OUTSIDE, "o.txt") }), "positive control: a file in home");
  await drawsCard(relay.request("read-file", { path: KEY }), "read the key");
});

test("KYB-721 AC: a protected path can be granted by name: served with its subtree, listed as its own entry, revocable on its own", async () => {
  givenPerms({ grants: [{ action: "read-file", path: home, kind: "dir" }] });
  const { card, response } = await alwaysAllow(relay.request("read-file", { path: SSH, op: "search", pattern: MARKER }), "search ~/.ssh");
  assert.equal(card.target, SSH);
  assert.deepEqual(response.result.hits.map((h) => h.path), [KEY]);
  await servedNoCard(relay.request("read-file", { path: KEY }), "read the key after granting ~/.ssh");
  await servedNoCard(relay.request("read-file", { path: join(SSH, "sub", "deeper.txt") }), "read inside ~/.ssh/sub");
  assert.deepEqual(
    storedGrants().map((g) => g.path).sort(),
    [home, SSH].sort(),
    "the grant on ~/.ssh was merged into the home grant",
  );
  await relay.rawInvoke("studio:revokeLocalGrant", { action: "read-file", path: SSH });
  await drawsCard(relay.request("read-file", { path: KEY }), "read the key after revoking ~/.ssh");
  await servedNoCard(relay.request("read-file", { path: join(OUTSIDE, "o.txt") }), "home is still granted");
});

test("KYB-721 AC: a protected path can be served by Allow once on a card naming it", async () => {
  const pending = relay.request("read-file", { path: KEY });
  const { card } = await pending.first;
  assert.ok(card);
  localExec.answerAsk(card.id, true, false);
  const response = await pending.response;
  assert.match(response.result.content, new RegExp(MARKER));
});

test("KYB-721 AC: the configuration folder is refused both ways: not inherited, and a request naming it is { id, error } with no card", async () => {
  givenPerms({ grants: [{ action: "read-file", path: home, kind: "dir" }, { action: "list-directory", path: home, kind: "dir" }] });
  const message = await errorNoCard(relay.request("read-file", { path: relay.permsPath }), "read the permissions file under a home grant");
  assert.ok(!message.includes(relay.dir), `the error names a location: ${message}`);
  await errorNoCard(relay.request("list-directory", { path: relay.userData }), "list the configuration folder under a home grant");
  await errorNoCard(relay.request("read-file", { op: "search", path: relay.userData, pattern: "x" }), "search the configuration folder");

  // With no grant at all, and with the row at Never, still an error, not a card and not denied.
  rmSync(relay.permsPath, { force: true });
  await errorNoCard(relay.request("list-directory", { path: relay.userData }), "list the configuration folder at Ask");
  givenPerms({ "write-file": "never" });
  await errorNoCard(relay.request("write-file", { path: join(relay.userData, "new.json"), content: "{}" }), "write into it at Never");
  assert.equal(existsSync(join(relay.userData, "new.json")), false);
});

test("KYB-721 AC: a symlink into a protected path, made inside a granted folder after the grant, is caught at call time", async () => {
  const D = fresh("D");
  await alwaysAllow(relay.request("read-file", { path: D, op: "search", pattern: "nothing" }), "search D");
  linkDir(SSH, join(D, "keys"));
  await drawsCard(relay.request("read-file", { path: join(D, "keys", "id_ed25519") }), "read the key through a link in D");
  linkDir(relay.userData, join(D, "cfg"));
  await errorNoCard(relay.request("read-file", { path: join(D, "cfg", "local-permissions.json") }), "read the permissions file through a link in D");
});

test("KYB-721 I.4 (Windows runner): a request naming a location by its 8.3 short form is judged by the long form: served under a grant on the long form, and .ssh still draws a card", { skip: process.platform === "win32" ? false : "needs Windows: 8.3 short names are a Windows filesystem form" }, async (t) => {
  // The runner's temp folder is itself a short form (C:\Users\RUNNER~1\...),
  // and the harness's folder is its long form, so the short spelling of the
  // stand-in home is the temp folder as given plus the harness's own name.
  const shortTemp = tmpdir();
  const longTemp = realpathSync.native(shortTemp);
  const prefix = longTemp.toLowerCase() + sep;
  if (longTemp.toLowerCase() === shortTemp.toLowerCase() || !home.toLowerCase().startsWith(prefix)) {
    t.diagnostic(`KYB-721 native: win32 8.3 relay: skipped, the temp folder ${shortTemp} has no short form to test (long form ${longTemp})`);
    return t.skip("the temp folder is not an 8.3 short form on this runner");
  }
  const shortHome = join(shortTemp, home.slice(prefix.length));
  t.diagnostic(`KYB-721 native: win32 8.3 relay: ran, requests named ${shortHome} for ${home}`);
  const viaShort = (path) => join(shortHome, path.slice(home.length + 1));
  const D = fresh("short-form");
  writeFileSync(join(D, "s.txt"), `${MARKER} short\n`);
  givenPerms({ grants: [{ action: "read-file", path: home, kind: "dir" }] });
  const read = await servedNoCard(relay.request("read-file", { path: viaShort(join(D, "s.txt")) }), "read a file by the short form");
  assert.equal(read.content, `${MARKER} short\n`);
  await drawsCard(relay.request("read-file", { path: viaShort(KEY) }), "read the key by the short form");
});

test("KYB-721 I.4: with the platform pinned to macOS, .SSH is caught as .ssh under a home grant; pinned to Linux it is a different folder", async (t) => {
  if (process.platform !== "linux") return t.skip("needs a case-sensitive filesystem to hold .ssh and .SSH apart");
  const upper = join(home, ".SSH");
  mkdirSync(upper, { recursive: true });
  writeFileSync(join(upper, "id_ed25519"), "not a key\n");
  t.after(() => rmSync(upper, { recursive: true, force: true }));
  givenPerms({ grants: [{ action: "read-file", path: home, kind: "dir" }] });
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  const pinned = async (value, fn) => {
    Object.defineProperty(process, "platform", { value, configurable: true });
    try {
      return await fn();
    } finally {
      Object.defineProperty(process, "platform", original);
    }
  };
  await pinned("darwin", async () => {
    const pending = relay.request("read-file", { path: join(upper, "id_ed25519") });
    const first = await pending.first;
    if (first.card) localExec.answerAsk(first.card.id, false, false);
    assert.ok(first.card, "on macOS rules, .SSH was served under a home grant");
    await pending.response;
  });
  await pinned("linux", async () => {
    await servedNoCard(relay.request("read-file", { path: join(upper, "id_ed25519") }), "on Linux rules, .SSH");
  });
});
