/**
 * `@descix/app-sdk/powch-origin`: the light subpath a production backend imports for POWCH_APP_ID.
 *
 * The owner stays src/powch/powchOrigin.js; `@descix/app-sdk/dev` re-exports POWCH_APP_ID from the same
 * place. A backend must not load the dev toolkit (gateway, Vite config) just to learn which app is Powch,
 * so this entry is the file itself: plain ESM, no imports, no browser globals, no side effects.
 *
 * Run: `node --test tests/powch-origin-export.test.js` from descix-app-sdk/.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SDK = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOOK = path.join(SDK, 'tests', 'helpers', 'module-graph-hook.mjs');
const pkg = JSON.parse(fs.readFileSync(path.join(SDK, 'package.json'), 'utf8'));

/** The module files a fresh node process loads to resolve `specifier` from inside this package. */
function graphOf(specifier) {
  const r = spawnSync(process.execPath, ['--import', HOOK, '--input-type=module', '-e', `await import(${JSON.stringify(specifier)})`],
    { cwd: SDK, encoding: 'utf8' });
  assert.equal(r.status, 0, `import(${specifier}) failed:\n${r.stderr}`);
  return r.stdout.split('\n').filter((l) => l.startsWith('GRAPH ')).map((l) => l.slice(6))
    .filter((u) => !u.includes('[eval'))
    .map((u) => path.relative(SDK, new URL(u).pathname));
}

test('the export is declared, points at the owner file, and src ships in the tarball', () => {
  assert.equal(pkg.exports['./powch-origin'], './src/powch/powchOrigin.js');
  assert.ok(pkg.files.includes('src'));
  assert.ok(fs.existsSync(path.join(SDK, 'src', 'powch', 'powchOrigin.js')));
});

test('it exposes POWCH_APP_ID and the pure helpers, and nothing else', async () => {
  const m = await import('@descix/app-sdk/powch-origin');
  assert.deepEqual(Object.keys(m).sort(),
    ['POWCH_APP_ID', 'normalizePowchUrl', 'powchUrlFromBuild', 'powchUrlUnknownMessage', 'requirePowchUrl']);
  assert.equal(m.POWCH_APP_ID, 'powch');
  assert.equal(m.normalizePowchUrl('https://p.example'), 'https://p.example/');
  assert.equal(m.powchUrlFromBuild(), null, 'no build define in Node: null, not a throw');
  assert.throws(() => m.requirePowchUrl(null, 'probe'), /Powch's origin is unknown/);
});

test('POWCH_APP_ID is the same value through the light entry and through ./dev', async () => {
  const light = await import('@descix/app-sdk/powch-origin');
  const dev = await import('@descix/app-sdk/dev');
  assert.equal(typeof dev.POWCH_APP_ID, 'string');
  assert.equal(dev.POWCH_APP_ID, light.POWCH_APP_ID);
});

test('loading it pulls in exactly that one file: no other module of the package', () => {
  assert.deepEqual(graphOf('@descix/app-sdk/powch-origin'), [path.join('src', 'powch', 'powchOrigin.js')]);
});

test('NEGATIVE CONTROL: the same hook shows the dev entry pulling in many modules', () => {
  const g = graphOf('@descix/app-sdk/dev');
  assert.ok(g.length > 3, `dev graph has ${g.length} module(s); the hook measures nothing if it cannot see them`);
  assert.ok(g.includes(path.join('src', 'powch', 'powchOrigin.js')));
});

test('the owner file has no import, require, browser global or process access', () => {
  const src = fs.readFileSync(path.join(SDK, 'src', 'powch', 'powchOrigin.js'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
  assert.equal(/^\s*import\s|\brequire\(|\bimport\(/m.test(src), false, 'no imports');
  assert.equal(/\b(window|document|navigator|localStorage|sessionStorage|process)\b/.test(src), false, 'no globals');
});
