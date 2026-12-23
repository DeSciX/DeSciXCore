/**
 * The session owner learns app sessions: createUserSession (root, unchanged), deriveAppSession
 * (src/auth/session.js) and UserSession.is_authenticated (cloud-core storageUtils.js) for kind 'app'.
 * Firestore is the in-memory fake in helpers/fake-firestore.js standing in for CacheFirestore (its methods are
 * installed on the real class's prototype, because UserSession lives in cloud-core and builds its own
 * CacheFirestore); nothing leaves the process.
 *
 * Run (from descix-platform-api/): node --test --experimental-test-module-mocks tests/app-session-owner.test.js
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import util from 'node:util';
import { createFakeFirestore } from './helpers/fake-firestore.js';

const real = await import('@descix/cloud-core');
const { UserSession, CacheFirestore, FirestoreCollections } = real;
const fake = createFakeFirestore(real);

const PROTO = CacheFirestore.prototype;
const METHODS = ['get_doc', 'get_docs', 'put_doc', 'update_doc_fields', 'delete_doc'];
const originals = {};
const calls = { get_doc: 0, get_docs: 0 };
let P;
before(async () => {
    for (const m of [...METHODS, 'db']) originals[m] = Object.getOwnPropertyDescriptor(PROTO, m);
    for (const m of METHODS) {
        const impl = fake.FakeCacheFirestore.prototype[m];
        PROTO[m] = function (...a) { if (m in calls) calls[m] += 1; return impl.apply(this, a); };
    }
    // the fake's db plus the one thing PR-130's revoke_all_for_user needs that it lacks: a batch of deletes
    const fdb = fake.FakeCacheFirestore.prototype.db;
    const db = Object.create(fdb, { batch: { value: () => { const refs = []; return { delete: (r) => refs.push(r), commit: async () => { for (const r of refs) await r.delete(); } }; } } });
    Object.defineProperty(PROTO, 'db', { configurable: true, get: () => db });
    P = await import('../src/index.js');
});
after(() => { for (const m of [...METHODS, 'db']) Object.defineProperty(PROTO, m, originals[m]); });
beforeEach(() => { fake.reset(); calls.get_doc = 0; calls.get_docs = 0; });

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const USER = 'user-1';
const SESSIONS = () => FirestoreCollections.USER_SESSIONS(USER);
const req = (token, extra = {}) => ({ body: { user_id: USER, access_token: token, ...extra }, headers: {} });
const tick = () => new Promise((r) => setImmediate(r));
const refused = (code) => (e) => { assert.ok(e instanceof P.AppSessionError, String(e)); assert.equal(e.code, code, e.message); return true; };

/** A stored root of `ttl` seconds that is `ageSeconds` old; returns the loaded UserSession. */
async function root({ ttl = 3600, ageSeconds = 0, user = USER, provider = 'descix', opts } = {}) {
    const token = await P.createUserSession(user, provider, ttl, { minted_host: null, ...opts });
    if (ageSeconds) {
        const doc = fake.get(`${FirestoreCollections.USER_SESSIONS(user)}/${token}`);
        doc.create_datetime = real.Timestamp.fromDate(new Date(Date.now() - ageSeconds * 1000));
        fake.put(`${FirestoreCollections.USER_SESSIONS(user)}/${token}`, doc);
    }
    return UserSession.from_firestore(user, token);
}
const appDocs = () => [...fake.docs.entries()].filter(([p, d]) => p.startsWith(`${SESSIONS()}/`) && d.kind === 'app');

// ------------------------------------------------------------------------- roots are unchanged

test('createUserSession: the same signature, a root with kind written explicitly and a lookup key', async () => {
    const token = await P.createUserSession(USER, 'descix', 86400, { minted_host: null });
    const doc = fake.get(`${SESSIONS()}/${token}`);
    assert.equal(doc.kind, 'root');
    assert.equal(doc.expires_in, 86400);
    assert.equal(doc.token_hash, sha256(token));
    assert.equal(doc.scope, 'descix');
    assert.equal(doc.token_type, 'Bearer');
    assert.equal(doc.refresh_token, null);
    assert.equal(doc.app_id, null);
    assert.equal(doc.parent, null);
    assert.equal(doc.issued_from, null);
    assert.equal((await P.createUserSession(USER, 'descix', 3600, { minted_host: null }) && fake.get(`${SESSIONS()}/${token}`)).expires_in, 86400);
});

test('is_authenticated on a root: returns it with kind root and no parent, in ONE store read', async () => {
    const r = await root();
    calls.get_doc = 0;
    const s = await UserSession.is_authenticated(req(r.access_token));
    assert.equal(s.kind, 'root');
    assert.equal(s.parent_session, null);
    assert.equal(s.user_id, USER);
    assert.deepEqual({ ...calls }, { get_doc: 1, get_docs: 0 });
});

test('a stored session with no kind (minted before kinds) is a root and authenticates', async () => {
    fake.put(`${SESSIONS()}/legacy-tok`, { provider: 'descix', access_token: 'legacy-tok', refresh_token: null, expires_in: 3600, scope: 'descix', token_type: 'Bearer', id_token: null, user_id: USER, create_datetime: real.Timestamp.fromDate(new Date()) });
    const s = await UserSession.is_authenticated(req('legacy-tok'));
    assert.equal(s.kind, 'root');
});

test('a legacy root (no token_hash) derives an app session; the root is indexed by that first derivation', async () => {
    fake.put(`${SESSIONS()}/legacy-tok`, { provider: 'descix', access_token: 'legacy-tok', expires_in: 3600, user_id: USER, create_datetime: real.Timestamp.fromDate(new Date()) });
    const legacy = await UserSession.from_firestore(USER, 'legacy-tok');
    assert.equal(fake.get(`${SESSIONS()}/legacy-tok`).token_hash, undefined);
    const { session } = await P.deriveAppSession(legacy, 'powch');
    assert.equal(fake.get(`${SESSIONS()}/legacy-tok`).token_hash, sha256('legacy-tok'));
    const a = await UserSession.is_authenticated(req(session.access_token));
    assert.equal(a.kind, 'app');
    assert.equal(a.parent_session.token_hash, sha256('legacy-tok'));
    assert.equal(fake.get(`${SESSIONS()}/legacy-tok`).kind, undefined, 'the legacy root document is not rewritten beyond the lookup key');
});

// ------------------------------------------------------------------------- derive

test('derive mints an app session, then reuses it for the same (root, app)', async () => {
    const r = await root();
    const first = await P.deriveAppSession(r, 'powch');
    assert.equal(first.created, true);
    const s = first.session;
    assert.equal(s.kind, 'app');
    assert.equal(s.app_id, 'powch');
    assert.equal(s.user_id, USER);
    assert.equal(s.parent, sha256(r.access_token));
    assert.deepEqual(s.issued_from, { provider: 'descix' });
    assert.notEqual(s.access_token, r.access_token);
    assert.equal(appDocs().length, 1);

    const second = await P.deriveAppSession(r, 'powch');
    assert.equal(second.created, false);
    assert.equal(second.session.access_token, s.access_token);
    assert.equal(appDocs().length, 1);

    const other = await P.deriveAppSession(r, 'sample-app');
    assert.equal(other.created, true);
    assert.notEqual(other.session.access_token, s.access_token);
    const rootB = await root();
    assert.notEqual((await P.deriveAppSession(rootB, 'powch')).session.access_token, s.access_token);
    assert.equal(appDocs().length, 3);
});

test('the app session authenticates; on the hot path it is one read plus one parent lookup', async () => {
    const r = await root();
    const { session } = await P.deriveAppSession(r, 'powch');
    calls.get_doc = 0; calls.get_docs = 0;
    const a = await UserSession.is_authenticated(req(session.access_token));
    assert.equal(a.kind, 'app');
    assert.equal(a.app_id, 'powch');
    assert.equal(a.parent_session.token_hash, sha256(r.access_token));
    assert.equal(a.parent_session.user_id, USER);
    assert.equal(a.parent_session.provider, 'descix');
    assert.deepEqual({ ...calls }, { get_doc: 1, get_docs: 1 });
});

test('the app session is bounded by the root: lifetime is the root\'s remaining whole seconds', async () => {
    // 2999.5 s remain: a ceiling (3000 s) would outlive the root by half a second, a floor (2999 s) never does
    const r = await root({ ttl: 3600, ageSeconds: 600.5 });
    const { session } = await P.deriveAppSession(r, 'powch');
    const rootEnd = UserSession.expires_at(r).getTime();
    const appEnd = UserSession.expires_at(session).getTime();
    assert.ok(appEnd <= rootEnd, `app ends ${rootEnd - appEnd}ms before... it must not end after the root`);
    assert.ok(rootEnd - appEnd < 1600, 'and it uses the root\'s remaining life, no less than a second short');
    assert.equal(session.expires_in, 2999);
    // a root with a day left does not give the app session a day
    const long = await root({ ttl: 86400 });
    assert.ok((await P.deriveAppSession(long, 'powch')).session.expires_in <= 86400);
});

test('the stored app session does not contain the root token, and cannot yield it', async () => {
    const r = await root();
    const { session } = await P.deriveAppSession(r, 'powch');
    const stored = JSON.stringify(fake.get(`${SESSIONS()}/${session.access_token}`));
    assert.ok(!stored.includes(r.access_token), 'the root token appears in the app session document');
    assert.ok(!session.access_token.includes(r.access_token));
    assert.equal(fake.get(`${SESSIONS()}/${session.access_token}`).parent, sha256(r.access_token));
    assert.notEqual(session.parent, r.access_token);
    // no document other than the root's own carries the root token as a value or as a path
    for (const [p, d] of fake.docs) {
        if (p === `${SESSIONS()}/${r.access_token}`) continue;
        assert.ok(!p.includes(r.access_token) && !JSON.stringify(d).includes(r.access_token), p);
    }
});

test('concurrent derivations for one (root, app) leave ONE live app session and the same token', async () => {
    const r = await root();
    const out = await Promise.all([P.deriveAppSession(r, 'powch'), P.deriveAppSession(r, 'powch'), P.deriveAppSession(r, 'powch')]);
    assert.equal(appDocs().length, 1);
    assert.equal(new Set(out.map((o) => o.session.access_token)).size, 1);
    assert.equal(out.filter((o) => o.created).length, 1, 'exactly one call created it');
    const [[, doc]] = appDocs();
    for (const o of out) assert.equal(o.session.expires_in, doc.expires_in, 'every caller sees the one stored lifetime');
    assert.equal((await UserSession.is_authenticated(req(out[0].session.access_token))).kind, 'app');
});

// ------------------------------------------------------------------------- the root ends, the app session ends

test('a deleted root invalidates the app session, and the app session is deleted', async () => {
    const r = await root();
    const { session } = await P.deriveAppSession(r, 'powch');
    await UserSession.delete_from_firestore(USER, r.access_token);
    assert.equal(await UserSession.is_authenticated(req(session.access_token)), false);
    await tick();
    assert.equal(fake.get(`${SESSIONS()}/${session.access_token}`), undefined);
});

test('an expired root invalidates the app session, and the app session is deleted', async () => {
    const r = await root({ ttl: 3600 });
    const { session } = await P.deriveAppSession(r, 'powch');
    const path = `${SESSIONS()}/${r.access_token}`;
    const doc = fake.get(path);
    doc.create_datetime = real.Timestamp.fromDate(new Date(Date.now() - 7200 * 1000));
    fake.put(path, doc);
    assert.equal(await UserSession.is_authenticated(req(session.access_token)), false);
    await tick();
    assert.equal(fake.get(`${SESSIONS()}/${session.access_token}`), undefined);
});

test('an app session past its own expiry is invalid and deleted', async () => {
    const r = await root();
    const { session } = await P.deriveAppSession(r, 'powch');
    const path = `${SESSIONS()}/${session.access_token}`;
    const doc = fake.get(path);
    doc.create_datetime = real.Timestamp.fromDate(new Date(Date.now() - 7200 * 1000));
    fake.put(path, doc);
    assert.equal(await UserSession.is_authenticated(req(session.access_token, { command: 'reconnect_by_wallet' })), false, 'the expired-root reconnect allowance never admits an app session');
    await tick();
    assert.equal(fake.get(path), undefined);
});

test('a document claiming the parent\'s token_hash but shaped as an app session is not a parent: the app session is invalid', async () => {
    const r = await root();
    const { session } = await P.deriveAppSession(r, 'powch');
    // another app session claims the same token_hash: it must not be taken for the parent
    const rootPath = `${SESSIONS()}/${r.access_token}`;
    const rootDoc = fake.get(rootPath);
    fake.put(rootPath, { ...rootDoc, kind: 'app', app_id: 'x', parent: sha256('whatever'), issued_from: { provider: 'descix' } });
    assert.equal(await UserSession.is_authenticated(req(session.access_token)), false);
});

test('the parent lookup failing is a failure, not "no parent": the app session is NOT deleted', async () => {
    const r = await root();
    const { session } = await P.deriveAppSession(r, 'powch');
    let failed = 0;
    fake.faults.read = (path) => path === SESSIONS() && failed++ === 0; // the parent lookup fails; a sweep, if one wrongly ran, would succeed
    assert.equal(await UserSession.is_authenticated(req(session.access_token)), false);
    await tick();
    fake.faults.read = () => false;
    await tick();
    assert.ok(fake.get(`${SESSIONS()}/${session.access_token}`), 'an unreadable store must not delete a live session');
    assert.equal((await UserSession.is_authenticated(req(session.access_token))).kind, 'app');
});

// ------------------------------------------------------------------------- refusals

test('an app session can never derive another (not a root)', async () => {
    const r = await root();
    const { session } = await P.deriveAppSession(r, 'powch');
    const loaded = await UserSession.is_authenticated(req(session.access_token));
    await assert.rejects(P.deriveAppSession(loaded, 'egpt'), refused('NOT_A_ROOT_SESSION'));
    await assert.rejects(P.deriveAppSession(session, 'egpt'), refused('NOT_A_ROOT_SESSION'));
    assert.equal(appDocs().length, 1);
});

test('anything that is not a root UserSession is refused', async () => {
    const r = await root();
    for (const bad of [null, undefined, 'token', {}, { ...r }, { kind: 'root', access_token: r.access_token, user_id: USER, expires_in: 3600, create_datetime: new Date() }]) {
        await assert.rejects(P.deriveAppSession(bad, 'powch'), refused('NOT_A_ROOT_SESSION'), String(bad));
    }
    assert.equal(appDocs().length, 0);
});

test('a malformed or non-string app id is refused and nothing is written', async () => {
    const r = await root();
    const before = fake.snapshot();
    for (const bad of [undefined, null, '', 7, {}, ['powch'], 'a/b', 'a b', '..', '.', 'x'.repeat(265), 'Pow ch', 'a.b']) {
        await assert.rejects(P.deriveAppSession(r, bad), refused('APP_ID_INVALID'), String(bad));
    }
    assert.deepEqual([...fake.snapshot()], [...before]);
});

test('an expired root, a root with under a second left, a root with no expiry, and a vanished root are refused', async () => {
    const expired = await root({ ttl: 60, ageSeconds: 120 });
    await assert.rejects(P.deriveAppSession(expired, 'powch'), refused('ROOT_NOT_LIVE'));
    const nearly = await root({ ttl: 3600, ageSeconds: 3599.5 });
    await assert.rejects(P.deriveAppSession(nearly, 'powch'), refused('ROOT_NOT_LIVE'));

    fake.put(`${SESSIONS()}/forever`, { provider: 'descix', access_token: 'forever', expires_in: null, user_id: USER, create_datetime: real.Timestamp.fromDate(new Date()) });
    await assert.rejects(P.deriveAppSession(await UserSession.from_firestore(USER, 'forever'), 'powch'), refused('ROOT_HAS_NO_EXPIRY'));

    const gone = await root();
    await UserSession.delete_from_firestore(USER, gone.access_token);
    await assert.rejects(P.deriveAppSession(gone, 'powch'), refused('ROOT_NOT_LIVE'));
    assert.equal(fake.get(`${SESSIONS()}/${gone.access_token}`), undefined, 'a vanished root is not re-created as a stub');
    assert.equal(appDocs().length, 0);
});

test('a document under the derived token that is not this pair\'s app session is a conflict, not reused', async () => {
    const r = await root();
    const { session } = await P.deriveAppSession(r, 'powch');
    const path = `${SESSIONS()}/${session.access_token}`;
    const doc = fake.get(path);
    fake.put(path, { ...doc, app_id: 'other' });
    await assert.rejects(P.deriveAppSession(r, 'powch'), refused('APP_SESSION_CONFLICT'));
});

test('a store failure while writing is a typed error, not a silent success', async () => {
    const r = await root();
    fake.faults.write = (path) => path.startsWith(`${SESSIONS()}/`) && path !== `${SESSIONS()}/${r.access_token}`;
    await assert.rejects(P.deriveAppSession(r, 'powch'), refused('APP_SESSION_STORE_FAILED'));
    fake.faults.write = () => false;
    assert.equal(appDocs().length, 0);
});

test('the exports are on the package barrel and the auth subpath', async () => {
    const auth = await import('../src/auth/index.js');
    for (const k of ['deriveAppSession', 'AppSessionError', 'AppSessionRefusal']) {
        assert.equal(typeof P[k], typeof auth[k], k);
        assert.ok(P[k], k);
    }
});

// ------------------------------------------------------------------------- the root token never leaves the owner

test('no serialization, spread, inspection or property of an app session carries the root token', async () => {
    const r = await root();
    const { session } = await P.deriveAppSession(r, 'powch');
    const loaded = await UserSession.is_authenticated(req(session.access_token));
    for (const [name, obj] of [['minted', session], ['loaded', loaded]]) {
        assert.ok(!JSON.stringify(obj).includes(r.access_token), `${name}: JSON`);
        assert.ok(!JSON.stringify({ ...obj }).includes(r.access_token), `${name}: spread`);
        assert.ok(!util.inspect(obj, { depth: 8 }).includes(r.access_token), `${name}: inspect`);
        assert.ok(!JSON.stringify(obj.to_dict()).includes(r.access_token), `${name}: to_dict`);
        assert.ok(!Object.values(obj).some((v) => v === r.access_token), `${name}: a property`);
    }
    assert.deepEqual(Object.keys(loaded.parent_session).sort(), ['ceiling', 'expires_at', 'issued_from', 'provider', 'token_hash', 'user_id']);
    assert.ok(Object.isFrozen(loaded.parent_session));
});

// ------------------------------------------------------------------------- the store failing: typed, and no token in any log

function captureLogs() {
    const lines = []; const o = {};
    for (const m of ['log', 'warn', 'error', 'info']) { o[m] = console[m]; console[m] = (...a) => lines.push(a.map((x) => (typeof x === 'string' ? x : util.inspect(x, { depth: 4 }))).join(' ')); }
    return { lines, restore: () => { for (const m of ['log', 'warn', 'error', 'info']) console[m] = o[m]; } };
}

test('a store error while indexing the root is APP_SESSION_STORE_FAILED (not ROOT_NOT_LIVE) and the token is in no log or error text', async () => {
    const r = await root();
    const rootPath = `${SESSIONS()}/${r.access_token}`;
    fake.faults.write = (path) => path === rootPath;
    const cap = captureLogs();
    let err;
    try { await P.deriveAppSession(r, 'powch'); } catch (e) { err = e; } finally { cap.restore(); }
    assert.ok(err instanceof P.AppSessionError, String(err));
    assert.equal(err.code, 'APP_SESSION_STORE_FAILED');
    for (const text of [...cap.lines, err.message, String(err), JSON.stringify(err), util.inspect(err, { depth: 6 })]) {
        assert.ok(!text.includes(r.access_token), `the root token reached: ${text.slice(0, 120)}`);
    }
    assert.equal(appDocs().length, 0);
});

test('a store error while creating the app session, and while counting, is typed and leaks nothing', async () => {
    const r = await root();
    const cap = captureLogs();
    const errs = [];
    try {
        fake.faults.write = (path) => path.startsWith(`${SESSIONS()}/`) && path !== `${SESSIONS()}/${r.access_token}`;
        await P.deriveAppSession(r, 'powch').catch((e) => errs.push(e));
        fake.faults.write = () => false;
        fake.faults.read = (path) => path === SESSIONS();
        await P.deriveAppSession(r, 'powch').catch((e) => errs.push(e));
    } finally { cap.restore(); fake.faults.read = () => false; }
    assert.equal(errs.length, 2);
    for (const e of errs) assert.equal(e.code, 'APP_SESSION_STORE_FAILED');
    for (const text of [...cap.lines, ...errs.flatMap((e) => [e.message, util.inspect(e, { depth: 6 })])]) assert.ok(!text.includes(r.access_token));
});

// ------------------------------------------------------------------------- revocation that sticks

test('revokeAppSession(root, app): the old token is dead for good, a new derivation mints a different one', async () => {
    const r = await root();
    const { session: first } = await P.deriveAppSession(r, 'powch');
    const other = (await P.deriveAppSession(r, 'daita')).session;
    const live = await UserSession.from_firestore(USER, r.access_token);
    assert.deepEqual(await P.revokeAppSession(live, 'powch'), { revoked: 1, remaining: false });
    assert.equal(await UserSession.is_authenticated(req(first.access_token)), false);
    assert.equal(fake.get(`${SESSIONS()}/${first.access_token}`), undefined, 'its document is deleted');
    assert.equal((await UserSession.is_authenticated(req(other.access_token))).kind, 'app', 'another app of the same root is untouched');
    assert.deepEqual(fake.get(`${SESSIONS()}/${r.access_token}`).app_epochs, { powch: 1 });

    // the leaked token cannot come back: not by a derivation ...
    const fresh = await UserSession.from_firestore(USER, r.access_token);
    const { session: second, created } = await P.deriveAppSession(fresh, 'powch');
    assert.equal(created, true);
    assert.notEqual(second.access_token, first.access_token);
    assert.equal(second.app_epoch, 1);
    // ... nor by rewriting its document
    fake.put(`${SESSIONS()}/${first.access_token}`, first.to_dict());
    assert.equal(await UserSession.is_authenticated(req(first.access_token)), false);
    assert.equal((await UserSession.is_authenticated(req(second.access_token))).kind, 'app');
    await tick();
    assert.equal(fake.get(`${SESSIONS()}/${first.access_token}`), undefined, 'the revived document is deleted again');
});

test('a second revocation raises the epoch again; the epoch survives a stale root object', async () => {
    const r = await root();
    await P.deriveAppSession(r, 'powch');
    await P.revokeAppSession(r, 'powch');           // r is stale: its app_epochs is empty
    await P.revokeAppSession(r, 'powch');           // the transaction reads the store, not r
    assert.deepEqual(fake.get(`${SESSIONS()}/${r.access_token}`).app_epochs, { powch: 2 });
});

test('revoking with a stale root: the app session minted under the old epoch is refused once, the next derivation is sound', async () => {
    const r = await root();
    await P.revokeAppSession(r, 'powch');
    const { session: stale } = await P.deriveAppSession(r, 'powch');     // r still says epoch 0
    assert.equal(stale.app_epoch, 0);
    assert.equal(await UserSession.is_authenticated(req(stale.access_token)), false);
    const fresh = await UserSession.from_firestore(USER, r.access_token);
    const { session } = await P.deriveAppSession(fresh, 'powch');
    assert.equal(session.app_epoch, 1);
    assert.equal((await UserSession.is_authenticated(req(session.access_token))).kind, 'app');
});

test('revokeAppSession(userId, app) revokes the app under EVERY root of the user', async () => {
    const r1 = await root(); const r2 = await root(); const r3 = await root();
    const a1 = (await P.deriveAppSession(r1, 'powch')).session;
    const a2 = (await P.deriveAppSession(r2, 'powch')).session;
    const keep = (await P.deriveAppSession(r3, 'daita')).session;
    const other = await root({ user: 'user-2' });
    const o = (await P.deriveAppSession(other, 'powch')).session;
    assert.deepEqual(await P.revokeAppSession(USER, 'powch'), { revoked: 2, remaining: false });
    assert.equal(await UserSession.is_authenticated(req(a1.access_token)), false);
    assert.equal(await UserSession.is_authenticated(req(a2.access_token)), false);
    assert.equal((await UserSession.is_authenticated(req(keep.access_token))).kind, 'app');
    assert.equal((await UserSession.is_authenticated({ body: { user_id: 'user-2', access_token: o.access_token }, headers: {} })).kind, 'app', 'another user is untouched');
    assert.deepEqual(fake.get(`${SESSIONS()}/${r1.access_token}`).app_epochs, { powch: 1 });
    assert.equal(fake.get(`${SESSIONS()}/${r3.access_token}`).app_epochs, null);
});

test('revokeAppSession refuses what is not a live root or a user id, an invalid app id, and a vanished root', async () => {
    const r = await root();
    const { session } = await P.deriveAppSession(r, 'powch');
    const loaded = await UserSession.is_authenticated(req(session.access_token));
    await assert.rejects(P.revokeAppSession(loaded, 'powch'), refused('NOT_A_ROOT_SESSION'));
    await assert.rejects(P.revokeAppSession(null, 'powch'), refused('NOT_A_ROOT_SESSION'));
    await assert.rejects(P.revokeAppSession('', 'powch'), refused('NOT_A_ROOT_SESSION'));
    await assert.rejects(P.revokeAppSession(r, 'Pow ch'), refused('APP_ID_INVALID'));
    await UserSession.delete_from_firestore(USER, r.access_token);
    await assert.rejects(P.revokeAppSession(r, 'powch'), refused('ROOT_NOT_LIVE'));
    assert.equal(fake.get(`${SESSIONS()}/${r.access_token}`), undefined, 'a vanished root is not re-created');
});

test('the hot path is unchanged by revocation: a root call is 1 read, an app-session call is 1 read + 1 parent query', async () => {
    const r = await root();
    await P.revokeAppSession(r, 'powch');
    const fresh = await UserSession.from_firestore(USER, r.access_token);
    const { session } = await P.deriveAppSession(fresh, 'powch');
    calls.get_doc = 0; calls.get_docs = 0;
    await UserSession.is_authenticated(req(r.access_token));
    assert.deepEqual({ ...calls }, { get_doc: 1, get_docs: 0 });
    calls.get_doc = 0; calls.get_docs = 0;
    assert.equal((await UserSession.is_authenticated(req(session.access_token))).kind, 'app');
    assert.deepEqual({ ...calls }, { get_doc: 1, get_docs: 1 });
});

test('app ids are case-sensitive: a user app id with uppercase derives its own session, distinct from the lowercase twin', async () => {
    const r = await root();
    const a = (await P.deriveAppSession(r, 'daita-AbC_-xY')).session;
    const b = (await P.deriveAppSession(r, 'daita-abc_-xy')).session;
    assert.equal(a.app_id, 'daita-AbC_-xY');
    assert.notEqual(a.access_token, b.access_token);
    assert.equal((await UserSession.is_authenticated(req(a.access_token))).app_id, 'daita-AbC_-xY');
    await assert.rejects(P.deriveAppSession(r, 'someone@example.org'), refused('APP_ID_INVALID'));
});

test('an app id that is a property name of Object (constructor) works with epochs', async () => {
    const r = await root();
    const a = (await P.deriveAppSession(r, 'constructor')).session;
    assert.equal(a.app_epoch, 0);
    await P.revokeAppSession(r, 'constructor');
    assert.equal(await UserSession.is_authenticated(req(a.access_token)), false);
    const fresh = await UserSession.from_firestore(USER, r.access_token);
    assert.equal((await P.deriveAppSession(fresh, 'constructor')).session.app_epoch, 1);
});

// ------------------------------------------------------------------------- the stored token_hash is checked

test('a root whose stored token_hash is not sha256 of its token does not authenticate, and is no parent', async () => {
    const r = await root();
    const { session } = await P.deriveAppSession(r, 'powch');
    const rootPath = `${SESSIONS()}/${r.access_token}`;
    const doc = fake.get(rootPath);
    fake.put(rootPath, { ...doc, token_hash: sha256('another token') });
    assert.equal(await UserSession.is_authenticated(req(r.access_token)), false);
    assert.equal(await UserSession.is_authenticated(req(session.access_token)), false);
    // a doc under another id that claims the parent's digest but holds a different token
    fake.put(rootPath, doc);
    fake.put(`${SESSIONS()}/impostor`, { ...doc, access_token: 'impostor', token_hash: sha256(r.access_token) });
    await UserSession.delete_from_firestore(USER, r.access_token);
    assert.equal(await UserSession.is_authenticated(req(session.access_token)), false);
});

// ------------------------------------------------------------------------- sweeping and the bound

test('an expired ROOT found on the hot path takes its app sessions with it', async () => {
    const r = await root();
    const a = (await P.deriveAppSession(r, 'powch')).session;
    const b = (await P.deriveAppSession(r, 'daita')).session;
    const kept = (await P.deriveAppSession(await root(), 'powch')).session;
    const path = `${SESSIONS()}/${r.access_token}`;
    fake.put(path, { ...fake.get(path), create_datetime: real.Timestamp.fromDate(new Date(Date.now() - 7200 * 1000)) });
    assert.equal(await UserSession.is_authenticated(req(r.access_token)), false);
    await tick();
    for (const t of [r.access_token, a.access_token, b.access_token]) assert.equal(fake.get(`${SESSIONS()}/${t}`), undefined);
    assert.ok(fake.get(`${SESSIONS()}/${kept.access_token}`), 'another root\'s app session stays');
});

test('a missing root found through ONE app session takes every sibling app session with it', async () => {
    const r = await root();
    const a = (await P.deriveAppSession(r, 'powch')).session;
    const b = (await P.deriveAppSession(r, 'daita')).session;
    await UserSession.delete_from_firestore(USER, r.access_token);
    assert.equal(await UserSession.is_authenticated(req(a.access_token)), false);
    await tick();
    assert.equal(fake.get(`${SESSIONS()}/${a.access_token}`), undefined);
    assert.equal(fake.get(`${SESSIONS()}/${b.access_token}`), undefined, 'the sibling is swept, not left to be found one by one');
});

test('a root holds at most MAX_APP_SESSIONS_PER_ROOT app sessions: the next app is refused, a reuse is not', async () => {
    const r = await root();
    const max = P.MAX_APP_SESSIONS_PER_ROOT;
    for (let i = 0; i < max; i++) await P.deriveAppSession(r, `app${i}`);
    assert.equal(appDocs().length, max);
    await assert.rejects(P.deriveAppSession(r, 'one-too-many'), refused('APP_SESSION_LIMIT'));
    assert.equal((await P.deriveAppSession(r, 'app0')).created, false, 'an existing pair is reused');
    assert.equal(appDocs().length, max);
    await P.revokeAppSession(r, 'app0');
    assert.equal((await P.deriveAppSession(await UserSession.from_firestore(USER, r.access_token), 'one-too-many')).created, true, 'a revoked pair frees its slot');
});

test('revoke_all_for_user ends app sessions too (they are in the same collection)', async () => {
    const r = await root();
    const a = (await P.deriveAppSession(r, 'powch')).session;
    const other = await root({ user: 'user-2' });
    assert.ok(await UserSession.revoke_all_for_user(USER) >= 2);
    assert.equal(await UserSession.is_authenticated(req(r.access_token)), false);
    assert.equal(await UserSession.is_authenticated(req(a.access_token)), false);
    assert.equal(fake.get(`${SESSIONS()}/${a.access_token}`), undefined);
    assert.ok(fake.get(`${FirestoreCollections.USER_SESSIONS('user-2')}/${other.access_token}`));
});

// ------------------------------------------------------------------------- the write ceiling and issued_from

test('createUserSession(userId, provider, ttl, opts): scope, ceiling and issued_from are recorded; minted_host null = no browser page', async () => {
    const plain = await P.createUserSession(USER, 'descix', 600, { minted_host: null });
    const pd = fake.get(`${SESSIONS()}/${plain}`);
    assert.equal(pd.scope, 'descix'); assert.equal(pd.ceiling, null); assert.equal(pd.issued_from, null); assert.equal(pd.expires_in, 600);
    const t = await P.createUserSession(USER, 'oauth', 3600, { minted_host: null, scope: 'mcp:read', ceiling: 'mcp:read', issued_from: { provider: 'oauth', client_id: 'c1', chain_id: 'ch1' } });
    const d = fake.get(`${SESSIONS()}/${t}`);
    assert.equal(d.kind, 'root'); assert.equal(d.provider, 'oauth'); assert.equal(d.scope, 'mcp:read'); assert.equal(d.ceiling, 'mcp:read');
    assert.deepEqual(d.issued_from, { provider: 'oauth', client_id: 'c1', chain_id: 'ch1' });
    await assert.rejects(P.createUserSession(USER, 'oauth', 60, { minted_host: null, scop: 'x' }), /unknown option\(s\) scop/);
    await assert.rejects(P.createUserSession(USER, 'oauth', 60, { minted_host: null, ceiling: '' }), /ceiling/);
});

test('an app session inherits its root\'s ceiling and issued_from, and does not overload scope', async () => {
    const r = await root({ provider: 'oauth', opts: { scope: 'mcp:read', ceiling: 'mcp:read', issued_from: { provider: 'oauth', client_id: 'c1', chain_id: 'ch1' } } });
    const { session } = await P.deriveAppSession(r, 'powch');
    assert.equal(session.ceiling, 'mcp:read');
    assert.deepEqual(session.issued_from, { provider: 'oauth', client_id: 'c1', chain_id: 'ch1' });
    assert.equal(session.scope, 'app:powch');
    assert.equal(session.provider, 'oauth');
    const loaded = await UserSession.is_authenticated(req(session.access_token));
    assert.equal(loaded.ceiling, 'mcp:read');
    assert.equal(loaded.parent_session.ceiling, 'mcp:read');
    // a root with no ceiling yields an app session with none
    assert.equal((await P.deriveAppSession(await root(), 'powch')).session.ceiling, null);
    assert.deepEqual((await P.deriveAppSession(await root(), 'powch')).session.issued_from, { provider: 'descix' });
});

test('an app session whose ceiling is not its root\'s is invalid (the ceiling can only be dropped by tampering, and that fails closed)', async () => {
    const r = await root({ provider: 'oauth', opts: { ceiling: 'mcp:read' } });
    const { session } = await P.deriveAppSession(r, 'powch');
    const path = `${SESSIONS()}/${session.access_token}`;
    fake.put(path, { ...fake.get(path), ceiling: null });
    assert.equal(await UserSession.is_authenticated(req(session.access_token)), false);
    await tick();
    assert.equal(fake.get(path), undefined);
    const { session: s2 } = await P.deriveAppSession(await UserSession.from_firestore(USER, r.access_token), 'powch');
    const p2 = `${SESSIONS()}/${s2.access_token}`;
    fake.put(p2, { ...fake.get(p2), ceiling: 'mcp:admin' });
    assert.equal(await UserSession.is_authenticated(req(s2.access_token)), false, 'a higher ceiling is as invalid as a lower one');
});

// ------------------------------------------------------------------------- the sweep never reaches what is not an app session of that parent

const liveRoots = (n) => Promise.all(Array.from({ length: n }, () => root()));
const rootDocs = () => [...fake.docs.entries()].filter(([p, d]) => p.startsWith(`${SESSIONS()}/`) && d.kind === 'root');

test('an expired stored doc with no usable token does not sweep the user\'s live roots (a null digest is never a query)', async () => {
    const roots = await liveRoots(3);
    // an expired doc whose access_token is missing: token_hash is null, and `parent == null` matches every root
    fake.put(`${SESSIONS()}/broken`, { provider: 'descix', expires_in: 1, user_id: USER, create_datetime: real.Timestamp.fromDate(new Date(Date.now() - 3600 * 1000)) });
    assert.equal(rootDocs().length, 3);
    assert.equal(await UserSession.is_authenticated(req('broken')), false);
    await tick();
    assert.equal(rootDocs().length, 3, 'no live root was deleted');
    for (const r of roots) assert.ok(fake.get(`${SESSIONS()}/${r.access_token}`));
});

test('app_sessions_of_root and delete_app_sessions_of_root do nothing for a digest that is not 64 lowercase hex', async () => {
    await liveRoots(2);
    for (const bad of [null, undefined, '', 'abc', 'A'.repeat(64), 'g'.repeat(64), 5, {}]) {
        assert.deepEqual(await UserSession.app_sessions_of_root(USER, bad, 10), [], String(bad));
        assert.equal(await UserSession.delete_app_sessions_of_root(USER, bad), 0, String(bad));
    }
    assert.equal(rootDocs().length, 2);
});

test('the sweep deletes only rows that are app sessions of that parent', async () => {
    const r = await root();
    const { session } = await P.deriveAppSession(r, 'powch');
    const digest = sha256(r.access_token);
    // a row that carries the parent digest but is a root, and a row of another kind of document
    fake.put(`${SESSIONS()}/root-with-parent`, { provider: 'descix', access_token: 'root-with-parent', user_id: USER, expires_in: 60, create_datetime: real.Timestamp.fromDate(new Date()), kind: 'root', parent: digest });
    fake.put(`${SESSIONS()}/no-kind-with-parent`, { provider: 'descix', access_token: 'no-kind-with-parent', user_id: USER, expires_in: 60, create_datetime: real.Timestamp.fromDate(new Date()), parent: digest });
    assert.equal(await UserSession.delete_app_sessions_of_root(USER, digest), 1);
    assert.equal(fake.get(`${SESSIONS()}/${session.access_token}`), undefined);
    assert.ok(fake.get(`${SESSIONS()}/root-with-parent`), 'a root row is never deleted by the sweep');
    assert.ok(fake.get(`${SESSIONS()}/no-kind-with-parent`), 'a row with no kind is never deleted by the sweep');
    assert.ok(fake.get(`${SESSIONS()}/${r.access_token}`));
});

test('a malformed row under a parent: the sweep deletes it and its siblings (logged by digest); derive and revoke refuse with a typed error', async () => {
    const r = await root();
    const digest = sha256(r.access_token);
    const { session } = await P.deriveAppSession(r, 'powch');
    const bad = `${SESSIONS()}/bad-app-row-0f9c2e7a`;
    fake.put(bad, { provider: 'descix', access_token: 'bad-app-row-0f9c2e7a', user_id: USER, expires_in: 60, create_datetime: real.Timestamp.fromDate(new Date()), kind: 'app', parent: digest, app_id: 'daita' /* no app_epoch, no issued_from */ });
    // derive's cap count reads the rows: typed, not untyped
    await assert.rejects(P.deriveAppSession(r, 'daita'), refused('APP_SESSION_STORE_FAILED'));
    await assert.rejects(P.revokeAppSession(USER, 'daita'), refused('APP_SESSION_STORE_FAILED'));
    // the sweep skips nothing: it removes the malformed row too, naming it by digest only
    const cap = captureLogs();
    try { assert.equal(await UserSession.delete_app_sessions_of_root(USER, digest), 2); } finally { cap.restore(); }
    assert.equal(fake.get(bad), undefined);
    assert.equal(fake.get(`${SESSIONS()}/${session.access_token}`), undefined);
    assert.ok(cap.lines.some((l) => /redacted-[0-9a-f]{16}/.test(l)));
    for (const l of cap.lines) assert.ok(!l.includes('bad-app-row-0f9c2e7a'), l);
});

// ------------------------------------------------------------------------- revokeAppSession(userId): partial work is not hidden

test('revokeAppSession(userId): `remaining` is true when the scan limit was hit', async () => {
    const roots = await liveRoots(P.REVOKE_USER_SCAN_LIMIT);
    for (const r of roots) await P.deriveAppSession(r, 'powch');
    const out = await P.revokeAppSession(USER, 'powch');
    assert.equal(out.remaining, true);
    assert.equal(out.revoked, P.REVOKE_USER_SCAN_LIMIT);
    const again = await P.revokeAppSession(USER, 'powch');
    assert.deepEqual(again, { revoked: 0, remaining: false });
});

test('revokeAppSession(userId): an error mid-loop carries how many pairs were already revoked', async () => {
    const roots = await liveRoots(3);
    for (const r of roots) await P.deriveAppSession(r, 'powch');
    const rootPaths = new Set(roots.map((r) => `${SESSIONS()}/${r.access_token}`));
    let rotations = 0;
    fake.faults.write = (path) => rootPaths.has(path) && ++rotations > 1; // the first root rotates, the second fails
    let err;
    try { await P.revokeAppSession(USER, 'powch'); } catch (e) { err = e; } finally { fake.faults.write = () => false; }
    assert.ok(err instanceof P.AppSessionError, String(err));
    assert.equal(err.code, 'APP_SESSION_STORE_FAILED');
    assert.equal(err.revoked, 1);
});

// ------------------------------------------------------------------------- revoke_by_chain

const CHAIN = (opts) => ({ provider: 'oauth', opts: { scope: 'mcp:read', ceiling: 'mcp:read', issued_from: { provider: 'oauth', client_id: 'c1', chain_id: opts } } });
const exists = (user, token) => fake.get(`${FirestoreCollections.USER_SESSIONS(user)}/${token}`) !== undefined;
const storeError = (e) => { assert.ok(e instanceof real.UserSessionStoreError, String(e)); assert.equal(e.code, 'SESSION_STORE_FAILED'); return true; };

test('revoke_by_chain deletes that chain\'s roots and their app sessions, and nothing else', async () => {
    const a1 = await root(CHAIN('chain-A')); const a2 = await root(CHAIN('chain-A'));
    const b = await root(CHAIN('chain-B'));
    const plain = await root();
    const otherUser = await root({ ...CHAIN('chain-A'), user: 'user-2' });
    const aApp1 = (await P.deriveAppSession(a1, 'powch')).session;
    const aApp2 = (await P.deriveAppSession(a1, 'daita')).session;
    const aApp3 = (await P.deriveAppSession(a2, 'powch')).session;
    const bApp = (await P.deriveAppSession(b, 'powch')).session;
    const plainApp = (await P.deriveAppSession(plain, 'powch')).session;
    // an app session of chain A whose root is already gone
    const gone = await root(CHAIN('chain-A'));
    const goneApp = (await P.deriveAppSession(gone, 'powch')).session;
    await UserSession.delete_from_firestore(USER, gone.access_token);
    // an app session of a chain-A root that does not itself carry the chain (only its parent names the root): the sweep by parent owns it
    const strayPath = `${SESSIONS()}/stray-app`;
    fake.put(strayPath, { ...fake.get(`${SESSIONS()}/${aApp1.access_token}`), access_token: 'stray-app', app_id: 'stray', issued_from: { provider: 'oauth' } });

    assert.deepEqual(await UserSession.revoke_by_chain(USER, 'chain-A'), { revoked: 2, app_sessions: 5 });
    assert.equal(fake.get(strayPath), undefined, 'swept by parent');
    for (const t of [a1.access_token, a2.access_token, aApp1.access_token, aApp2.access_token, aApp3.access_token, goneApp.access_token]) assert.equal(exists(USER, t), false, t);
    for (const t of [b.access_token, plain.access_token, bApp.access_token, plainApp.access_token]) assert.equal(exists(USER, t), true, 'another chain, no chain: untouched');
    assert.equal(exists('user-2', otherUser.access_token), true, 'another user is untouched');
    assert.equal(await UserSession.is_authenticated(req(a1.access_token)), false);
    assert.deepEqual(await UserSession.revoke_by_chain(USER, 'chain-A'), { revoked: 0, app_sessions: 0 }, 'idempotent');
});

test('revoke_by_chain validates both arguments', async () => {
    const shape = (field) => (e) => { assert.equal(e.code, 'SESSION_SHAPE_INVALID'); assert.equal(e.field, field); return true; };
    for (const u of [undefined, null, '', 5, {}]) await assert.rejects(UserSession.revoke_by_chain(u, 'c'), shape('user_id'));
    for (const c of [undefined, null, '', 5, 'a b', 'a/b', 'a#b', 'x'.repeat(129), 'café', 'a​b', ['c']]) await assert.rejects(UserSession.revoke_by_chain(USER, c), shape('chain_id'), String(c));
    assert.deepEqual(await UserSession.revoke_by_chain(USER, 'x'.repeat(128)), { revoked: 0, app_sessions: 0 });
    assert.deepEqual(await UserSession.revoke_by_chain(USER, 'a.b_c:d-9'), { revoked: 0, app_sessions: 0 });
});

test('revoke_by_chain: a failing query or delete is a UserSessionStoreError and no token is logged', async () => {
    const a = await root(CHAIN('chain-A'));
    const cap = captureLogs();
    try {
        fake.faults.read = (path) => path === SESSIONS();
        await assert.rejects(UserSession.revoke_by_chain(USER, 'chain-A'), storeError);
        fake.faults.read = () => false;
        fake.faults.write = (path) => path === `${SESSIONS()}/${a.access_token}`;
        await assert.rejects(UserSession.revoke_by_chain(USER, 'chain-A'), (e) => { storeError(e); assert.equal(e.operation, 'chain revoke delete'); return true; });
        fake.faults.write = () => false;
    } finally { cap.restore(); fake.faults.read = () => false; fake.faults.write = () => false; }
    for (const l of cap.lines) assert.ok(!l.includes(a.access_token), l);
    assert.equal(exists(USER, a.access_token), true, 'nothing was deleted by the failed attempts');
});

// ------------------------------------------------------------------------- createUserSession never hands out a token that was not stored

test('createUserSession throws UserSessionStoreError when the session doc was not written', async () => {
    fake.faults.write = (path) => path.startsWith(`${SESSIONS()}/`);
    const cap = captureLogs();
    let err;
    try { await P.createUserSession(USER, 'descix', 600, { minted_host: null }); } catch (e) { err = e; } finally { cap.restore(); fake.faults.write = () => false; }
    assert.ok(err instanceof real.UserSessionStoreError, String(err));
    assert.equal(err.operation, 'session write');
    assert.equal([...fake.docs.keys()].filter((k) => k.startsWith(`${SESSIONS()}/`)).length, 0, 'no document');
    const token = await P.createUserSession(USER, 'descix', 600, { minted_host: null });
    assert.ok(exists(USER, token), 'a returned token is a stored one');
});

// ------------------------------------------------------------------------- AuthProvider.OAUTH is a session provider only

test('AuthProvider.OAUTH is in the vocabulary as a SESSION provider, apart from the linkable sign-in methods', async () => {
    assert.equal(real.AuthProvider.OAUTH, 'oauth');
    assert.deepEqual([...real.SESSION_ONLY_PROVIDERS], ['oauth']);
    assert.ok(Object.isFrozen(real.SESSION_ONLY_PROVIDERS));
    const token = await P.createUserSession(USER, real.AuthProvider.OAUTH, 600, { minted_host: null, scope: 'mcp:read', ceiling: 'mcp:read', issued_from: { provider: 'oauth', chain_id: 'c' } });
    assert.equal(fake.get(`${SESSIONS()}/${token}`).provider, 'oauth');
    assert.deepEqual(await UserSession.summarize_for_user(USER), { total: 1, by_provider: { oauth: 1 } });
    // an account cannot link it
    const fakeUser = { id: USER, provider_links: new Map() };
    await assert.rejects(P.User.prototype.linkProvider.call(fakeUser, 'oauth', 'x'), /session provider/);
    assert.equal(fakeUser.provider_links.size, 0);
    // the sign-in methods stay linkable
    assert.ok(!real.SESSION_ONLY_PROVIDERS.includes(real.AuthProvider.DISCORD));
    assert.ok(!real.SESSION_ONLY_PROVIDERS.includes(real.AuthProvider.GOOGLE));
});

// ------------------------------------------------------------------------- a store failure is a 503, not a 4xx

test('a session-store failure carries statusCode 503, on UserSessionStoreError and on the AppSessionError that wraps it', async () => {
    const r = await root();
    fake.faults.write = (path) => path === `${SESSIONS()}/${r.access_token}`;
    const wrapped = await P.deriveAppSession(r, 'powch').then(() => assert.fail('no throw'), (e) => e);
    fake.faults.write = () => false;
    assert.equal(wrapped.code, 'APP_SESSION_STORE_FAILED');
    assert.equal(wrapped.statusCode, 503);

    fake.faults.write = (path) => path.startsWith(`${SESSIONS()}/`);
    const created = await P.createUserSession(USER, 'descix', 60, { minted_host: null }).then(() => assert.fail('no throw'), (e) => e);
    fake.faults.write = () => false;
    assert.ok(created instanceof real.UserSessionStoreError);
    assert.equal(created.code, 'SESSION_STORE_FAILED');
    assert.equal(created.statusCode, 503);

    // other refusals are not store failures and carry no 5xx
    const refusal = await P.deriveAppSession(r, 'Pow ch').then(() => assert.fail('no throw'), (e) => e);
    assert.equal(refusal.code, 'APP_ID_INVALID');
    assert.equal(refusal.statusCode, undefined);
});
