import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { mainProcess, pinPlatform } from "./helpers/mcp-main.mjs";
import { contextBridgeCopy } from "./helpers/context-bridge.mjs";

/**
 * KYB-704: the panel's half. A mistyped field in `local-mcp.json` shows the
 * damaged-config screen with "Move it aside and start again", naming the
 * server and the field, rather than crashing the window.
 *
 * The real `Plugins`, mounted under jsdom by `test/helpers/mcp-form-dom.mjs`,
 * joined to the real `studio:mcpServers` and `studio:saveMcpServers` handlers
 * by `contextBridgeCopy`, as `mcp-env-hand-edited.test.mjs` joins them.
 */

pinPlatform("linux");
const main = await mainProcess({ backend: "gnome_libsecret", encryptionAvailable: true, seals: true });
const dom = await import("./helpers/mcp-form-dom.mjs");
const { unreadableServerSentence } = await import("../src/renderer/src/lib/mcpPanel.ts");

const first = () => ({ id: "srv-a", name: "First", command: "npx", args: ["-y", "a-mcp"], enabled: true });
/** The second server with `over` applied. A key set to `undefined` is absent from the file. */
const second = (over = {}) => ({ id: "srv-b", name: "Second", command: "sh", args: ["-c", "echo hi"], enabled: true, ...over });

function joinedApi() {
  const across = (channel, ...args) => contextBridgeCopy(main.rawInvoke(channel, ...args.map(contextBridgeCopy)));
  return {
    ...dom.bridge().api,
    credentialStoreAvailable: async () => across("studio:credentialStoreAvailable"),
    mcpServers: async () => across("studio:mcpServers"),
    saveMcpServers: async (servers, options) => across("studio:saveMcpServers", servers, options),
    revealMcpEnv: async (id, key) => across("studio:revealMcpEnv", id, key),
  };
}

/** The damaged-config screen's own block in the mounted panel. */
const unreadableBlock = (host) =>
  [...host.querySelectorAll(".empty")].find((e) => (e.textContent ?? "").includes("damaged and can’t be read"));

/** The sentence naming the server: the block's first `.pl__desc`, before the path. */
const sentenceIn = (block) => dom.text(block.querySelector(".pl__desc"));

const ENDING = "Once that is fixed, Studio will check the rest of the file.";

/** Mount the panel over what is stored, and return what the damaged-config screen says. Fails if the mount throws. */
async function damagedScreen() {
  const mounted = await dom.mount(joinedApi());
  try {
    const block = unreadableBlock(mounted.host);
    assert.ok(block, "the damaged-config screen is not shown");
    return {
      block: dom.text(block),
      sentence: sentenceIn(block),
      moveAside: Boolean(dom.buttonIn(block, "Move it aside and start again")),
      rows: mounted.host.querySelectorAll(".pl__row").length,
    };
  } finally {
    await mounted.unmount();
  }
}

// ---- AC4: the damaged-config screen, not a crash ------------------------------

const MOUNTED = [
  ["name 42", { name: 42 }, "srv-b", "“name”"],
  ["name absent", { name: undefined }, "srv-b", "“name”"],
  ["args 42", { args: 42 }, "Second", "“args”"],
  ["args absent", { args: undefined }, "Second", "“args”"],
];

for (const [label, over, shownName, field] of MOUNTED) {
  test(`KYB-704 AC4: with ${label} stored, MCP servers shows the damaged-config screen naming the server and the field`, async () => {
    main.givenStored([first(), second(over)]);
    const screen = await damagedScreen();
    assert.equal(screen.rows, 0, "a server is listed over a refused file");
    assert.ok(screen.moveAside, `there is no "Move it aside and start again": ${screen.block}`);
    for (const part of [`The server “${shownName}”`, "id “srv-b”", "number 2 in the list", field, ENDING]) {
      assert.ok(screen.sentence.includes(part), `the sentence does not say ${part}: ${screen.sentence}`);
    }
    assert.doesNotMatch(screen.sentence, /environment/i, "the sentence talks about an environment");
  });
}

/** Each problem, and the field its sentence must name. */
const SENTENCES = [
  ["name", "“name”"],
  ["command", "“command”"],
  ["args", "“args”"],
  ["cwd", "“cwd”"],
  ["enabled", "“enabled”"],
];

for (const [problem, field] of SENTENCES) {
  test(`KYB-704 AC4: the sentence for "${problem}" names the server and ${field}, not an environment, and says the rest is checked later`, () => {
    const said = unreadableServerSentence({ index: 1, id: "srv-b", name: "Second", problem });
    assert.ok(said.startsWith("The server “Second” (id “srv-b”, number 2 in the list) has "), said);
    assert.ok(said.includes(field), `the sentence does not name ${field}: ${said}`);
    assert.doesNotMatch(said, /environment/i, `the sentence talks about an environment: ${said}`);
    assert.ok(said.endsWith(` ${ENDING}`), `the sentence does not say other problems may remain: ${said}`);
  });
}

for (const problem of ["env", "env-value"]) {
  test(`KYB-704 AC4: the KYB-700 sentence for "${problem}" also says the rest of the file is checked once it is fixed`, () => {
    const said = unreadableServerSentence({ index: 1, id: "srv-b", name: "Second", problem });
    assert.ok(said.includes("environment"), `precondition: not the env sentence: ${said}`);
    assert.ok(said.endsWith(` ${ENDING}`), `the sentence does not say other problems may remain: ${said}`);
  });
}

// ---- AC3: the panel's sentence carries no stored value and no path -----------

const DISTINCTIVE = [
  ["name", { name: 704704 }, ["704704"]],
  ["command", { command: 7047 }, ["7047"]],
  ["args", { args: ["--token=KYB704-ARG-SECRET", 7] }, ["KYB704-ARG-SECRET", "--token"]],
  ["cwd", { cwd: 70407 }, ["70407"]],
  ["enabled", { enabled: "KYB704-ENABLED" }, ["KYB704-ENABLED"]],
];

for (const [problem, over, values] of DISTINCTIVE) {
  test(`KYB-704 AC3: with a ${problem} of ${JSON.stringify(Object.values(over)[0])} stored, the panel's sentence carries neither the value nor the path`, async () => {
    main.givenStored([first(), second(over)]);
    const screen = await damagedScreen();
    assert.ok(screen.sentence.includes("id “srv-b”"), `precondition: the sentence does not name the server: ${screen.sentence}`);
    const words = [...values, main.configPath, dirname(main.configPath), basename(main.configPath)];
    const found = words.filter((word) => screen.sentence.includes(word));
    assert.deepEqual(found, [], `the sentence carries ${found.join(", ")}: ${screen.sentence}`);
  });
}

// ---- AC4: the sentence can be read to its end --------------------------------

/**
 * The app's real stylesheet, in the test's document, so `getComputedStyle`
 * gives what the window would apply. jsdom cascades it: `.pl__desc` alone
 * computes to `nowrap` with an ellipsis, which is what clipped the sentence's
 * ending in the UAT (B3, 2 December) at about 128 characters.
 */
const sheet = document.createElement("style");
sheet.textContent = readFileSync(new URL("../src/renderer/src/styles.css", import.meta.url), "utf8");
document.head.appendChild(sheet);

/** How the window lays out an element: whether it may wrap, and whether its overflow is clipped. */
function layoutOf(element) {
  const style = window.getComputedStyle(element);
  return { whiteSpace: style.whiteSpace, overflow: style.overflow, textOverflow: style.textOverflow };
}

test("KYB-704 AC4: the damaged-config sentence wraps rather than being cut to one line with an ellipsis", async () => {
  main.givenStored([first(), second({ args: 42 })]);
  const mounted = await dom.mount(joinedApi());
  try {
    const block = unreadableBlock(mounted.host);
    assert.ok(block, "the damaged-config screen is not shown");
    const sentence = block.querySelector(".pl__desc");
    assert.ok(dom.text(sentence).endsWith(ENDING), `precondition: not the sentence: ${dom.text(sentence)}`);
    const layout = layoutOf(sentence);
    assert.notEqual(layout.whiteSpace, "nowrap", `the sentence is held to one line: ${JSON.stringify(layout)}`);
    assert.notEqual(layout.textOverflow, "ellipsis", `the sentence's overflow is cut with an ellipsis: ${JSON.stringify(layout)}`);
    assert.notEqual(layout.overflow, "hidden", `the sentence's overflow is hidden: ${JSON.stringify(layout)}`);
  } finally {
    await mounted.unmount();
  }
});

test("KYB-704 AC4: a server row's description stays on one line, as the grid needs", async () => {
  main.givenStored([first(), second()]);
  const mounted = await dom.mount(joinedApi());
  try {
    const rows = [...mounted.host.querySelectorAll(".pl__row")];
    assert.equal(rows.length, 2, "precondition: the two servers are not listed");
    for (const row of rows) {
      const layout = layoutOf(row.querySelector(".pl__desc"));
      assert.equal(layout.whiteSpace, "nowrap", `a row's description may wrap: ${JSON.stringify(layout)}`);
      assert.equal(layout.textOverflow, "ellipsis", `a row's description is not cut with an ellipsis: ${JSON.stringify(layout)}`);
    }
  } finally {
    await mounted.unmount();
  }
});
