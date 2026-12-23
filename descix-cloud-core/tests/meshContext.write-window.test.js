/**
 * Conformance for `write_window` in the signed `_descix` mesh context: the verdict the platform gate
 * ferries to a service when it admitted a connector write under an open write window. Driven off the
 * exported MESH_CTX_FIELDS and WRITE_WINDOW_FIELDS tables.
 *
 * Run: node --test tests/meshContext.write-window.test.js  (from descix-cloud-core/)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import * as mesh from '../src/meshContext.js';
import fs from 'node:fs';

const { MESH_CTX_FIELDS, WRITE_WINDOW_FIELDS, normalizeMeshContext, serializeMeshContext, buildOutboundMeshHeaders, verifyMeshContext, requireWriteWindow, appWriteWindowScope, isWriteWindowScope } = mesh;

const keys = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const WINDOW = { id: 'win_1', scope: 'app:fatswarm', expires_at: Date.now() + 600_000 };
const USER = { id: 'u_1', email: 'a@b.c', wallet_address: '0xabc' };

test('write_window is in the exported key table, and the table names its three fields', () => {
    assert.ok(MESH_CTX_FIELDS.includes('write_window'));
    assert.deepEqual([...WRITE_WINDOW_FIELDS], ['id', 'scope', 'expires_at']);
    assert.ok(Object.isFrozen(WRITE_WINDOW_FIELDS));
});

test('normalizeMeshContext fills write_window null when absent, exactly the contract key set', () => {
    const bag = normalizeMeshContext({});
    assert.equal(bag.write_window, null);
    assert.deepEqual(Object.keys(bag).sort(), [...MESH_CTX_FIELDS].sort());
});

test('normalizeMeshContext keeps a window as exactly WRITE_WINDOW_FIELDS (platform and app scopes)', () => {
    const bag = normalizeMeshContext({ write_window: WINDOW });
    assert.deepEqual(Object.keys(bag.write_window).sort(), [...WRITE_WINDOW_FIELDS].sort());
    assert.deepEqual(bag.write_window, WINDOW);
    assert.equal(normalizeMeshContext({ write_window: { ...WINDOW, scope: 'platform' } }).write_window.scope, 'platform');
});

test('a malformed window throws, never dropped and never ferried', () => {
    const bad = [
        'win', [], { ...WINDOW, id: '' }, { ...WINDOW, id: 5 }, { ...WINDOW, scope: 'app:' }, { ...WINDOW, scope: 'app' },
        { ...WINDOW, scope: 'community:x' }, { ...WINDOW, scope: 'app:a b' }, { ...WINDOW, expires_at: '2026-12-08T00:00:00Z' },
        { ...WINDOW, expires_at: NaN }, { ...WINDOW, expires_at: 0 }, { ...WINDOW, expires_at: -5 }, { ...WINDOW, expires_at: 1.5 },
        { ...WINDOW, expires_at: Infinity }, { ...WINDOW, scope: 'app:-x' }, { ...WINDOW, scope: 'app:a/b' }, { ...WINDOW, scope: 'app:' + 'a'.repeat(300) }, { id: 'w', scope: 'platform' }, { ...WINDOW, extra: 1 },
    ];
    for (const w of bad) {
        assert.throws(() => normalizeMeshContext({ write_window: w }), (e) => e.code === 'MESH_CTX_BAD_WRITE_WINDOW', JSON.stringify(w));
    }
});

test('the window is inside the signed bytes: a signed window verifies, and altering or stripping it invalidates', () => {
    const opts = { privateKeyPem: keys.privateKey, keyId: 'k1' };
    const { signedContext, headers } = buildOutboundMeshHeaders({ user: USER, serviceId: 's', write_window: WINDOW }, opts);
    const verify = (bag) => verifyMeshContext(bag, headers['x-descix-ctx-signature'], { publicKeyPem: keys.publicKey, keyId: 'k1', presentedKeyId: 'k1' });
    assert.deepEqual(signedContext.write_window, WINDOW);
    assert.equal(verify(signedContext).valid, true);
    assert.equal(verify({ ...signedContext, write_window: { ...WINDOW, scope: 'platform' } }).valid, false, 'scope altered');
    assert.equal(verify({ ...signedContext, write_window: { ...WINDOW, expires_at: WINDOW.expires_at + 1 } }).valid, false, 'expiry altered');
    assert.equal(verify({ ...signedContext, write_window: null }).valid, false, 'window stripped');
});

test('a bag with no window serializes without the key, so signer and verifier on different versions still agree', () => {
    const bag = normalizeMeshContext({ user: USER, serviceId: 's' });
    const wire = serializeMeshContext(bag);
    assert.equal(JSON.parse(wire).write_window, undefined);
    assert.deepEqual(Object.keys(JSON.parse(wire)).sort(), MESH_CTX_FIELDS.filter((k) => k !== 'write_window').sort());
    // a bag signed before the field existed (no key at all) verifies under the same bytes
    const legacy = { ...bag };
    delete legacy.write_window;
    assert.equal(serializeMeshContext(legacy), wire);
});

test('the scope rule is the registry app-id rule (naming), not a second pattern', () => {
    for (const id of ['daita', 'egpt-fatswarm', 'descix_ssgpod', 'daita-aB_9']) assert.equal(isWriteWindowScope(`app:${id}`), true, id);
    for (const id of ['', '-x', 'a b', 'a:b', 'a.b']) assert.equal(isWriteWindowScope(`app:${id}`), false, id);
    assert.equal(isWriteWindowScope('platform'), true);
    assert.equal(isWriteWindowScope('Platform'), false);
    assert.equal(appWriteWindowScope('egpt-fatswarm'), 'app:egpt-fatswarm');
    assert.throws(() => appWriteWindowScope('a b'), (e) => e.code === 'MESH_CTX_BAD_WRITE_WINDOW');
});

test('a malformed window keeps its own code through verify, not the generic VERIFY_ERROR', () => {
    const opts = { privateKeyPem: keys.privateKey, keyId: 'k1' };
    const { signedContext, headers } = buildOutboundMeshHeaders({ user: USER, serviceId: 's', write_window: WINDOW }, opts);
    const r = verifyMeshContext({ ...signedContext, write_window: { ...WINDOW, scope: 'nope' } }, headers['x-descix-ctx-signature'],
        { publicKeyPem: keys.publicKey, keyId: 'k1', presentedKeyId: 'k1' });
    assert.equal(r.valid, false);
    assert.equal(r.code, 'MESH_CTX_BAD_WRITE_WINDOW');
});

// ── requireWriteWindow: the one accessor an app service uses ─────────────────────────────────────

const reqWith = (write_window, verified = true) => ({ meshContextVerified: verified, body: { _descix: { write_window } } });
const codeOf = (fn) => { try { fn(); } catch (e) { return e.code; } return null; };

test('requireWriteWindow returns the window for this app while it is open', () => {
    const w = requireWriteWindow(reqWith(WINDOW), 'fatswarm');
    assert.deepEqual(w, WINDOW);
});

test('requireWriteWindow fails loud: unverified context, none, another scope, platform scope, expired, malformed', () => {
    assert.equal(codeOf(() => requireWriteWindow(reqWith(WINDOW, false), 'fatswarm')), 'MESH_CTX_UNVERIFIED');
    assert.equal(codeOf(() => requireWriteWindow({ body: { _descix: { write_window: WINDOW } } }, 'fatswarm')), 'MESH_CTX_UNVERIFIED', 'no stamp at all');
    assert.equal(codeOf(() => requireWriteWindow(reqWith(WINDOW, 'true'), 'fatswarm')), 'MESH_CTX_UNVERIFIED', 'only true is verified');
    assert.equal(codeOf(() => requireWriteWindow(reqWith(null), 'fatswarm')), 'WRITE_WINDOW_REQUIRED');
    assert.equal(codeOf(() => requireWriteWindow(reqWith(undefined), 'fatswarm')), 'WRITE_WINDOW_REQUIRED');
    assert.equal(codeOf(() => requireWriteWindow({ meshContextVerified: true, body: {} }, 'fatswarm')), 'WRITE_WINDOW_REQUIRED');
    assert.equal(codeOf(() => requireWriteWindow(reqWith(WINDOW), 'other')), 'WRITE_WINDOW_SCOPE');
    assert.equal(codeOf(() => requireWriteWindow(reqWith({ ...WINDOW, scope: 'platform' }), 'fatswarm')), 'WRITE_WINDOW_SCOPE', 'a platform window is not an app window');
    assert.equal(codeOf(() => requireWriteWindow(reqWith({ ...WINDOW, expires_at: 1000 }), 'fatswarm')), 'WRITE_WINDOW_EXPIRED');
    assert.equal(codeOf(() => requireWriteWindow(reqWith(WINDOW), 'fatswarm', { now: WINDOW.expires_at })), 'WRITE_WINDOW_EXPIRED', 'expires_at itself is closed');
    assert.equal(codeOf(() => requireWriteWindow(reqWith({ id: 'x' }), 'fatswarm')), 'MESH_CTX_BAD_WRITE_WINDOW');
    assert.equal(codeOf(() => requireWriteWindow(reqWith(WINDOW), 'a b')), 'MESH_CTX_BAD_WRITE_WINDOW', 'a bad app id');
});

test('end to end: the verifier stamps the request, and the accessor admits only a window the signature covers', () => {
    const opts = { privateKeyPem: keys.privateKey, keyId: 'k1' };
    const { signedContext, headers } = buildOutboundMeshHeaders({ user: USER, serviceId: 's', write_window: WINDOW }, opts);
    const run = (bag) => {
        const req = { body: { _descix: bag }, headers: { 'x-descix-ctx-signature': headers['x-descix-ctx-signature'], 'x-descix-ctx-key-id': 'k1' } };
        const mw = mesh.createMeshContextVerifier({ mode: 'warn', publicKeyPem: keys.publicKey, keyId: 'k1', logger: { warn() {} } });
        mw(req, {}, () => {});
        return req;
    };
    assert.deepEqual(requireWriteWindow(run(signedContext), 'fatswarm'), WINDOW);
    const forged = run({ ...signedContext, write_window: { ...WINDOW, scope: 'app:other' } });
    assert.equal(forged.meshContextVerified, false);
    assert.equal(codeOf(() => requireWriteWindow(forged, 'other')), 'MESH_CTX_UNVERIFIED', 'a forged window is refused even in warn mode');
});

test('the package index re-exports the write-window contract from its one owner (source check: the index needs the GCP deps to load)', () => {
    const src = fs.readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
    const block = src.slice(src.indexOf('export {\n    MESH_CTX_FIELDS'), src.indexOf("} from './meshContext.js'"));
    assert.match(block, /\bWRITE_WINDOW_FIELDS,/);
    for (const name of ['WRITE_WINDOW_PLATFORM_SCOPE', 'appWriteWindowScope', 'isWriteWindowScope', 'requireWriteWindow']) {
        assert.match(block, new RegExp(`\\b${name},`), name);
        assert.equal(typeof mesh[name] === 'string' || typeof mesh[name] === 'function', true, `${name} is exported by the owner`);
    }
});

test('parseWriteWindowScope: the one scope parser (naming); the mesh module re-exports it', async () => {
    const naming = await import('../src/naming/index.js');
    assert.equal(mesh.parseWriteWindowScope, naming.parseWriteWindowScope);
    assert.equal(mesh.isWriteWindowScope, naming.isWriteWindowScope);
    assert.equal(mesh.WRITE_WINDOW_PLATFORM_SCOPE, naming.WRITE_WINDOW_PLATFORM_SCOPE);
    assert.deepEqual(mesh.parseWriteWindowScope('platform'), { kind: 'platform', appId: null });
    assert.deepEqual(mesh.parseWriteWindowScope('app:descix_ssgpod'), { kind: 'app', appId: 'descix_ssgpod' });
    assert.deepEqual(mesh.parseWriteWindowScope(appWriteWindowScope('daita-AbC_9')), { kind: 'app', appId: 'daita-AbC_9' });
    for (const bad of ['app:', 'app', 'apps:x', 'app:a b', 'app:-x', '', null, 5]) assert.equal(mesh.parseWriteWindowScope(bad), null, String(bad));
});
