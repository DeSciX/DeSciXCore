/**
 * A session document's id IS the live access token. No log line and no thrown error text from the session
 * store may carry it, whatever failed: the CacheFirestore helpers name a session doc by secretPath, scrub the
 * token out of the store's own error text, and the session owner's own store operations throw
 * UserSessionStoreError (no path, no cause).
 *
 * Hermetic: CacheFirestore's `db` getter is a stub whose every operation fails with a Firestore-style message
 * that names the full document path. Run (from descix-cloud-core/): node --test tests/session-store-log-redaction.test.js
 */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import util from 'node:util';
import { CacheFirestore, UserSession, UserSessionStoreError, FirestoreCollections } from '../src/index.js';

const TOKEN = 'live-root-token-0f9c2e7a-4d1b-48e0-9b2a-5c7d11aa22bb';
const USER = 'user-9';
const SESSIONS = FirestoreCollections.USER_SESSIONS(USER);
const realDb = Object.getOwnPropertyDescriptor(CacheFirestore.prototype, 'db');
const logs = [];
const orig = {};
let failure;

const fullPath = (id) => `projects/p/databases/d/documents/${SESSIONS}/${id}`;
const boom = (id) => Object.assign(new Error(`${failure.code} ${failure.text}: ${fullPath(id)}`), { code: failure.code });

function install() {
    const docRef = (path, id) => ({
        get: async () => { throw boom(id); },
        set: async () => { throw boom(id); },
        update: async () => { throw boom(id); },
        create: async () => { throw boom(id); },
        delete: async () => { throw boom(id); },
        path: `${path}/${id}`,
    });
    const stub = {
        collection: (path) => ({ doc: (id) => docRef(path, id), where: () => ({ limit: () => ({ get: async () => { throw boom('x'); } }), get: async () => { throw boom('x'); } }) }),
        runTransaction: async () => { throw boom(TOKEN); },
        recursiveDelete: async () => { throw boom(TOKEN); },
    };
    Object.defineProperty(CacheFirestore.prototype, 'db', { configurable: true, get: () => stub });
}

beforeEach(() => {
    logs.length = 0;
    failure = { code: 14, text: 'UNAVAILABLE' };
    for (const m of ['log', 'warn', 'error', 'info']) { orig[m] = console[m]; console[m] = (...a) => logs.push(a.map((x) => (typeof x === 'string' ? x : util.inspect(x, { depth: 4 }))).join(' ')); }
    install();
});
afterEach(() => {
    for (const m of ['log', 'warn', 'error', 'info']) console[m] = orig[m];
    Object.defineProperty(CacheFirestore.prototype, 'db', realDb);
});

const noToken = (label, ...extra) => {
    for (const text of [...logs, ...extra]) assert.ok(!text.includes(TOKEN), `${label}: the token reached: ${text.slice(0, 160)}`);
};

test('every per-document CacheFirestore helper on the sessions collection logs a digest, never the token', async () => {
    const db = new CacheFirestore();
    await db.get_doc(SESSIONS, TOKEN);
    await db.put_doc(SESSIONS, TOKEN, { a: 1 });
    await db.doc_exists(SESSIONS, TOKEN);
    await db.update_doc_fields(SESSIONS, TOKEN, { a: 1 });
    failure = { code: 5, text: 'NOT_FOUND' };
    await db.update_doc_fields(SESSIONS, TOKEN, { a: 1 });
    await db.append_to_array(SESSIONS, TOKEN, 'f', 1);
    failure = { code: 14, text: 'UNAVAILABLE' };
    await db.get_doc_field(SESSIONS, TOKEN, 'f');
    await db.delete_doc(SESSIONS, TOKEN);
    await db.recursive_delete_doc(SESSIONS, TOKEN);
    assert.ok(logs.length >= 8, `expected a log per failure, got ${logs.length}`);
    noToken('helpers');
    assert.ok(logs.some((l) => /redacted-[0-9a-f]{16}/.test(l)), 'the digest names the document');
});

test('the same helpers still name a NON-session document by its path', async () => {
    const db = new CacheFirestore();
    await db.get_doc('Products', 'powch');
    assert.ok(logs.some((l) => l.includes('Products/powch')), logs.join('\n'));
});

test('the UserSession paths (from_firestore, delete, to_firestore, expiry cleanup) never log the token', async () => {
    await UserSession.from_firestore(USER, TOKEN);
    await UserSession.delete_from_firestore(USER, TOKEN);
    const s = new UserSession('descix', TOKEN, null, 60, null, null, null, USER);
    await UserSession.to_firestore(s);
    noToken('UserSession helpers');
});

test('index_root, create_new_in_firestore and rotate_app_epoch throw a typed error that names no document', async () => {
    const root = new UserSession('descix', TOKEN, null, 60, null, null, null, USER);
    const app = new UserSession('descix', 'app-tok', null, 60, null, null, null, USER, null,
        { kind: 'app', app_id: 'powch', parent: root.token_hash, issued_from: { provider: 'descix' }, app_epoch: 0 });
    for (const [name, call] of [
        ['index_root', () => UserSession.index_root(root)],
        ['create_new_in_firestore', () => UserSession.create_new_in_firestore(app)],
        ['rotate_app_epoch', () => UserSession.rotate_app_epoch(root, 'powch')],
    ]) {
        const e = await call().then(() => assert.fail(`${name} did not throw`), (x) => x);
        assert.ok(e instanceof UserSessionStoreError, `${name}: ${e}`);
        assert.equal(e.code, 'SESSION_STORE_FAILED');
        assert.equal(e.storeCode, 14);
        assert.equal(e.cause, undefined);
        noToken(name, e.message, String(e), JSON.stringify(e), util.inspect(e, { depth: 6 }));
    }
});

test('index_root: NOT_FOUND is "the root is gone" (false), not an error; create(): ALREADY_EXISTS is false', async () => {
    const root = new UserSession('descix', TOKEN, null, 60, null, null, null, USER);
    failure = { code: 5, text: 'NOT_FOUND' };
    assert.equal(await UserSession.index_root(root), false);
    failure = { code: 6, text: 'ALREADY_EXISTS' };
    const app = new UserSession('descix', 'app-tok', null, 60, null, null, null, USER, null,
        { kind: 'app', app_id: 'powch', parent: root.token_hash, issued_from: { provider: 'descix' }, app_epoch: 0 });
    assert.equal(await UserSession.create_new_in_firestore(app), false);
});

test('is_authenticated on a failing store logs no token', async () => {
    assert.equal(await UserSession.is_authenticated({ body: { user_id: USER, access_token: TOKEN }, headers: {} }), false);
    assert.equal(await UserSession.is_authenticated({ body: { user_id: USER }, headers: { authorization: `Bearer ${TOKEN}` } }), false);
    noToken('is_authenticated');
});
