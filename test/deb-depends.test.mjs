// KYB-674: the .deb's declared dependencies.
//
// Setting build.deb.depends REPLACES electron-builder's default list rather
// than adding to it, so the list must restate the defaults. Dropping one of
// them, or the list itself, would build a package that installs cleanly and
// then fails to start on a system that lacks the library, with the cause
// visible only from a terminal.
//
// What it does NOT cover: the packaged Depends field, or apt resolving it.
// Only a real packaging run and an install produce those; the ticket's
// minimal-install criterion measures them.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))
const depends = pkg.build?.deb?.depends

// electron-builder 25.1.8's default deb dependencies, as its bundled
// app-builder passes them to fpm.
const ELECTRON_BUILDER_DEFAULTS = [
  'libgtk-3-0',
  'libnotify4',
  'libnss3',
  'libxss1',
  'libxtst6',
  'xdg-utils',
  'libatspi2.0-0',
  'libuuid1',
  'libsecret-1-0'
]

test('build.deb.depends is set, so it is what the package declares', () => {
  assert.ok(Array.isArray(depends), 'build.deb.depends must be an array')
})

test('build.deb.depends keeps every electron-builder default it replaces', () => {
  for (const name of ELECTRON_BUILDER_DEFAULTS) {
    assert.ok(depends.includes(name), `missing default dependency ${name}`)
  }
})

test('the Electron binary\'s ALSA and GBM libraries are declared', () => {
  // libasound.so.2: libasound2t64 on Ubuntu 24.04 and later, a real
  // libasound2 before that. libgbm.so.1 otherwise arrives only as a
  // Recommends of other packages.
  assert.ok(depends.includes('libasound2t64 | libasound2'), 'ALSA is not declared')
  assert.ok(depends.includes('libgbm1'), 'libgbm1 is not declared')
})
