/**
 * The mail configuration contract (src/email/config.js MAIL_CONFIG_KEYS, normalizeMailConfig) and its schema.
 *
 * WHAT IT CATCHES:
 *   - a mail key added to the table without its config-schema.json entry (a secret not declared secret, so it
 *     could be logged; a key not a dev-override key, so the local stack cannot carry it), or a schema mail key
 *     the table does not own (mirror drift);
 *   - a missing or malformed required key that does not throw a coded error NAMING the key and not the value,
 *     or that lets sendEmail build an SES client first;
 *   - an optional key that, unset, is not null in the bag.
 *
 * Run (from descix-platform-api/): node --test --experimental-test-module-mocks tests/mail-config-owner.test.js
 */
import { test, mock, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAIL_FIXTURE_CONFIG, sesNamedExports } from './helpers/ses-fake.js';

const sent = [];
const clients = [];
mock.module('@aws-sdk/client-sesv2', { namedExports: sesNamedExports(sent, { clients }) });
let config = { ...MAIL_FIXTURE_CONFIG };
mock.module('@descix/cloud-core', { namedExports: { getCloudConfig: () => config } });

let mod, email;
before(async () => {
    mod = await import('../src/email/config.js');
    email = await import('../src/email/index.js');
});
beforeEach(() => { sent.length = 0; clients.length = 0; config = { ...MAIL_FIXTURE_CONFIG }; });

const schema = JSON.parse(readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)),
    '..', '..', 'descix-cloud-core', 'config-schema.json'), 'utf8'));

test('the key table is exactly the six mail keys, frozen', () => {
    assert.deepEqual(Object.keys(mod.MAIL_CONFIG_KEYS).sort(), [
        'AWS_SES_ACCESS_KEY_ID', 'AWS_SES_REGION', 'AWS_SES_SECRET_ACCESS_KEY',
        'MAIL_FROM_ADDRESS', 'MAIL_REPLY_TO', 'SES_CONFIGURATION_SET']);
    assert.ok(Object.isFrozen(mod.MAIL_CONFIG_KEYS));
    for (const spec of Object.values(mod.MAIL_CONFIG_KEYS)) assert.ok(Object.isFrozen(spec));
});

test('conformance: every mail key is a schema dev-override key; secret exactly when declared a schema secret key', () => {
    for (const [key, spec] of Object.entries(mod.MAIL_CONFIG_KEYS)) {
        assert.ok(schema.dev_override_keys.keys.includes(key), `${key} is not in config-schema.json dev_override_keys`);
        assert.equal(schema.secret_keys.keys.includes(key), spec.secret, `${key}: secret flag and schema secret_keys disagree`);
    }
});

test('conformance: the schema names no mail key the table does not own, and no Gmail sender key', () => {
    const owned = new Set(Object.keys(mod.MAIL_CONFIG_KEYS));
    const all = [...schema.dev_override_keys.keys, ...schema.secret_keys.keys];
    for (const key of all) {
        if (/^(MAIL_|AWS_SES_|SES_)/.test(key)) assert.ok(owned.has(key), `${key} is a mail key the owner does not declare`);
    }
    assert.ok(!all.includes('GMAIL_SENDER_EMAIL'));
});

test('a complete config normalizes to the full bag', () => {
    assert.deepEqual(mod.normalizeMailConfig(MAIL_FIXTURE_CONFIG), { ...MAIL_FIXTURE_CONFIG });
});

test('optional keys unset are null in the bag; values are trimmed', () => {
    const bag = mod.normalizeMailConfig({
        ...MAIL_FIXTURE_CONFIG,
        MAIL_FROM_ADDRESS: ' noreply@fixture.invalid\n', MAIL_REPLY_TO: undefined, SES_CONFIGURATION_SET: '  ',
        AWS_SES_SECRET_ACCESS_KEY: 'fixture-secret-access-key\n',
    });
    assert.equal(bag.MAIL_FROM_ADDRESS, 'noreply@fixture.invalid');
    assert.equal(bag.MAIL_REPLY_TO, null);
    assert.equal(bag.SES_CONFIGURATION_SET, null);
    assert.equal(bag.AWS_SES_SECRET_ACCESS_KEY, 'fixture-secret-access-key');
});

test('every required key unset, null or blank throws MAIL_CONFIG_MISSING naming the key', () => {
    for (const [key, spec] of Object.entries(mod.MAIL_CONFIG_KEYS)) {
        if (!spec.required) continue;
        for (const unsetValue of [undefined, null, '', '  \n']) {
            assert.throws(() => mod.normalizeMailConfig({ ...MAIL_FIXTURE_CONFIG, [key]: unsetValue }), (e) => {
                assert.equal(e.code, 'MAIL_CONFIG_MISSING');
                assert.ok(e.message.includes(key), e.message);
                return true;
            }, key);
        }
    }
});

test('a malformed value throws a coded error naming the key and never the value', () => {
    const cases = [
        ['AWS_SES_REGION', 'Not A Region', 'MAIL_CONFIG_INVALID'],
        ['AWS_SES_REGION', 7, 'MAIL_CONFIG_INVALID'],
        ['SES_CONFIGURATION_SET', 'bad set!', 'MAIL_CONFIG_INVALID'],
        ['AWS_SES_ACCESS_KEY_ID', 'two words', 'MAIL_CONFIG_INVALID'],
        ['AWS_SES_SECRET_ACCESS_KEY', 'has space inside', 'MAIL_CONFIG_INVALID'],
        ['MAIL_FROM_ADDRESS', 'not-an-address', 'MAIL_CONFIG_INVALID'],
        ['MAIL_FROM_ADDRESS', 'DeSciX <router@fixture.invalid>', 'MAIL_CONFIG_INVALID'],
        ['MAIL_REPLY_TO', 'Support <reply@fixture.invalid>', 'MAIL_CONFIG_INVALID'],
        ['MAIL_FROM_ADDRESS', 'a@x.invalid, b@evil.invalid', 'MAIL_CONFIG_INVALID'],
        ['MAIL_REPLY_TO', 'reply@fixture.invalid\r\nBcc: a@evil.invalid', 'MAIL_CONFIG_INVALID'],
    ];
    for (const [key, value, code] of cases) {
        assert.throws(() => mod.normalizeMailConfig({ ...MAIL_FIXTURE_CONFIG, [key]: value }), (e) => {
            assert.equal(e.code, code);
            assert.ok(e.message.includes(key), e.message);
            if (typeof value === 'string') assert.ok(!e.message.includes(value.trim().slice(0, 7)), `the value appears: ${e.message}`);
            return true;
        }, `${key}=${String(value)}`);
    }
});

test('sendEmail with any required mail key missing throws coded BEFORE an SES client exists, sends nothing', async () => {
    for (const [key, spec] of Object.entries(mod.MAIL_CONFIG_KEYS)) {
        if (!spec.required) continue;
        config = { ...MAIL_FIXTURE_CONFIG, [key]: undefined };
        await assert.rejects(email.sendEmail('to@fixture.invalid', 'S', 'b'), (e) => e.code === 'MAIL_CONFIG_MISSING' && e.message.includes(key));
    }
    assert.equal(clients.length, 0, 'no SES client was built');
    assert.equal(sent.length, 0);
});

test('the Gmail-era keys are no longer read: GMAIL_SENDER_EMAIL is not a Reply-To source', async () => {
    config = { ...MAIL_FIXTURE_CONFIG, MAIL_REPLY_TO: undefined, GMAIL_SENDER_EMAIL: 'old@fixture.invalid' };
    await email.sendEmail('to@fixture.invalid', 'S', 'b');
    assert.ok(!/^Reply-To:/m.test(sent[0]), sent[0]);
    assert.ok(!sent[0].includes('old@fixture.invalid'));
});
