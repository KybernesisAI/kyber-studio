import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * KYB-715: `localAccessGranted` answers `true` or `false` only when the control
 * plane answered with its grant list, and `null` when it could not be asked or
 * did not answer.
 *
 * Driven for real against a stubbed `fetch`, with a stored session that
 * carries a bundle, as `manage-timeout.test.mjs` does. The no-session case
 * signs out first, so it runs last.
 */

const dir = mkdtempSync(join(tmpdir(), "kyb-local-access-granted-"));

mock.module("electron", {
  exports: {
    app: { getPath: () => dir },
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
    shell: { openExternal: async () => {} },
  },
});

const { localAccessGranted, signOut } = await import("../src/main/controlPlane.ts");

function jwt(claims) {
  return `header.${Buffer.from(JSON.stringify(claims), "utf8").toString("base64url")}.signature`;
}
const exp = Math.floor(Date.now() / 1000) + 3600;
writeFileSync(
  join(dir, "session.bin"),
  Buffer.from(
    `ENC(${JSON.stringify({
      token: jwt({ email: "someone@example.com", exp }),
      refreshToken: "refresh-1",
      expiresAt: Date.now() + 3_600_000,
      email: "someone@example.com",
      bundle: jwt({ exp }),
    })})`,
    "utf8",
  ),
);

/** Ask about agent "a" with `fetch` doing `answer` for every request; returns the answer and the URLs asked. */
async function ask(answer) {
  const urls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    return answer();
  };
  try {
    return { result: await localAccessGranted("a"), urls };
  } finally {
    globalThis.fetch = realFetch;
  }
}

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("AC5: a 200 whose grants hold the agent answers true", async () => {
  const { result, urls } = await ask(() => json({ grants: [{ agent: "b" }, { agent: "a" }] }));
  assert.equal(result, true);
  assert.ok(urls.some((u) => u.includes("/api/local-exec/grant")), `asked ${urls.join(", ")}`);
});

test("AC5: a 200 whose grants do not hold the agent answers false", async () => {
  const { result } = await ask(() => json({ grants: [{ agent: "b" }] }));
  assert.equal(result, false);
});

test("AC5: a 200 with no grants answers false", async () => {
  const { result } = await ask(() => json({}));
  assert.equal(result, false);
});

test("AC4: a 500 answers null, not false", async () => {
  const { result } = await ask(() => json({ error: "boom" }, 500));
  assert.equal(result, null);
});

test("AC4: a fetch that rejects answers null, not false", async () => {
  const { result } = await ask(() => {
    throw new TypeError("fetch failed");
  });
  assert.equal(result, null);
});

test("AC4: a 200 whose body is not JSON answers null, not false", async () => {
  const { result } = await ask(() => new Response("<html>gateway</html>", { status: 200, headers: { "content-type": "text/html" } }));
  assert.equal(result, null);
});

test("AC4: no session answers null, not false", async () => {
  signOut();
  const { result, urls } = await ask(() => json({ grants: [{ agent: "a" }] }));
  assert.equal(result, null);
  assert.ok(!urls.some((u) => u.includes("/api/local-exec/grant")), "the grant list was asked for with no session");
});
