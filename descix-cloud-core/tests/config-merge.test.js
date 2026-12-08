/** Config-layer merge rule: unit edge cases + conformance with CloudConfig._mergeConfig. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';

import { createCloudConfig, _resetCloudConfigForTests } from '../src/config.js';
import { mergeConfigLayers, mergeConfigInto } from '../src/configMerge.js';
import * as pub from '../src/index.js';

const BOOL = createRequire(import.meta.url)('../config-schema.json').boolean_keys.keys;

test('first write wins: earlier layer beats later', () => {
    assert.deepEqual(mergeConfigLayers([{ A: 1 }, { A: 2, B: 3 }]), { A: 1, B: 3 });
});
test('null on the target counts as unset; undefined too', () => {
    assert.deepEqual(mergeConfigLayers([{ A: null, B: undefined }, { A: 2, B: 3 }]), { A: 2, B: 3 });
});
test('a null from a later layer does not beat a set value, and fills an absent key', () => {
    assert.deepEqual(mergeConfigLayers([{ A: 1 }, { A: null, B: null }]), { A: 1, B: null });
});
test('falsy but set values (0, "", false) are kept', () => {
    assert.deepEqual(mergeConfigLayers([{ A: 0, B: '', C: false }, { A: 1, B: 'x', C: true }]), { A: 0, B: '', C: false });
});
test('_-prefixed keys are skipped', () => {
    assert.deepEqual(mergeConfigLayers([{ _comment: 'x', A: 1 }]), { A: 1 });
});
test('nested objects are taken whole, not deep-merged', () => {
    const o = { x: 1 };
    const out = mergeConfigLayers([{ N: o }, { N: { y: 2 } }]);
    assert.equal(out.N, o);
});
test('boolean keys: string coerces, non-string passes, only for listed keys', () => {
    const k = BOOL[0];
    assert.equal(mergeConfigLayers([{ [k]: 'true' }], BOOL)[k], true);
    assert.equal(mergeConfigLayers([{ [k]: 'false' }], BOOL)[k], false);
    assert.equal(mergeConfigLayers([{ [k]: 1 }], BOOL)[k], 1);
    assert.equal(mergeConfigLayers([{ OTHER: 'true' }], BOOL).OTHER, 'true');
    assert.equal(mergeConfigLayers([{ [k]: 'true' }])[k], 'true', 'no boolean keys given, no coercion');
});
test('mergeConfigInto mutates and returns the target', () => {
    const t = { A: 1 };
    assert.equal(mergeConfigInto(t, { B: 2 }), t);
    assert.equal(t.B, 2);
});
test('public entry exports the owner', () => {
    assert.equal(pub.mergeConfigLayers, mergeConfigLayers);
    assert.equal(pub.mergeConfigInto, mergeConfigInto);
});

test('conformance: CloudConfig._mergeConfig result equals mergeConfigLayers on the same layers', async (t) => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cloud-core-merge-'));
    await fsp.writeFile(path.join(dir, 'defaults-config.json'), '{}');
    _resetCloudConfigForTests();
    const cfg = createCloudConfig({ rootPath: dir });
    t.after(async () => { _resetCloudConfigForTests(); await fsp.rm(dir, { recursive: true, force: true }); });

    const k = BOOL[0];
    const layers = [
        { ZZ_A: 'env', ZZ_NULL: null, _skip: 'x', [k]: 'true', ZZ_NEST: { a: 1 } },
        { ZZ_A: 'defaults', ZZ_NULL: 'fill', ZZ_B: 'd', ZZ_NEST: { b: 2 }, [BOOL[1]]: 'false' },
    ];
    const keys = ['ZZ_A', 'ZZ_NULL', 'ZZ_B', 'ZZ_NEST', '_skip', k, BOOL[1]];
    for (const key of keys) assert.equal(cfg[key], undefined, `precondition ${key}`);
    for (const l of layers) cfg._mergeConfig(l);
    const expected = mergeConfigLayers(layers, BOOL);
    for (const key of keys) assert.deepEqual(cfg[key], expected[key], key);
    assert.ok('ZZ_A' in expected && !('_skip' in expected), 'fixture exercises the rule');
});
