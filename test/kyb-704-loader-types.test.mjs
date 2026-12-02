import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { mainProcess, pinPlatform } from "./helpers/mcp-main.mjs";

/**
 * KYB-704: `readStoredServers` refuses the whole file when a server's field
 * has the wrong type, as it already does for `id` and `env` (KYB-700).
 *
 * The main-process half, through the real `listServers` and `saveServers`
 * with Electron mocked. The panel half is `kyb-704-panel-dom.test.mjs`.
 *
 * Every fixture puts a good server first and the hand-edited one second, so a
 * refusal that named the wrong server, or loaded the good one alone, is seen.
 */

pinPlatform("linux");
const main = await mainProcess({ backend: "gnome_libsecret", encryptionAvailable: true, seals: true });
const { ConfigUnreadableError, listServers, saveServers } = main.localMcp;
const { unreadableServerSentence } = await import("../src/renderer/src/lib/mcpPanel.ts");

const sealedOf = (plain) => `kyb:v1:${Buffer.from(`ENC(${plain})`, "utf8").toString("base64")}`;

const first = () => ({ id: "srv-a", name: "First", command: "npx", args: ["-y", "a-mcp"], enabled: true });
/** The second server with `over` applied. A key set to `undefined` is absent from the file. */
const second = (over = {}) => ({ id: "srv-b", name: "Second", command: "sh", args: ["-c", "echo hi"], enabled: true, ...over });

const sha256 = () => createHash("sha256").update(readFileSync(main.configPath)).digest("hex");
const aside = () => readdirSync(dirname(main.configPath)).filter((n) => n.startsWith("local-mcp.json.corrupt-"));

/** The refusal `listServers()` throws, asserted to be a `ConfigUnreadableError`. */
function refusal() {
  let caught;
  try {
    const listed = listServers();
    assert.fail(`the file loaded: ${listed.length} servers`);
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof ConfigUnreadableError, `wrong error: ${caught?.name}: ${caught?.message}`);
  return caught;
}

const PREFIX = 'the MCP server list could not be read: servers[1] (id "srv-b") has ';

// ---- AC1: each mistyped field refuses the file --------------------------------

/** [label, the change to the second server, problem, the message's detail after "has "]. */
const CASES = [
  ["name absent", { name: undefined }, "name", "no name"],
  ["name null", { name: null }, "name", "a name that is not text"],
  ["name 42", { name: 42 }, "name", "a name that is not text"],
  ["command absent", { command: undefined }, "command", "no command"],
  ["command 42", { command: 42 }, "command", "a command that is not text"],
  ['command ""', { command: "" }, "command", "a command that is blank"],
  ['command "   "', { command: "   " }, "command", "a command that is blank"],
  ["args absent", { args: undefined }, "args", "no args"],
  ["args 42", { args: 42 }, "args", "args that are not a list"],
  ["args [1,2]", { args: [1, 2] }, "args", "args that are not all text"],
  ['args ["a", 7]', { args: ["a", 7] }, "args", "args that are not all text"],
  ["cwd 42", { cwd: 42 }, "cwd", "a cwd that is not text"],
  ['cwd ""', { cwd: "" }, "cwd", "a cwd that is empty"],
  ['enabled "yes"', { enabled: "yes" }, "enabled", "an enabled setting that is not true or false"],
  ['enabled "false"', { enabled: "false" }, "enabled", "an enabled setting that is not true or false"],
  ["enabled 1", { enabled: 1 }, "enabled", "an enabled setting that is not true or false"],
];

for (const [label, over, problem, what] of CASES) {
  test(`KYB-704 AC1: ${label} on the second server refuses the file, naming that server and "${problem}"`, () => {
    main.givenStored([first(), second(over)]);
    const error = refusal();
    // The name is the id when the name is the bad field, as KYB-700's rule has it.
    const name = problem === "name" ? "srv-b" : "Second";
    assert.deepStrictEqual(error.server, { index: 1, id: "srv-b", name, problem });
    assert.equal(error.message, PREFIX + what);
  });
}

test("KYB-704 AC1: the first problem in field order is the one named, on the first server that has one", () => {
  main.givenStored([first(), second({ name: 42, command: 42, args: 42, cwd: 42, enabled: "yes" }), second({ id: "srv-c", args: 42 })]);
  assert.deepStrictEqual(refusal().server, { index: 1, id: "srv-b", name: "srv-b", problem: "name" });

  main.givenStored([first(), second({ args: [7], cwd: "", enabled: 1 })]);
  assert.deepStrictEqual(refusal().server, { index: 1, id: "srv-b", name: "Second", problem: "args" });

  main.givenStored([first(), second({ cwd: "", enabled: 1 })]);
  assert.deepStrictEqual(refusal().server, { index: 1, id: "srv-b", name: "Second", problem: "cwd" });
});

// ---- AC2: a file Studio writes still loads, exactly as written ---------------

const WRITTEN = [
  ["the minimal server", { id: "min", name: "Minimal", command: "npx", args: [], enabled: true }],
  [
    "a server with args, env and cwd",
    {
      id: "full",
      name: "Full",
      command: "npx",
      args: ["-y", "full-mcp", "--port", "8080"],
      env: { API_KEY: sealedOf("sk-live-1"), REGION: sealedOf("eu") },
      cwd: "/home/someone/project",
      enabled: true,
    },
  ],
  ["a server turned off", { id: "off", name: "Off", command: "uvx", args: ["off-mcp"], enabled: false }],
  ["a server with no env and no cwd", { id: "bare", name: "Bare", command: "node", args: ["server.js"], enabled: true }],
  ["a server with enabled absent", { id: "unset", name: "Unset", command: "node", args: ["server.js"] }],
];

/**
 * `null` in `cwd` or `enabled` counts as absent (Paul, 2 December): every reader
 * already treats it so, `cwd` through `?? home` and `enabled` read for truth.
 * Not a shape Studio writes, so these are kept out of WRITTEN, but they load
 * as the literal objects written, `null` and all, and are never repaired.
 */
const NULL_AS_ABSENT = [
  ["a server with cwd null", { id: "nocwd", name: "No cwd", command: "node", args: ["server.js"], cwd: null, enabled: true }],
  ["a server with enabled null", { id: "noenabled", name: "No enabled", command: "node", args: ["server.js"], enabled: null }],
  ["a server with cwd and enabled both null", { id: "bothnull", name: "Both null", command: "node", args: [], cwd: null, enabled: null }],
];

for (const [label, server] of NULL_AS_ABSENT) {
  test(`KYB-704 AC2: ${label} loads, as absent, and listServers() returns the object written`, () => {
    main.givenStored([first(), server]);
    assert.deepStrictEqual(listServers(), [first(), server]);
  });
}

for (const [label, server] of WRITTEN) {
  test(`KYB-704 AC2: ${label} loads, and listServers() returns the object written`, () => {
    main.givenStored([first(), server]);
    assert.deepStrictEqual(listServers(), [first(), server]);
  });
}

test("KYB-704 AC2: all five shapes in one file load, and listServers() returns the objects written", () => {
  const servers = WRITTEN.map(([, server]) => server);
  main.givenStored(servers);
  assert.deepStrictEqual(listServers(), servers);
});

// ---- AC3: no stored value and no path leaves the file in a refusal -----------

/** One field at a time, so every field's refusal is read. */
const DISTINCTIVE = [
  ["name", { name: 704704 }, ["704704"]],
  ["command", { command: 7047 }, ["7047"]],
  ["args", { args: ["--token=KYB704-ARG-SECRET", 7] }, ["KYB704-ARG-SECRET", "--token"]],
  ["cwd", { cwd: 70407 }, ["70407"]],
  ["enabled", { enabled: "KYB704-ENABLED" }, ["KYB704-ENABLED"]],
];

/** What must not be said: the stored values, and the config path, its folder and its file name. */
const forbidden = (values) => [...values, main.configPath, dirname(main.configPath), basename(main.configPath)];

for (const [problem, over, values] of DISTINCTIVE) {
  test(`KYB-704 AC3: a ${problem} of ${JSON.stringify(Object.values(over)[0])} is refused, and neither the value nor the path is in the message, the server or the sentence`, () => {
    // An id and a name with no digits in them, so nothing found below can be the id, the name or the index.
    main.givenStored([first(), second(over)]);
    const error = refusal();
    assert.equal(error.server?.problem, problem, "precondition: the wrong field was named");
    const said = {
      message: error.message,
      server: JSON.stringify(error.server),
      sentence: unreadableServerSentence(error.server),
    };
    for (const [where, text] of Object.entries(said)) {
      const found = forbidden(values).filter((word) => text.includes(word));
      assert.deepEqual(found, [], `the ${where} carries ${found.join(", ")}: ${text}`);
    }
  });
}

// ---- AC5: while refused, nothing writes over it except Move it aside ---------

test("KYB-704 AC5: with name 42 stored, saving the list plus a new server, or with the first turned off, is refused and changes no byte", () => {
  const stored = [first(), second({ name: 42 })];
  main.givenStored(stored);
  const before = sha256();
  const attempts = {
    "the list plus a new server": [...stored, { id: "new", name: "New", command: "npx", args: [], enabled: true }],
    "the list with the first turned off": [{ ...first(), enabled: false }, second({ name: 42 })],
  };
  for (const [what, servers] of Object.entries(attempts)) {
    assert.throws(() => saveServers(servers), ConfigUnreadableError, `saving ${what} was not refused`);
    assert.equal(sha256(), before, `saving ${what} changed local-mcp.json`);
  }
});

test("KYB-704 AC5: with name 42 stored, quarantine moves the file aside with its bytes unchanged", () => {
  main.givenStored([first(), second({ name: 42 })]);
  const bytes = readFileSync(main.configPath);
  const was = new Set(aside());
  saveServers([], { onUnreadableConfig: "quarantine" });
  const moved = aside().filter((n) => !was.has(n));
  assert.equal(moved.length, 1, `expected one file moved aside, found ${moved.length}`);
  assert.deepStrictEqual(readFileSync(`${dirname(main.configPath)}/${moved[0]}`), bytes, "the file moved aside lost bytes");
  assert.deepStrictEqual(listServers(), [], "the new list is not empty");
});

// ---- AC6: reading neither writes nor moves the file --------------------------

/**
 * Red only when the file changes or moves, as AC6 is written. Whether the read
 * refuses is AC1's question, so a read that loads is not a failure here: on
 * the merge base `name: 42` loads, and this already holds there.
 */
test("KYB-704 AC6: listServers() twice on a refused file (name 42) leaves it in place, byte for byte", () => {
  main.givenStored([first(), second({ name: 42 })]);
  const before = sha256();
  const was = aside().length;
  for (let n = 0; n < 2; n += 1) {
    try {
      listServers();
    } catch (error) {
      if (!(error instanceof ConfigUnreadableError)) throw error;
    }
    assert.ok(existsSync(main.configPath), `the file is gone after read ${n + 1}`);
    assert.equal(sha256(), before, `read ${n + 1} changed the file`);
  }
  assert.equal(aside().length, was, "a read moved a file aside");
});

// ---- AC7: id and env refuse exactly as before --------------------------------

test("KYB-704 AC7: an id of 42 refuses the file with the message it always had", () => {
  main.givenStored([first(), second({ id: 42 })]);
  const error = refusal();
  assert.equal(error.message, "the MCP server list could not be read: servers[1] has no string `id`");
  assert.equal(error.server, undefined);
});

test("KYB-704 AC7: a missing id refuses the file with the message it always had", () => {
  main.givenStored([first(), second({ id: undefined })]);
  const error = refusal();
  assert.equal(error.message, "the MCP server list could not be read: servers[1] has no string `id`");
  assert.equal(error.server, undefined);
});

test("KYB-704 AC7: an id of 42 is refused before a mistyped field on an earlier server is looked at", () => {
  main.givenStored([second({ name: 42 }), { ...first(), id: 42 }]);
  assert.equal(refusal().message, "the MCP server list could not be read: servers[1] has no string `id`");
});

test("KYB-704 AC7: a bad env is named before a mistyped field on the same server, with KYB-700's message", () => {
  main.givenStored([first(), second({ name: 42, args: 42, env: { KEY: { inner: "x" } } })]);
  let error = refusal();
  assert.equal(error.message, PREFIX + "an env value that is not text, a number or true/false");
  assert.deepStrictEqual(error.server, { index: 1, id: "srv-b", name: "srv-b", problem: "env-value" });

  main.givenStored([first(), second({ command: 42, env: "KEY=x" })]);
  error = refusal();
  assert.equal(error.message, PREFIX + "an env that is not a map of names to values");
  assert.deepStrictEqual(error.server, { index: 1, id: "srv-b", name: "Second", problem: "env" });
});
