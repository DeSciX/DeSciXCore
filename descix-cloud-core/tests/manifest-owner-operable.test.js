/**
 * Conformance for the manifest command-entry key table (src/manifest/index.js MANIFEST_COMMAND_KEYS) and
 * the ownerOperable flag: a boolean per command, valid only on a mutating command. A read-only command
 * flagged ownerOperable is refused at manifest validation and when a service builds its manifest.
 *
 * Driven off the exported key table, so a key added to a command entry without joining the table (or the
 * reverse) fails here.
 *
 * Run: node --test tests/manifest-owner-operable.test.js  (from descix-cloud-core/)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as manifestModule from '../src/manifest/index.js';

const { MANIFEST_COMMAND_KEYS, MANIFEST_COMMAND_BOOLEAN_KEYS, MANIFEST_COMMAND_META_KEYS, MANIFEST_COMMAND_KEY_TABLE, validateManifest, buildManifestFromHandlers } = manifestModule;

const manifestWith = (entry) => ({ service: { name: 'svc' }, commands: { do_it: { description: 'does it', ...entry } } });

test('the command-entry key table is exported, frozen, and names ownerOperable', () => {
    assert.ok(Array.isArray(MANIFEST_COMMAND_KEYS), 'MANIFEST_COMMAND_KEYS is exported');
    assert.ok(Object.isFrozen(MANIFEST_COMMAND_KEYS));
    assert.ok(MANIFEST_COMMAND_KEYS.includes('ownerOperable'));
    // the keys Cloud's registration builder (buildExternalCommandEntry) reads, plus the ones the builder here writes
    assert.deepEqual([...MANIFEST_COMMAND_KEYS].sort(), [
        'description', 'guestAllowed', 'handler', 'inputSchema', 'isProxy', 'mcp', 'mutating',
        'ownerOperable', 'requiredPermissions', 'serviceAccountOnly', 'visibility',
    ]);
    assert.deepEqual(Object.keys(MANIFEST_COMMAND_KEY_TABLE), [...MANIFEST_COMMAND_KEYS]);
});

test('every boolean key of the table is a key of the table', () => {
    for (const key of MANIFEST_COMMAND_BOOLEAN_KEYS) assert.ok(MANIFEST_COMMAND_KEYS.includes(key), key);
    assert.ok(MANIFEST_COMMAND_BOOLEAN_KEYS.includes('ownerOperable'));
});

test('every boolean key of the table refuses a non-boolean value, loudly, naming the command and key', () => {
    for (const key of MANIFEST_COMMAND_BOOLEAN_KEYS) {
        for (const bad of ['false', 'true', 0, 1, null, {}]) {
            const r = validateManifest(manifestWith({ [key]: bad }));
            assert.equal(r.valid, false, `${key}=${JSON.stringify(bad)}`);
            assert.match(r.errors.join('\n'), new RegExp(`command 'do_it': ${key} must be a boolean`));
        }
        assert.equal(validateManifest(manifestWith({ [key]: false })).valid, true, `${key}=false`);
    }
});

test('the other typed keys refuse a wrong type: mutating "false" is no longer read-only by accident', () => {
    assert.equal(validateManifest(manifestWith({ mutating: 'false' })).valid, false);
    assert.equal(validateManifest(manifestWith({ visibility: 'secret' })).valid, false);
    assert.equal(validateManifest(manifestWith({ requiredPermissions: 'APP_ADMIN' })).valid, false);
    assert.equal(validateManifest(manifestWith({ requiredPermissions: ['APP_ADMIN'], visibility: 'admin', handler: 'h', inputSchema: { type: 'object' } })).valid, true);
    assert.equal(validateManifest(manifestWith({ inputSchema: [] })).valid, false);
    assert.equal(validateManifest({ service: { name: 's' }, commands: { x: null } }).valid, false, 'a null entry is refused, not a crash');
});

test('ownerOperable: true on a mutating command, explicit or defaulted, is valid', () => {
    assert.equal(validateManifest(manifestWith({ ownerOperable: true, mutating: true })).valid, true);
    assert.equal(validateManifest(manifestWith({ ownerOperable: true })).valid, true, 'mutating defaults to true');
    assert.equal(validateManifest(manifestWith({ ownerOperable: false, mutating: false })).valid, true, 'false is never an error');
});

test('ownerOperable: true on a read-only command is refused at validation, naming the command', () => {
    const r = validateManifest(manifestWith({ ownerOperable: true, mutating: false }));
    assert.equal(r.valid, false);
    assert.match(r.errors.join('\n'), /command 'do_it': ownerOperable is valid only on a mutating command/);
});

test('ownerOperable must be a boolean: every other value is refused', () => {
    for (const bad of ['true', 1, 0, null, {}, []]) {
        const r = validateManifest(manifestWith({ ownerOperable: bad }));
        assert.equal(r.valid, false, JSON.stringify(bad));
        assert.match(r.errors.join('\n'), /ownerOperable must be a boolean/);
    }
});

test('a manifest built from handlers carries ownerOperable from the command meta, and refuses a read-only flagged command', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-operable-'));
    fs.writeFileSync(path.join(dir, 'h.js'), '/** does it */\nexport async function do_it() {}\n/** reads it */\nexport async function read_it() {}\n');
    const base = { name: 'svc', version: '1', handlers: { do_it: 'h.js', read_it: 'h.js' }, handlerDir: dir, visibilityOf: () => 'public' };
    try {
        const ok = await buildManifestFromHandlers({ ...base, metaOverlay: { do_it: { description: 'does it', mutating: true, ownerOperable: true }, read_it: { description: 'reads it' } } });
        assert.equal(ok.commands.do_it.ownerOperable, true);
        assert.equal('ownerOperable' in ok.commands.read_it, false, 'absent when not declared');
        assert.equal(validateManifest(ok).valid, true);
        await assert.rejects(
            buildManifestFromHandlers({ ...base, metaOverlay: { read_it: { mutating: false, ownerOperable: true } } }),
            /command 'read_it': ownerOperable is valid only on a mutating command/,
        );
        await assert.rejects(
            buildManifestFromHandlers({ ...base, metaOverlay: { do_it: { ownerOperable: 'yes' } } }),
            /ownerOperable must be a boolean/,
        );
        await assert.rejects(
            buildManifestFromHandlers({ ...base, metaOverlay: { do_it: { mutating: 'false' } } }),
            /mutating must be a boolean/,
        );
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('the builder carries only keys of the table: a meta key outside the table is refused, and every meta key is carried', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-operable-'));
    fs.writeFileSync(path.join(dir, 'h.js'), '/** does it */\nexport async function do_it() {}\n');
    const base = { name: 'svc', version: '1', handlers: { do_it: 'h.js' }, handlerDir: dir, visibilityOf: () => 'admin', guestCommands: new Set(['do_it']) };
    const samples = { description: 'meta words', inputSchema: { type: 'object', properties: {} }, mcp: true, mutating: true, ownerOperable: true };
    try {
        assert.deepEqual(Object.keys(samples).sort(), [...MANIFEST_COMMAND_META_KEYS].sort(), 'fixture: one sample per meta key');
        const built = await buildManifestFromHandlers({ ...base, metaOverlay: { do_it: samples } });
        const entry = built.commands.do_it;
        for (const key of Object.keys(entry)) assert.ok(MANIFEST_COMMAND_KEYS.includes(key), `the builder carried '${key}', which the key table lacks`);
        for (const key of MANIFEST_COMMAND_META_KEYS) assert.deepEqual(entry[key], samples[key], `meta key ${key} is carried`);
        assert.equal(validateManifest(built).valid, true);
        for (const key of ['requiredPermissions', 'rogue']) {
            await assert.rejects(
                buildManifestFromHandlers({ ...base, metaOverlay: { do_it: { ...samples, [key]: ['x'] } } }),
                new RegExp(`meta carries ${key}`),
            );
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
