/**
 * Every session records the exact origin it was issued to (`minted_host`, cloud-core USER_SESSION_FIELDS).
 * createUserSession takes it as an option (an exact origin, or an explicit null for no browser page);
 * mintHostSession (src/auth/session.js) is the one mint of a session for a host page.
 * Firestore is the in-memory fake in helpers/fake-firestore.js (installed on CacheFirestore's prototype, as in
 * app-session-owner.test.js); nothing leaves the process.
 *
 * Run (from descix-platform-api/): node --test --experimental-test-module-mocks tests/minted-host.test.js
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeFirestore } from './helpers/fake-firestore.js';

const real = await import('@descix/cloud-core');
const { UserSession, CacheFirestore, FirestoreCollections, UserSessionShapeError } = real;
const fake = createFakeFirestore(real);

const PROTO = CacheFirestore.prototype;
const METHODS = ['get_doc', 'get_docs', 'put_doc', 'update_doc_fields', 'delete_doc'];
const originals = {};
let P;
before(async () => {
    for (const m of [...METHODS, 'db']) originals[m] = Object.getOwnPropertyDescriptor(PROTO, m);
    for (const m of METHODS) PROTO[m] = fake.FakeCacheFirestore.prototype[m];
    const fdb = fake.FakeCacheFirestore.prototype.db;
    Object.defineProperty(PROTO, 'db', { configurable: true, get: () => fdb });
    P = await import('../src/index.js');
});
after(() => { for (const m of [...METHODS, 'db']) Object.defineProperty(PROTO, m, originals[m]); });
beforeEach(() => fake.reset());

const USER = 'user-184';
const APEX = 'https://dev.descix.net';
const APP_HOST = 'https://egpt-frqtl.dev.descix.net';
const doc = (token) => fake.get(`${FirestoreCollections.USER_SESSIONS(USER)}/${token}`);
const storedCount = () => [...fake.docs.keys()].filter((p) => p.startsWith(`${FirestoreCollections.USER_SESSIONS(USER)}/`)).length;
const shapeError = (e) => { assert.ok(e instanceof UserSessionShapeError, String(e)); assert.equal(e.field, 'minted_host'); return true; };

/** Run fn with console.error captured; returns [result, the captured calls]. */
async function capturingErrors(fn) {
    const seen = [];
    const orig = console.error;
    console.error = (...a) => seen.push(a);
    try { return [await fn(), seen]; } finally { console.error = orig; }
}

test('createUserSession stores the minted_host it is given: an exact origin, or an explicit null', async () => {
    const t1 = await P.createUserSession(USER, 'descix', 600, { minted_host: APEX });
    assert.equal(doc(t1).minted_host, APEX);
    assert.equal((await UserSession.from_firestore(USER, t1)).minted_host, APEX, 'it survives a load');
    const t2 = await P.createUserSession(USER, 'descix', 600, { minted_host: null });
    assert.equal(doc(t2).minted_host, null);
    assert.ok(Object.hasOwn(doc(t2), 'minted_host'), 'null is written, not omitted');
});

test('createUserSession refuses a minted_host that is not an exact origin, and stores nothing', async () => {
    for (const bad of [`${APEX}/`, `${APEX}/device`, 'http://dev.descix.net', 'dev.descix.net', 'null', '', 'https://DEV.descix.net', `${APEX}:443`, `${APEX}?x=1`, 'https://u:p@dev.descix.net', 7, {}]) {
        await assert.rejects(P.createUserSession(USER, 'descix', 600, { minted_host: bad }), shapeError, JSON.stringify(bad));
    }
    assert.equal(storedCount(), 0);
});

test('createUserSession without the minted_host option throws a TypeError naming the option, and stores nothing', async () => {
    for (const args of [[], [{}], [undefined], [{ scope: 'descix' }], [{ minted_host: undefined }]]) {
        await assert.rejects(P.createUserSession(USER, 'descix', 600, ...args), (e) => e instanceof TypeError && /createUserSession: the minted_host option is missing/.test(e.message), JSON.stringify(args));
    }
    assert.equal(storedCount(), 0, 'no session document was written');
    const [, quiet] = await capturingErrors(() => P.createUserSession(USER, 'descix', 600, { minted_host: null }));
    assert.equal(quiet.length, 0, 'an explicit null is accepted without a report');
});

test('an unknown option is still refused, and the refusal lists minted_host among the options', async () => {
    await assert.rejects(P.createUserSession(USER, 'descix', 600, { mintedHost: APEX }), (e) => e instanceof TypeError && /unknown option\(s\) mintedHost; the options are minted_host, /.test(e.message));
});

test('mintHostSession mints a root for the host: minted_host = the host, provider powch, the given lifetime', async () => {
    assert.equal(typeof P.mintHostSession, 'function');
    const token = await P.mintHostSession(USER, APP_HOST, 1234);
    const d = doc(token);
    assert.equal(d.minted_host, APP_HOST);
    assert.equal(d.kind, 'root');
    assert.equal(d.provider, 'powch');
    assert.equal(d.expires_in, 1234);
    assert.equal(d.user_id, USER);
    const s = await UserSession.is_authenticated({ body: { user_id: USER, access_token: token }, headers: {} });
    assert.equal(s.minted_host, APP_HOST, 'the gate reads it off the authenticated session');
});

test('mintHostSession refuses a missing or null host, a bad lifetime and an origin with a path; nothing is stored', async () => {
    await assert.rejects(P.mintHostSession(USER, null, 60), (e) => e instanceof TypeError && /hostOrigin/.test(e.message));
    await assert.rejects(P.mintHostSession(USER, undefined, 60), (e) => e instanceof TypeError && /hostOrigin/.test(e.message));
    for (const bad of [0, -1, 1.5, '60', undefined, null]) {
        await assert.rejects(P.mintHostSession(USER, APP_HOST, bad), (e) => e instanceof TypeError && /lifetime/.test(e.message), String(bad));
    }
    await assert.rejects(P.mintHostSession(USER, `${APP_HOST}/connect`, 60), shapeError);
    assert.equal(storedCount(), 0);
});

test('an app session derived from a host session carries minted_host null', async () => {
    const token = await P.mintHostSession(USER, APEX, 3600);
    const root = await UserSession.from_firestore(USER, token);
    const { session } = await P.deriveAppSession(root, 'powch');
    assert.equal(session.minted_host, null);
    assert.equal(doc(session.access_token).minted_host, null);
});

test('platform-api exports mintHostSession from its root and its ./auth entry', async () => {
    const auth = await import('../src/auth/index.js');
    assert.equal(typeof P.mintHostSession, 'function');
    assert.equal(auth.mintHostSession, P.mintHostSession);
});
