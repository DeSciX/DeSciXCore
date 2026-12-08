/**
 * The UserSession contract (src/storageUtils.js): USER_SESSION_FIELDS is the one owner of the stored shape,
 * normalizeUserSession(partial) returns the full bag, and a session with no `kind` is a root.
 * Pure: no store. The store-backed behaviour (derive, is_authenticated) is tested in
 * descix-platform-api/tests/app-session-owner.test.js.
 *
 * Run (from descix-cloud-core/): node --test tests/user-session-contract.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
    UserSession, UserSessionShapeError, USER_SESSION_KIND, USER_SESSION_FIELDS, normalizeUserSession, hashSessionToken, Timestamp,
} from '../src/index.js';
import { assertValidAppId, composeUserAppId, APP_ID_MAX } from '../src/naming/index.js';
import { secretPath } from '../src/secretPath.js';

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const ROOT_TOKEN = 'root-token-fixture';
const PARENT = sha256(ROOT_TOKEN);
const shapeError = (field) => (e) => { assert.ok(e instanceof UserSessionShapeError, String(e)); assert.equal(e.code, 'SESSION_SHAPE_INVALID'); assert.equal(e.field, field); return true; };

const rootSession = () => new UserSession('descix', ROOT_TOKEN, null, 86400, 'descix', 'Bearer', null, 'u1');
const appBag = (over = {}) => ({ kind: 'app', app_id: 'powch', parent: PARENT, issued_from: { provider: 'descix' }, app_epoch: 0, ...over });

test('to_dict() emits exactly the contract keys, and normalize returns exactly them', () => {
    const keys = Object.keys(USER_SESSION_FIELDS);
    assert.deepEqual(Object.keys(rootSession().to_dict()), keys);
    assert.deepEqual(Object.keys(normalizeUserSession({ provider: 'p', access_token: 't', user_id: 'u', extra_unknown: 1 })), keys);
    const app = new UserSession('descix', 'app-token', null, 100, 'app:powch', 'Bearer', null, 'u1', null, appBag());
    assert.deepEqual(Object.keys(app.to_dict()), keys);
});

test('a session with no kind is a root; kind:root is written explicitly by a root', () => {
    const legacy = UserSession.from_dict({ provider: 'descix', access_token: ROOT_TOKEN, expires_in: 10, user_id: 'u1', create_datetime: new Date() });
    assert.equal(legacy.kind, USER_SESSION_KIND.ROOT);
    assert.equal(legacy.app_id, null);
    assert.equal(legacy.parent, null);
    assert.equal(legacy.issued_from, null);
    assert.equal(rootSession().to_dict().kind, 'root');
});

test('a root carries token_hash = sha256(access_token); an app session carries none', () => {
    assert.equal(rootSession().token_hash, PARENT);
    assert.equal(hashSessionToken(ROOT_TOKEN), PARENT);
    const app = new UserSession('descix', 'app-token', null, 100, 'app:powch', 'Bearer', null, 'u1', null, appBag());
    assert.equal(app.token_hash, null);
    assert.throws(() => normalizeUserSession({ access_token: ROOT_TOKEN, token_hash: sha256('other') }), shapeError('token_hash'));
});

test('create_datetime round-trips as a Timestamp in storage and a Date in memory', () => {
    const d = rootSession().to_dict();
    assert.ok(d.create_datetime instanceof Timestamp);
    assert.ok(UserSession.from_dict(d).create_datetime instanceof Date);
});

test('an app session needs app_id, a 64-hex parent and issued_from.provider (each refusal)', () => {
    assert.equal(normalizeUserSession({ access_token: 't', ...appBag() }).kind, 'app');
    assert.throws(() => normalizeUserSession({ access_token: 't', ...appBag({ app_id: null }) }), shapeError('app_id'));
    assert.throws(() => normalizeUserSession({ access_token: 't', ...appBag({ app_id: '' }) }), shapeError('app_id'));
    assert.throws(() => normalizeUserSession({ access_token: 't', ...appBag({ parent: ROOT_TOKEN }) }), shapeError('parent'));
    assert.throws(() => normalizeUserSession({ access_token: 't', ...appBag({ parent: null }) }), shapeError('parent'));
    assert.throws(() => normalizeUserSession({ access_token: 't', ...appBag({ issued_from: null }) }), shapeError('issued_from'));
    assert.throws(() => normalizeUserSession({ access_token: 't', ...appBag({ issued_from: { client_id: 'c' } }) }), shapeError('issued_from'));
    assert.throws(() => normalizeUserSession({ access_token: 't', ...appBag({ issued_from: { provider: 'x', client_id: 5 } }) }), shapeError('issued_from'));
});

test('a root refuses app fields; an unknown kind is refused', () => {
    assert.throws(() => normalizeUserSession({ access_token: 't', kind: 'root', app_id: 'powch' }), shapeError('app_id'));
    assert.throws(() => normalizeUserSession({ access_token: 't', parent: PARENT }), shapeError('parent'));
    assert.throws(() => normalizeUserSession({ access_token: 't', kind: 'delegated' }), shapeError('kind'));
    assert.throws(() => normalizeUserSession(null), shapeError('*'));
});

test('a stored doc that is incoherent fails loud on load, it is not coerced into a root', () => {
    assert.throws(() => UserSession.from_dict({ provider: 'descix', access_token: 't', user_id: 'u', kind: 'app' }), shapeError('app_id'));
});

test('expires_at / is_expired', () => {
    const s = new UserSession('descix', 't', null, 60, null, null, null, 'u', new Date(1000));
    assert.equal(UserSession.expires_at(s).getTime(), 61000);
    assert.equal(UserSession.is_expired(s, new Date(61000)), false);
    assert.equal(UserSession.is_expired(s, new Date(61001)), true);
    assert.equal(UserSession.expires_at(new UserSession('descix', 't', null, null, null, null, null, 'u')), null);
});

test('assertValidAppId: letters, digits, _ and - (first alphanumeric), case-sensitive; nothing else', () => {
    for (const ok of ['powch', 'daita', 'egpt-labgroup', 'egpt-fatswarm', 'descix_ssgpod', 'a', '0x1', 'a-b_c-9', 'Powch', 'daita-Qm9iX_A-b']) {
        assert.equal(assertValidAppId(ok), ok, 'ids are returned verbatim, never normalized');
    }
    const bad = ['', 'a/b', 'a b', '.', '..', 'x'.repeat(265), null, undefined, 7, {}, ['a'],
        'a\u0000b', 'a\u0007b', 'a#b', 'a\u200bb', 'caf\u00e9', '-x', '_x', 'a.b', 'a@b', 'a\nb', 'a\tb', ' powch', 'powch ', 'a\u00a0b'];
    for (const b of bad) assert.throws(() => assertValidAppId(b), /app_id/, JSON.stringify(b));
    assert.equal(assertValidAppId('a'.repeat(264)).length, 264);
});

test('an id composeUserAppId produces for a passkey user id (mixed case, - and _) is a valid app id; ids differing only in case are distinct', () => {
    const uid = 'Qm9iX0FsaWNlLTEyMzQ1Njc4OTA'.slice(0, 27); // 27 chars, base64url-like
    assert.equal(uid.length, 27);
    const id = composeUserAppId('DAITA', uid);
    assert.equal(id, `daita-${uid}`);
    assert.equal(assertValidAppId(id), id);
    assert.equal(composeUserAppId('ABCDEFG', uid).length, 35, 'the longest real shape: a 7-char community id + - + a 27-char user id');
    for (const u of ['AbC-_xYz', 'a_B-c', 'Z9']) assert.equal(assertValidAppId(composeUserAppId('powch', u)), `powch-${u}`);
    assert.notEqual(composeUserAppId('daita', 'ABC'), composeUserAppId('daita', 'abc'));
    assert.equal(assertValidAppId(composeUserAppId('daita', 'U'.repeat(256))).length, 'daita-'.length + 256);
    assert.ok(composeUserAppId('daita', 'U'.repeat(256)).length <= APP_ID_MAX);
});

test('REPORTED CLASS: a user app of an email-keyed legacy user (uid with @ and .) is composable but refused as an app id', () => {
    const id = composeUserAppId('daita', 'alex@example.org');
    assert.equal(id, 'daita-alex@example.org');
    assert.throws(() => assertValidAppId(id), /Invalid app_id/);
});

test('composeUserAppId keeps its messages after sharing the doc-id check', () => {
    assert.throws(() => composeUserAppId('c', 'a/b'), /Invalid uid 'a\/b': '\/' is not allowed in a Firestore doc id\./);
    assert.throws(() => composeUserAppId('c', 'a b'), /Invalid uid 'a b': whitespace is not allowed\./);
    assert.throws(() => composeUserAppId('c', '..'), /Invalid uid '\.\.': '\.' and '\.\.' are reserved doc ids\./);
    assert.throws(() => composeUserAppId('c', 'x'.repeat(257)), /Invalid uid: exceeds 256 chars \(got 257\)\./);
    assert.equal(composeUserAppId('C', 'Ab@x.y'), 'c-Ab@x.y');
});

test('issued_from is recordable on a ROOT: { provider, client_id?, chain_id? }; refused when malformed', () => {
    const r = new UserSession('oauth', 't', null, 60, 'mcp:read', 'Bearer', null, 'u', null, { issued_from: { provider: 'oauth', client_id: 'c1', chain_id: 'ch1', junk: 1 } });
    assert.deepEqual(r.issued_from, { provider: 'oauth', client_id: 'c1', chain_id: 'ch1' });
    assert.equal(r.kind, 'root');
    assert.deepEqual(UserSession.from_dict(r.to_dict()).issued_from, r.issued_from);
    for (const bad of [{}, { provider: '' }, { provider: 'x', client_id: 5 }, { provider: 'x', chain_id: '' }, 'oauth', []]) {
        assert.throws(() => normalizeUserSession({ access_token: 't', issued_from: bad }), shapeError('issued_from'), JSON.stringify(bad));
    }
});

test('ceiling: a non-empty string or null on both kinds; it round-trips', () => {
    const root = new UserSession('oauth', 't', null, 60, 'mcp:read', 'Bearer', null, 'u', null, { ceiling: 'mcp:read' });
    assert.equal(root.ceiling, 'mcp:read');
    assert.equal(UserSession.from_dict(root.to_dict()).ceiling, 'mcp:read');
    assert.equal(rootSession().ceiling, null);
    const app = new UserSession('oauth', 'a', null, 60, 'app:powch', 'Bearer', null, 'u', null, appBag({ ceiling: 'mcp:read' }));
    assert.equal(app.ceiling, 'mcp:read');
    for (const bad of ['', 5, {}]) assert.throws(() => normalizeUserSession({ access_token: 't', ceiling: bad }), shapeError('ceiling'));
});

test('app_epochs (root) and app_epoch (app): integers, on the right kind only', () => {
    const root = new UserSession('descix', 't', null, 60, null, null, null, 'u', null, { app_epochs: { powch: 2 } });
    assert.deepEqual(root.app_epochs, { powch: 2 });
    for (const bad of [{ powch: 0 }, { powch: 1.5 }, { powch: '1' }, [], 'x']) {
        assert.throws(() => normalizeUserSession({ access_token: 't', app_epochs: bad }), shapeError('app_epochs'), JSON.stringify(bad));
    }
    assert.throws(() => normalizeUserSession({ access_token: 't', app_epoch: 1 }), shapeError('app_epoch'));
    assert.throws(() => normalizeUserSession({ access_token: 't', ...appBag({ app_epoch: null }) }), shapeError('app_epoch'));
    assert.throws(() => normalizeUserSession({ access_token: 't', ...appBag({ app_epoch: -1 }) }), shapeError('app_epoch'));
    assert.throws(() => normalizeUserSession({ access_token: 't', ...appBag({ app_epoch: 1.5 }) }), shapeError('app_epoch'));
    assert.throws(() => normalizeUserSession({ access_token: 't', ...appBag({ app_epochs: { x: 1 } }) }), shapeError('app_epochs'));
    assert.throws(() => normalizeUserSession({ access_token: 't', ...appBag({ issued_from: null }) }), shapeError('issued_from'));
});

test('the stored token_hash is checked on load: a root whose stored hash is not sha256(its token) fails loud', () => {
    const doc = rootSession().to_dict();
    assert.equal(UserSession.from_dict(doc).token_hash, PARENT);
    assert.throws(() => UserSession.from_dict({ ...doc, token_hash: sha256('someone else') }), shapeError('token_hash'));
    assert.throws(() => UserSession.from_dict({ ...appBag(), provider: 'descix', access_token: 'a', user_id: 'u', token_hash: PARENT }), shapeError('token_hash'));
});

test('secretPath is the one redaction owner and is stable', () => {
    assert.match(secretPath('UserCache/u/Sessions', 'tok'), /^UserCache\/u\/Sessions\/redacted-[0-9a-f]{16}$/);
    assert.equal(secretPath('UserCache/u/Sessions', 'tok'), `UserCache/u/Sessions/redacted-${sha256('tok').slice(0, 16)}`);
    assert.throws(() => secretPath('UserCache/u', 'tok'), /secretPath/);
});

test('minted_host: in the contract as a nullable string on both kinds; it round-trips through to_dict/from_dict on both', () => {
    assert.deepEqual({ ...USER_SESSION_FIELDS.minted_host }, { type: 'string', nullable: true, strict: true, kinds: 'both' });
    assert.equal(rootSession().minted_host, null, 'absent is null');
    const root = new UserSession('powch', 't', null, 60, 'powch', 'Bearer', null, 'u', null, { minted_host: 'https://descix.net' });
    assert.equal(root.minted_host, 'https://descix.net');
    assert.equal(UserSession.from_dict(root.to_dict()).minted_host, 'https://descix.net');
    const app = new UserSession('powch', 'a', null, 60, 'app:powch', 'Bearer', null, 'u', null, appBag({ minted_host: 'https://localhost:5173' }));
    assert.equal(UserSession.from_dict(app.to_dict()).minted_host, 'https://localhost:5173');
});

test('minted_host: an exact https origin or null; anything else is refused by name, on write and on load', () => {
    for (const ok of ['https://descix.net', 'https://dev.descix.net', 'https://egpt-frqtl.dev.descix.net', 'https://fatswarm.com', 'https://localhost:5173', 'https://127.0.0.1:4000', null]) {
        assert.equal(normalizeUserSession({ access_token: 't', minted_host: ok }).minted_host, ok, String(ok));
    }
    for (const bad of ['https://descix.net/', 'https://descix.net/device', 'https://descix.net?code=x', 'https://descix.net#x', 'http://descix.net',
        'descix.net', '//descix.net', 'null', '', 'https://DESCIX.net', 'https://descix.net:443', 'https://u:p@descix.net', 'wss://descix.net', 5, {}, []]) {
        assert.throws(() => normalizeUserSession({ access_token: 't', minted_host: bad }), shapeError('minted_host'), JSON.stringify(bad));
    }
    assert.throws(() => UserSession.from_dict({ ...rootSession().to_dict(), minted_host: 'https://descix.net/x' }), shapeError('minted_host'));
});

test('the constructor and from_dict carry every contract key without re-listing them: no kind field is dropped on write or load', () => {
    const bag = { ceiling: 'mcp:read', issued_from: { provider: 'oauth', client_id: 'c' }, app_epochs: { powch: 1 }, minted_host: 'https://descix.net' };
    const full = new UserSession('oauth', 'tok', null, 60, 'mcp:read', 'Bearer', null, 'u', null, bag);
    const back = UserSession.from_dict(full.to_dict());
    for (const [key, value] of Object.entries(bag)) {
        assert.deepEqual(full[key], value, `the constructor kept ${key}`);
        assert.deepEqual(back[key], value, `from_dict kept ${key}`);
    }
    const appKeys = appBag({ minted_host: 'https://descix.net' });
    const app = UserSession.from_dict(new UserSession('oauth', 'a', null, 60, 'app:powch', 'Bearer', null, 'u', null, appKeys).to_dict());
    for (const [key, value] of Object.entries(appKeys)) assert.deepEqual(app[key], value, `app session: ${key}`);
});
