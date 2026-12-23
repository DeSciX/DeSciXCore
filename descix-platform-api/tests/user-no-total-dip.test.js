/**
 * The User model no longer carries `total_dip` or `incrementDip` (the DIP ledger replaced them; no reader).
 *
 * The constructor is POSITIONAL, so dropping a parameter shifts every argument after it. The slot test
 * builds a doc whose every constructor-backed field holds a distinct value and checks each lands on its
 * own field through from_firestore (the one call site that passes more than an id); it fails on the
 * pre-change model because the stored total_dip is still carried.
 * A stored doc that still carries `total_dip` must load, the field simply ignored. A whole-document write
 * (put_doc, merge:true) neither writes nor removes it: the stale stored value is left in place.
 *
 * Firestore is an in-memory fake standing in for CacheFirestore. Nothing leaves the process.
 *
 * Run (from descix-platform-api/): node --test --experimental-test-module-mocks tests/user-no-total-dip.test.js
 */
import { test, mock, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const real = await import('@descix/cloud-core');
const store = new Map();
const coll = (p) => { if (!store.has(p)) store.set(p, new Map()); return store.get(p); };

class FakeCacheFirestore {
    async get_doc(p, id) { const d = coll(p).get(id); return d ? structuredClone(d) : null; }
    async put_doc(p, id, data) { coll(p).set(id, { ...(coll(p).get(id) || {}), ...structuredClone(data) }); return true; }
}
mock.module('@descix/cloud-core', { namedExports: { ...real, CacheFirestore: FakeCacheFirestore } });

let User, UserCommunityStats;
before(async () => { ({ User, UserCommunityStats } = await import('../src/models/index.js')); });
beforeEach(() => store.clear());

const USERS = () => real.FirestoreCollections.USERS();

test('User has no total_dip field and no incrementDip; the other counters stay', () => {
    const u = new User('u1');
    assert.equal('total_dip' in u, false);
    assert.equal('total_dip' in u.to_dict(), false);
    assert.equal(typeof User.prototype.incrementDip, 'undefined');
    for (const m of ['incrementRep', 'incrementRefGeneric', 'incrementDipCommission']) assert.equal(typeof User.prototype[m], 'function', m);
    assert.equal('total_dip' in User._newDocData('u1', { email: 'a@example.org' }, 'discord', 'd', null), false);
});

test('UserCommunityStats.incrementDip (community_dip, a different field) is untouched', () => {
    assert.equal(typeof UserCommunityStats.prototype.incrementDip, 'function');
});

test('from_firestore maps every constructor-backed field to its own slot, and ignores a stored total_dip', async () => {
    coll(USERS()).set('u1', {
        id: 'u1', email: 'a@example.org', user_info: { n: 1 }, wallet_address: '0xw', signature: '0xs', roles: {},
        total_rep: 11, total_ref_generic: 12, total_dip: 9999, claimed_promotions: ['promo-1'],
        accumulated_ref_commission: 14, accumulated_rep_commission: 15, accumulated_dip_commission: 16,
        base_folder_id: 'folder-1', nfts: { n1: { x: 1 } }, ad_campaigns: { c1: { y: 2 } },
        pending_referral_code: 'ref-1', api_signatures: [{ id: 's1' }],
    });
    const u = await User.from_firestore('u1');
    assert.equal(u.total_rep, 11);
    assert.equal(u.total_ref_generic, 12);
    assert.deepEqual(u.claimed_promotions, ['promo-1']);
    assert.equal(u.accumulated_ref_commission, 14);
    assert.equal(u.accumulated_rep_commission, 15);
    assert.equal(u.accumulated_dip_commission, 16);
    assert.equal(u.base_folder_id, 'folder-1');
    assert.deepEqual([...u.nfts.keys()], ['n1']);
    assert.deepEqual([...u.ad_campaigns.keys()], ['c1']);
    assert.equal(u.pending_referral_code, 'ref-1');
    assert.deepEqual(u.api_signatures, [{ id: 's1' }]);
    assert.equal('total_dip' in u, false, 'the stored field is ignored');
});

test('a whole-document write leaves a stored total_dip in place (merge:true; nothing reads it)', async () => {
    coll(USERS()).set('u1', { id: 'u1', email: 'a@example.org', total_dip: 9999 });
    const u = await User.from_firestore('u1');
    await u.to_firestore();
    assert.equal(coll(USERS()).get('u1').total_dip, 9999);
});
