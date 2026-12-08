/**
 * UserSession.revoke_all_for_user / count_for_user: the one owner of "end every session of one account".
 *
 * Hermetic: CacheFirestore's `db` getter is an in-memory Firestore double (collection().limit().get(), batch(),
 * doc refs); nothing reaches Google. Throwaway user ids only.
 *
 * NEGATIVE CONTROL (run it): in revoke_all_for_user replace the `for` loop with a single round (delete one
 * batch, return). The "more sessions than one batch" test goes RED (600 survive); restore, GREEN.
 *
 * Run: `node --test tests/session-revoke-all.test.js` from descix-cloud-core/.
 */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { CacheFirestore, UserSession, FirestoreCollections } from '../src/storageUtils.js';

const realDb = Object.getOwnPropertyDescriptor(CacheFirestore.prototype, 'db');
let store; // collection path -> Map(docId -> data)
let commitFailure;

const colOf = (path) => { if (!store.has(path)) store.set(path, new Map()); return store.get(path); };

function installFakeDb() {
    store = new Map();
    commitFailure = null;
    const colRef = (path, max = Infinity) => ({
        limit: (n) => colRef(path, n),
        async get() {
            const docs = [...colOf(path).entries()].slice(0, max).map(([id, data]) => ({ id, ref: { path, id }, data: () => data }));
            return { empty: docs.length === 0, size: docs.length, docs };
        },
    });
    const fake = {
        collection: (path) => colRef(path),
        batch() {
            const ops = [];
            return {
                delete: (ref) => ops.push(ref),
                async commit() {
                    if (commitFailure) throw new Error(commitFailure);
                    for (const r of ops) colOf(r.path).delete(r.id);
                },
            };
        },
    };
    Object.defineProperty(CacheFirestore.prototype, 'db', { configurable: true, get: () => fake });
}
const seed = (userId, n, prefix = 'tok') => {
    const col = colOf(FirestoreCollections.USER_SESSIONS(userId));
    for (let i = 0; i < n; i++) col.set(`${prefix}-${i}`, { user_id: userId, expires_in: 3600 });
};
const left = (userId) => colOf(FirestoreCollections.USER_SESSIONS(userId)).size;

beforeEach(installFakeDb);
afterEach(() => Object.defineProperty(CacheFirestore.prototype, 'db', realDb));

test('revoke_all_for_user deletes every session of the user, returns the count, and leaves other users alone', async () => {
    seed('user-a', 3); seed('user-b', 2);
    assert.equal(await UserSession.count_for_user('user-a'), 3);
    assert.equal(await UserSession.revoke_all_for_user('user-a'), 3);
    assert.equal(left('user-a'), 0);
    assert.equal(left('user-b'), 2, 'another user\'s sessions are untouched');
    assert.equal(await UserSession.count_for_user('user-a'), 0);
});

test('revoke_all_for_user needs more than one delete round when the user holds more sessions than one batch', async () => {
    seed('user-big', 1000);
    assert.equal(await UserSession.revoke_all_for_user('user-big'), 1000);
    assert.equal(left('user-big'), 0);
});

test('revoke_all_for_user on a user with no sessions returns 0', async () => {
    assert.equal(await UserSession.revoke_all_for_user('user-none'), 0);
});

test('a store failure propagates: no count is reported for a delete that did not happen', async () => {
    seed('user-a', 2);
    commitFailure = 'commit refused';
    await assert.rejects(UserSession.revoke_all_for_user('user-a'), /commit refused/);
    assert.equal(left('user-a'), 2);
});

test('a user id is required (a falsy id never widens to another path)', async () => {
    for (const bad of [undefined, null, '', 7]) {
        await assert.rejects(UserSession.revoke_all_for_user(bad), /user_id is required/);
        await assert.rejects(UserSession.count_for_user(bad), /user_id is required/);
    }
});

test('a collection that never empties throws instead of looping forever', async () => {
    seed('user-a', 1);
    const fake = Object.getOwnPropertyDescriptor(CacheFirestore.prototype, 'db').get();
    const realBatch = fake.batch;
    fake.batch = () => { const b = realBatch(); return { delete: b.delete, commit: async () => {} }; }; // deletes nothing: a minter that outruns it
    await assert.rejects(UserSession.revoke_all_for_user('user-a'), /still being created/);
});

test('summarize_for_user counts a user\'s sessions by provider and nobody else\'s', async () => {
    const col = colOf(FirestoreCollections.USER_SESSIONS('user-a'));
    col.set('t1', { provider: 'descix' }); col.set('t2', { provider: 'descix' }); col.set('t3', { provider: 'powch' }); col.set('t4', {});
    seed('user-b', 5);
    assert.deepEqual(await UserSession.summarize_for_user('user-a'), { total: 4, by_provider: { descix: 2, powch: 1, unknown: 1 } });
    assert.deepEqual(await UserSession.summarize_for_user('user-none'), { total: 0, by_provider: {} });
    await assert.rejects(UserSession.summarize_for_user(''), /user_id is required/);
});
