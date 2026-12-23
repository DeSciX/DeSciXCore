/**
 * THE ONE builder of the platform key's Workspace credentials (src/workspace/credentials.js).
 *
 * WHAT IT CATCHES:
 *   - a purpose asking for a scope beyond its grant (a wider ask is a wider key);
 *   - ANY credential carrying a subject (domain-wide delegation is removed: every purpose acts as the service
 *     account itself), or a caller passing an acting-user option without a loud WORKSPACE_ACTING_USER_REMOVED;
 *   - a credential built with a missing key, or for an unknown purpose, instead of a coded throw;
 *   - driveShareAddress() answering for a missing or malformed DRIVE_SHARE_ADDRESS, or a second copy of the address;
 *   - the deleted mail.send purpose (mail leaves Gmail for SES) still resolving instead of failing loud, or sendEmail
 *     taking a caller-chosen sender;
 *   - a second builder: any other src module constructing google.auth.JWT.
 * googleapis is mocked: the JWT constructor records its options; nothing reaches Google.
 *
 * Run (from descix-platform-api/): node --test --experimental-test-module-mocks tests/workspace-credentials.test.js
 */
import { test, mock, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAIL_FIXTURE_CONFIG, sesNamedExports } from './helpers/ses-fake.js';

const built = [];
const sent = [];
mock.module('googleapis', {
    namedExports: {
        google: { auth: { JWT: class { constructor(opts) { this.opts = opts; built.push(opts); } } } },
    },
});
mock.module('@aws-sdk/client-sesv2', { namedExports: sesNamedExports(sent) });

const config = {
    ...MAIL_FIXTURE_CONFIG,
    DRIVE_SHARE_ADDRESS: 'drive@fixture.invalid',
    GOOGLE_APPLICATION_CREDENTIALS: { client_email: 'sa@fixture.invalid', private_key: 'fixture-key' },
};
mock.module('@descix/cloud-core', { namedExports: { getCloudConfig: () => config } });

let wc, email;
before(async () => {
    wc = await import('../src/workspace/credentials.js');
    email = await import('../src/email/index.js');
});
beforeEach(() => { built.length = 0; sent.length = 0; });

const SCOPE = {
    DIRECTORY_GROUP: 'https://www.googleapis.com/auth/admin.directory.group',
    DRIVE: 'https://www.googleapis.com/auth/drive',
    CLOUD_PLATFORM: 'https://www.googleapis.com/auth/cloud-platform',
    GL_RETRIEVER: 'https://www.googleapis.com/auth/generative-language.retriever',
    GL_TUNING: 'https://www.googleapis.com/auth/generative-language.tuning',
};

// The grants, written out by hand ON PURPOSE: this is the reviewed contract. Changing a scope in
// WORKSPACE_GRANTS fails here until this table is changed with it.
const EXPECTED_GRANTS = {
    'directory.groups': { scopes: [SCOPE.DIRECTORY_GROUP] },
    'drive': { scopes: [SCOPE.DRIVE] },
    'generative-language': { scopes: [SCOPE.CLOUD_PLATFORM, SCOPE.GL_RETRIEVER, SCOPE.GL_TUNING] },
};

test('WORKSPACE_GRANTS is exactly the reviewed table, frozen, with no acting-user field', () => {
    const actual = Object.fromEntries(Object.entries(wc.WORKSPACE_GRANTS).map(([k, g]) => [k, { scopes: [...g.scopes] }]));
    assert.deepEqual(actual, EXPECTED_GRANTS);
    assert.ok(Object.isFrozen(wc.WORKSPACE_GRANTS));
    for (const g of Object.values(wc.WORKSPACE_GRANTS)) {
        assert.ok(Object.isFrozen(g)); assert.ok(Object.isFrozen(g.scopes));
        assert.deepEqual(Object.keys(g), ['scopes']);
    }
    assert.deepEqual(Object.values(wc.WORKSPACE_PURPOSE).sort(), Object.keys(EXPECTED_GRANTS).sort());
});

test('the delegation machinery is gone from the module', () => {
    for (const name of ['workspaceActingAs', 'delegatedScopes', 'actAsKey']) assert.equal(wc[name], undefined, name);
});

// Every purpose, with every acting-user-looking key configured: the client carries no subject.
const NOISY = { ...config, DESCIX_ROUTER_COMMUNITY_MANAGER: 'router@fixture.invalid', DESCIX_SUPER_USER: 'super@fixture.invalid' };
for (const [purpose, grant] of Object.entries(EXPECTED_GRANTS)) {
    test(`workspaceAuth('${purpose}') asks for exactly its scopes, as the service account itself: no subject`, () => {
        for (const cfg of [config, NOISY]) {
            built.length = 0;
            const client = wc.workspaceAuth(purpose, cfg);
            assert.equal(built.length, 1);
            assert.deepEqual(built[0], { email: 'sa@fixture.invalid', key: 'fixture-key', scopes: grant.scopes });
            assert.ok(!Object.hasOwn(built[0], 'subject') && !Object.hasOwn(client.opts, 'subject'), JSON.stringify(built[0]));
        }
    });
}

test('no JWT is built with a subject across every purpose', () => {
    for (const purpose of Object.values(wc.WORKSPACE_PURPOSE)) wc.workspaceAuth(purpose, NOISY);
    assert.equal(built.length, Object.keys(EXPECTED_GRANTS).length);
    for (const opts of built) assert.ok(!('subject' in opts), JSON.stringify(opts));
});

test('an acting-user option is refused loud, naming the removal, before any client', () => {
    const code = (fn) => assert.throws(fn, (e) => { assert.equal(e.code, 'WORKSPACE_ACTING_USER_REMOVED', e.message); assert.match(e.message, /DRIVE_SHARE_ADDRESS/); return true; });
    code(() => wc.workspaceAuth('drive', config, { subject: 'u@fixture.invalid' }));
    code(() => wc.workspaceAuth('drive', config, 'u@fixture.invalid'));
    code(() => wc.workspaceAuth('generative-language', config, null));
    assert.equal(built.length, 0, 'no client was built');
});

test('driveShareAddress() returns the configured address, trimmed, under the exported key name', () => {
    assert.equal(wc.DRIVE_SHARE_ADDRESS, 'DRIVE_SHARE_ADDRESS');
    assert.equal(wc.driveShareAddress(config), 'drive@fixture.invalid');
    assert.equal(wc.driveShareAddress({ DRIVE_SHARE_ADDRESS: ' drive@fixture.invalid\n' }), 'drive@fixture.invalid');
});

test('driveShareAddress() fails loud, coded, on a missing or malformed value (no default, no Name <addr>)', () => {
    const code = (cfg, c) => assert.throws(() => wc.driveShareAddress(cfg), (e) => { assert.equal(e.code, c, e.message); assert.match(e.message, /DRIVE_SHARE_ADDRESS/); return true; });
    for (const cfg of [undefined, {}, { DRIVE_SHARE_ADDRESS: null }, { DRIVE_SHARE_ADDRESS: '  ' }]) code(cfg, 'DRIVE_SHARE_ADDRESS_MISSING');
    for (const v of ['not-an-email', 'a@x.invalid, b@y.invalid', 'Drive <drive@fixture.invalid>', 42, 'drive@fixture.invalid\r\nBcc: x@y.invalid']) {
        code({ DRIVE_SHARE_ADDRESS: v }, 'DRIVE_SHARE_ADDRESS_INVALID');
    }
});

test('fails loud, coded, before any client: unknown purpose, missing key', () => {
    const code = (fn, c) => assert.throws(fn, (e) => { assert.equal(e.code, c, e.message); return true; });
    code(() => wc.workspaceAuth('gmail.full', config), 'WORKSPACE_PURPOSE_UNKNOWN');
    code(() => wc.workspaceAuth('constructor', config), 'WORKSPACE_PURPOSE_UNKNOWN');
    code(() => wc.workspaceAuth('mail.send', config), 'WORKSPACE_PURPOSE_UNKNOWN');
    code(() => wc.workspaceAuth('directory.groups', { ...config, GOOGLE_APPLICATION_CREDENTIALS: null }), 'WORKSPACE_CREDENTIALS_MISSING');
    code(() => wc.workspaceAuth('drive', { ...config, GOOGLE_APPLICATION_CREDENTIALS: null }), 'WORKSPACE_CREDENTIALS_MISSING');
    code(() => wc.workspaceAuth('drive', { ...config, GOOGLE_APPLICATION_CREDENTIALS: { client_email: 'sa@fixture.invalid' } }), 'WORKSPACE_CREDENTIALS_MISSING');
    assert.equal(built.length, 0, 'no client was built');
});

test('mail is not a Workspace purpose: sendEmail builds no Google credential and sends through SES', async () => {
    await email.sendEmail('to@fixture.invalid', 'S', 'b');
    assert.equal(built.length, 0, 'no JWT was built for mail');
    assert.equal(sent.length, 1);
});

test('sendEmail refuses any fromEmail, valid or not, before anything is sent', async () => {
    for (const from of ['other@fixture.invalid', 'router@fixture.invalid', '']) {
        await assert.rejects(email.sendEmail('to@fixture.invalid', 'S', 'b', from), (e) => e.code === 'EMAIL_SENDER_NOT_SELECTABLE');
    }
    assert.equal(built.length, 0);
    assert.equal(sent.length, 0);
});

test('no src module still names the removed delegation API or the old share address', () => {
    const src = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
    const offenders = [];
    const walk = (dir) => {
        for (const name of readdirSync(dir)) {
            const p = path.join(dir, name);
            if (statSync(p).isDirectory()) walk(p);
            else if (p.endsWith('.js') && /workspaceActingAs|delegatedScopes|actAsKey|WORKSPACE_ACT_AS_MISSING|configuredSenderAddress|dip@descix\.net/.test(readFileSync(p, 'utf8'))) offenders.push(path.relative(src, p));
        }
    };
    walk(src);
    assert.deepEqual(offenders, []);
});

test('one builder: no other platform-api src module constructs google.auth.JWT', () => {
    const src = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
    const owner = path.join(src, 'workspace', 'credentials.js');
    const offenders = [];
    const walk = (dir) => {
        for (const name of readdirSync(dir)) {
            const p = path.join(dir, name);
            if (statSync(p).isDirectory()) walk(p);
            else if (p.endsWith('.js') && p !== owner && /\bauth\.JWT\s*\(|new\s+JWT\s*\(/.test(readFileSync(p, 'utf8'))) offenders.push(path.relative(src, p));
        }
    };
    walk(src);
    assert.deepEqual(offenders, []);
});
