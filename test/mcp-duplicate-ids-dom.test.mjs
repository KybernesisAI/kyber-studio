import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mainProcess, pinPlatform } from "./helpers/mcp-main.mjs";
import { contextBridgeCopy } from "./helpers/context-bridge.mjs";

/**
 * Two stored servers sharing an id, panel half (KYB-692), on the real
 * Plugins panel joined to the real main-process handlers, with the credential
 * store shut.
 *
 *  - AC1: the panel addresses each entry by its own id, and React sees no two
 *    rows with the same key.
 *  - AC3: Remove, Turn off and the ⋯ menu act on the one row pressed.
 *  - AC8: a save with the store shut writes no entry's env onto the other, and
 *    a value typed for one is held for that one alone.
 *
 * The main-process half is `mcp-duplicate-ids.test.mjs`. The join is
 * `mcp-env-pairs-held.test.mjs`'s.
 */

pinPlatform("linux");
const main = await mainProcess({ backend: "gnome_libsecret", encryptionAvailable: false });
const dom = await import("./helpers/mcp-form-dom.mjs");

/** The ids each Connect asked main about, in order. */
const connected = [];

function joinedApi() {
  const across = (channel, ...args) => contextBridgeCopy(main.rawInvoke(channel, ...args.map(contextBridgeCopy)));
  return {
    ...dom.bridge().api,
    credentialStoreAvailable: async () => across("studio:credentialStoreAvailable"),
    mcpServers: async () => across("studio:mcpServers"),
    saveMcpServers: async (servers, options) => across("studio:saveMcpServers", servers, options),
    revealMcpEnv: async (id, key) => across("studio:revealMcpEnv", id, key),
    connectMcpServer: async (id) => {
      connected.push(id);
      return { ok: false, message: "not started in this test" };
    },
  };
}

const entry = (over = {}) => ({ id: "foo", command: "npx", args: ["-y", "foo-mcp"], enabled: true, ...over });

/** The stored pair the ticket measures, with different env. */
const pair = () => [
  entry({ name: "Foo", command: "first-cmd", env: { A: "one" } }),
  entry({ name: "Other Foo", command: "second-cmd", env: { B: "two" } }),
];

/** Two entries as adding "Foo" twice stored them before KYB-591: same id, same name. */
const sameName = () => [entry({ name: "Foo", command: "first-cmd" }), entry({ name: "Foo", command: "second-cmd" })];

const onDisk = () => JSON.parse(readFileSync(main.configPath, "utf8")).servers;

/** Mount the panel over `servers`, run `fn`, and say what React logged about keys. */
async function withPanel(servers, fn) {
  main.givenStored(servers);
  connected.length = 0;
  const logged = [];
  const error = console.error;
  console.error = (...args) => {
    logged.push(args.map(String).join(" "));
  };
  let panel;
  try {
    panel = await dom.mount(joinedApi());
    await fn(panel.host);
  } finally {
    await panel?.unmount();
    console.error = error;
    // Nothing held is left for the next test.
    main.invoke("studio:saveMcpServers", []);
  }
  return logged.filter((line) => /same key/i.test(line));
}

// ---- AC1 ---------------------------------------------------------------------

test("AC1: the panel's Connect on Other Foo asks for foo-2, and on Foo for foo, with no duplicate key", async () => {
  const keyWarnings = await withPanel(pair(), async (host) => {
    await dom.click(dom.buttonIn(dom.row(host, "Other Foo"), "Connect"));
    await dom.click(dom.buttonIn(dom.row(host, "Foo"), "Connect"));
  });
  assert.deepEqual(connected, ["foo-2", "foo"]);
  assert.deepEqual(keyWarnings, [], "React saw two rows with the same key");
});

// ---- AC3 ---------------------------------------------------------------------

test("AC3: Remove on Foo removes Foo alone", async () => {
  await withPanel(pair(), async (host) => {
    await dom.menu(host, "Foo", "Remove");
    assert.deepEqual(
      onDisk().map((s) => [s.id, s.name]),
      [["foo-2", "Other Foo"]],
    );
    assert.equal(dom.row(host, "Other Foo") !== undefined, true, "Other Foo is no longer listed");
  });
});

test("AC3: Turn off on Foo turns off Foo alone", async () => {
  await withPanel(pair(), async (host) => {
    await dom.menu(host, "Foo", "Turn off");
    assert.deepEqual(
      onDisk().map((s) => [s.id, s.name, s.enabled]),
      [
        ["foo", "Foo", false],
        ["foo-2", "Other Foo", true],
      ],
    );
  });
});

test("AC3: opening Foo's ⋯ menu opens one menu", async () => {
  await withPanel(pair(), async (host) => {
    const more = [...dom.row(host, "Foo").querySelectorAll("button")].find((b) => b.getAttribute("title") === "More");
    await dom.click(more);
    assert.equal(host.querySelectorAll(".pl__menu").length, 1, "more than one menu opened");
    assert.equal(dom.row(host, "Foo").querySelectorAll(".pl__menu").length, 1, "the menu is not on Foo's row");
  });
});

test("AC3: with two entries both named Foo, Remove and Turn off on the first act on the first alone", async () => {
  await withPanel(sameName(), async (host) => {
    await dom.menu(host, "Foo", "Turn off");
    assert.deepEqual(
      onDisk().map((s) => [s.id, s.command, s.enabled]),
      [
        ["foo", "first-cmd", false],
        ["foo-2", "second-cmd", true],
      ],
    );
    await dom.menu(host, "Foo", "Remove");
    assert.deepEqual(
      onDisk().map((s) => [s.id, s.command]),
      [["foo-2", "second-cmd"]],
    );
  });
});

test("AC3: with two entries both named Foo, opening the first's ⋯ menu opens one menu", async () => {
  await withPanel(sameName(), async (host) => {
    const more = [...dom.row(host, "Foo").querySelectorAll("button")].find((b) => b.getAttribute("title") === "More");
    await dom.click(more);
    assert.equal(host.querySelectorAll(".pl__menu").length, 1, "more than one menu opened");
  });
});

// ---- AC8 ---------------------------------------------------------------------

test("AC8: a save of the read list with the store shut keeps Foo {A: one} and Other Foo {B: two}", async () => {
  main.givenStored(pair());
  const read = main.invoke("studio:mcpServers");
  assert.equal(read.ok, true);
  await main.warnings(() => main.invoke("studio:saveMcpServers", read.servers));
  assert.deepEqual(
    onDisk().map((s) => [s.name, s.env]),
    [
      ["Foo", { A: "one" }],
      ["Other Foo", { B: "two" }],
    ],
  );
  main.invoke("studio:saveMcpServers", []);
});

test("AC8: Turn off on Foo with the store shut writes neither entry's env onto the other", async () => {
  await withPanel(pair(), async (host) => {
    await main.warnings(() => dom.menu(host, "Foo", "Turn off"));
    assert.deepEqual(
      onDisk().map((s) => [s.name, s.env]),
      [
        ["Foo", { A: "one" }],
        ["Other Foo", { B: "two" }],
      ],
    );
  });
});

test("AC8: a value typed for Other Foo with the store shut is held for foo-2 alone", async () => {
  main.givenStored(pair());
  const [foo, other] = main.invoke("studio:mcpServers").servers;
  await main.warnings(() =>
    main.invoke("studio:saveMcpServers", [foo, { ...other, env: { ...other.env, C: "typed" } }]),
  );
  assert.deepEqual(main.localMcp.heldKeyNames(), { "foo-2": ["C"] });
  assert.deepEqual(
    onDisk().map((s) => [s.name, s.env]),
    [
      ["Foo", { A: "one" }],
      ["Other Foo", { B: "two" }],
    ],
  );
  main.invoke("studio:saveMcpServers", []);
});

test("AC8: the reveal call for foo-2 returns Other Foo's value for a key both entries carry", () => {
  main.givenStored([
    entry({ name: "Foo", env: { KYB_W: "one" } }),
    entry({ name: "Other Foo", env: { KYB_W: "two" } }),
  ]);
  assert.deepEqual(main.invoke("studio:revealMcpEnv", "foo-2", "KYB_W"), { ok: true, value: "two" });
  assert.deepEqual(main.invoke("studio:revealMcpEnv", "foo", "KYB_W"), { ok: true, value: "one" });
});
