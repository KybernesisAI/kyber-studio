import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * KYB-718: the Developer menu (Reload, Force Reload, Toggle Developer Tools) is
 * for builds made on purpose with KYBER_STUDIO_DEV_MENU=1, and must never reach
 * a release. test/app-menu.test.mjs checks the template; this checks the two
 * ways it could still ship:
 *
 * - AC3: the real build, run without the flag, contains no developer role and
 *   no reload-key listener at all. The same build run WITH the flag must
 *   contain them, so this test can fail, and so the `define` in
 *   electron.vite.config.ts is known to reach src/main/appMenu.ts under the
 *   name it uses.
 * - AC4: no workflow in .github/workflows sets the flag.
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ELECTRON_VITE = join(ROOT, "node_modules/electron-vite/bin/electron-vite.js");
const FLAG = "KYBER_STUDIO_DEV_MENU";

/** Build into a temporary folder and return the main bundle's text. */
function buildMain(flag) {
  const outDir = mkdtempSync(join(tmpdir(), "kyb-718-build-"));
  try {
    const env = { ...process.env };
    delete env[FLAG];
    if (flag !== undefined) env[FLAG] = flag;
    const run = spawnSync(process.execPath, [ELECTRON_VITE, "build", "--outDir", outDir, "--logLevel", "error"], {
      cwd: ROOT,
      env,
      encoding: "utf8",
    });
    assert.equal(run.status, 0, `electron-vite build failed:\n${run.stdout}\n${run.stderr}`);
    const main = join(outDir, "main");
    return readdirSync(main)
      .filter((name) => name.endsWith(".js") || name.endsWith(".cjs") || name.endsWith(".mjs"))
      .map((name) => readFileSync(join(main, name), "utf8"))
      .join("\n");
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

// The three developer-menu markers, and `reloadIgnoringCache`, which only the
// reload-key listener calls.
const DEVELOPER_ONLY = ["toggleDevTools", "forceReload", '"Developer"', "reloadIgnoringCache"];

test("KYB-718 AC3: a build without the flag contains no Developer menu or reload keys; a build with it does", () => {
  const release = buildMain(undefined);
  for (const needle of DEVELOPER_ONLY) {
    assert.ok(!release.includes(needle), `an unflagged build contains ${needle}`);
  }
  // A value other than 1 is not the flag.
  const notOne = buildMain("true");
  for (const needle of DEVELOPER_ONLY) {
    assert.ok(!notOne.includes(needle), `${FLAG}=true built ${needle}; only 1 should`);
  }

  const developer = buildMain("1");
  for (const needle of DEVELOPER_ONLY) {
    assert.ok(developer.includes(needle), `${FLAG}=1 built no ${needle}, so the flag does not reach it`);
  }
});

/** Every workflow file that mentions the flag. */
function workflowsSettingFlag(files) {
  return files.filter(({ text }) => text.includes(FLAG)).map(({ name }) => name);
}

test("KYB-718 AC4: no workflow sets the developer-menu flag", () => {
  const dir = join(ROOT, ".github/workflows");
  const files = readdirSync(dir).map((name) => ({ name, text: readFileSync(join(dir, name), "utf8") }));
  assert.ok(files.length > 0, "no workflow files found, so this check checks nothing");
  assert.deepEqual(workflowsSettingFlag(files), []);
});

test("KYB-718 AC4: the workflow check catches a workflow that sets the flag", () => {
  const files = [
    { name: "release.yml", text: "jobs:\n  build:\n    env:\n      KYBER_STUDIO_DEV_MENU: 1\n" },
    { name: "ci.yml", text: "jobs: {}\n" },
  ];
  assert.deepEqual(workflowsSettingFlag(files), ["release.yml"]);
});
