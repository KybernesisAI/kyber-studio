import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * KYB-709 AC1 and AC5: how a local MCP server's pipes are read when what it
 * writes arrives in more than one piece.
 *
 * A real pipe decides for itself where one read ends and the next begins, so
 * these cases script the child, as local-mcp-start-errors-scripted.test.mjs
 * does, and choose the boundary exactly: between the two halves of a line,
 * and between the two bytes of `é`.
 *
 * Each case is observed through what the product shows, not through private
 * state. A stderr case exits after it has spoken, so what it said reaches
 * `testServer` as the start error's detail, which is the panel's text. The
 * stdout case answers a call, so the resolved result is what an agent's tool
 * call would get.
 *
 * The 200,000-byte line (AC2) needs a real pipe to split it, and is in
 * local-mcp-start-errors.test.mjs.
 */

const dir = mkdtempSync(join(tmpdir(), "kyb-709-pipes-"));

writeFileSync(
  join(dir, "local-mcp.json"),
  JSON.stringify({
    servers: [
      { id: "split-line", name: "Split Line", command: "probe-709-split-line", args: [], enabled: true },
      { id: "split-char-stderr", name: "Split Char Stderr", command: "probe-709-split-char-stderr", args: [], enabled: true },
      { id: "split-char-stdout", name: "Split Char Stdout", command: "probe-709-split-char-stdout", args: [], enabled: true },
    ],
  }),
);

mock.module("electron", {
  exports: {
    app: { getPath: () => dir },
    shell: { openExternal: async () => {} },
    safeStorage: {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => "gnome_libsecret",
      encryptString: (s) => Buffer.from(`ENC(${s})`, "utf8"),
      decryptString: (b) => {
        const match = /^ENC\((.*)\)$/s.exec(b.toString("utf8"));
        if (!match) throw new Error("not sealed by this store");
        return match[1];
      },
    },
  },
});

// AC1: a whole line written before the split one, so that a split line which
// became two entries would push it out of the two the panel shows.
const EARLIER = "KYB-709-EARLIER-r8t3";
const FIRST_HALF = "KYB-709-FIRST-HALF-r8t3";
const SECOND_HALF = "KYB-709-SECOND-HALF-r8t3";

// AC5: `é` is two bytes in UTF-8, 0xC3 0xA9. Every case cuts between them.
const CAFE = "café";
const E_ACUTE = Buffer.from("é", "utf8");
assert.equal(E_ACUTE.length, 2, "é is not two bytes in UTF-8");
const STDERR_LINE = `KYB-709-SAYS-${CAFE}-r8t3`;
const REPLACEMENT = "\uFFFD";

/** Two chunks of `text`, cut after the first byte of its first `é`. */
function cutInsideE(text) {
  const bytes = Buffer.from(text, "utf8");
  const at = bytes.indexOf(E_ACUTE) + 1;
  assert.ok(at > 0, `no é in ${text}`);
  return [bytes.subarray(0, at), bytes.subarray(at)];
}

/** Emit each chunk as its own `data` event, one turn of the loop apart, as separate reads arrive. */
function emitApart(stream, chunks, then) {
  const [first, ...rest] = chunks;
  setImmediate(() => {
    stream.emit("data", first);
    if (rest.length) emitApart(stream, rest, then);
    else if (then) setImmediate(then);
  });
}

const scripts = {
  // Says one whole line, then one line in two reads with the newline only in
  // the second, and exits without answering.
  "probe-709-split-line": (child) => {
    emitApart(
      child.stderr,
      [Buffer.from(`${EARLIER}\n${FIRST_HALF}`, "utf8"), Buffer.from(`${SECOND_HALF}\n`, "utf8")],
      () => child.emit("exit", 3, null),
    );
  },
  // Says one line containing `café`, cut inside the `é`, and exits.
  "probe-709-split-char-stderr": (child) => {
    emitApart(child.stderr, cutInsideE(`${STDERR_LINE}\n`), () => child.emit("exit", 3, null));
  },
};

/**
 * The stdout server speaks just enough MCP: it answers `initialize` with an
 * empty result, ignores the `initialized` notification, and answers anything
 * else with `{ text: "café" }`, its response cut inside the `é`.
 */
function answerOnStdout(child, request) {
  if (typeof request.id !== "number") return;
  if (request.method === "initialize") {
    emitApart(child.stdout, [Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: {} })}\n`, "utf8")]);
    return;
  }
  const response = `${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { text: CAFE } })}\n`;
  emitApart(child.stdout, cutInsideE(response));
}

const spawned = [];

mock.module("node:child_process", {
  exports: {
    spawn: (file, args, options) => {
      const child = new EventEmitter();
      child.file = file;
      child.args = args;
      child.options = options;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.killed = false;
      child.kill = () => {
        child.killed = true;
        return true;
      };
      const line = args.join(" ");
      const scripted = Object.entries(scripts).find(([command]) => line.includes(command))?.[1];
      const speaksMcp = line.includes("probe-709-split-char-stdout");
      let started = false;
      child.stdin = Object.assign(new EventEmitter(), {
        write: (data) => {
          if (speaksMcp) {
            for (const text of String(data).split("\n").filter(Boolean)) answerOnStdout(child, JSON.parse(text));
            return true;
          }
          // The stderr servers speak once, on the handshake, and exit.
          if (!started && scripted) {
            started = true;
            scripted(child);
          }
          return true;
        },
      });
      spawned.push(child);
      return child;
    },
  },
});

const { callServer, testServer } = await import("../src/main/localMcp.ts");

test("KYB-709 AC1: one stderr line arriving in two reads is one entry, the two parts joined", async () => {
  const result = await testServer("split-line");
  assert.equal(result.ok, false);
  // The panel shows the last two entries joined with " · ". One entry for the
  // split line leaves room for the line before it; two entries would show the
  // halves apart and push the earlier line out.
  assert.equal(
    result.error,
    `${EARLIER} · ${FIRST_HALF}${SECOND_HALF}`,
    `Test shows: ${result.error}`,
  );
});

test("KYB-709 AC5 stderr: a character cut across two reads arrives whole in the log", async () => {
  const result = await testServer("split-char-stderr");
  assert.equal(result.ok, false);
  assert.equal(result.error.includes(REPLACEMENT), false, `Test shows a replacement character: ${result.error}`);
  // Exactly the one line: a split into two entries would show " · " inside it.
  assert.equal(result.error, STDERR_LINE, `Test shows: ${result.error}`);
});

test("KYB-709 AC5 stdout: a response cut inside a character resolves with exactly that text", async () => {
  const result = await callServer({ serverId: "split-char-stdout", method: "probe/text", timeoutMs: 5_000 });
  assert.deepEqual(result, { text: CAFE }, `the call resolved with ${JSON.stringify(result)}`);
  assert.equal(result.text.includes(REPLACEMENT), false);
});
