/**
 * The SES transport (src/email/ses.js) behind sendEmail: SES v2 SendEmail with Content.Raw.
 *
 * WHAT IT CATCHES:
 *   - the wire message differing from the MIME sendEmail builds (the Raw bytes are that MIME, CRLF line ends);
 *   - a FromEmailAddress on the command: SES then uses it INSTEAD of the Raw From header and the message loses its
 *     `DeSciX` display name (measured on PROD); the From value has one owner, the MIME header sendEmail writes;
 *   - the destination or ConfigurationSetName wrong, or the configuration set sent when unset;
 *   - the client built without the configured region and explicit credentials, or rebuilt for every send;
 *   - List-Unsubscribe headers dropped on the way to SES;
 *   - a provider answer without MessageId returned instead of thrown; an SES error swallowed;
 *   - sendRawViaSes not taking an injected client.
 * The SES SDK is faked; nothing leaves the process.
 *
 * Run (from descix-platform-api/): node --test --experimental-test-module-mocks tests/send-email-ses-transport.test.js
 */
import { test, mock, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { MAIL_FIXTURE_CONFIG, sesNamedExports } from './helpers/ses-fake.js';

const sent = [];
const commands = [];
const clients = [];
const ses = sesNamedExports(sent, { commands, clients });
mock.module('@aws-sdk/client-sesv2', { namedExports: ses });
let config = { ...MAIL_FIXTURE_CONFIG };
mock.module('@descix/cloud-core', { namedExports: { getCloudConfig: () => config } });

let email, transport;
before(async () => {
    email = await import('../src/email/index.js');
    transport = await import('../src/email/ses.js');
});
beforeEach(() => {
    sent.length = 0; commands.length = 0; config = { ...MAIL_FIXTURE_CONFIG };
    ses.setAnswer((n) => ({ MessageId: `ses-id-${n}` }));
});

test('the SES command: raw bytes with CRLF, one destination, no FromEmailAddress, configuration set', async () => {
    const out = await email.sendEmail('to@fixture.invalid', 'Hello', 'line one\nline two');
    assert.deepEqual(out, { message_id: 'ses-id-1' });
    const [input] = commands;
    assert.deepEqual(input.Destination, { ToAddresses: ['to@fixture.invalid'] });
    assert.ok(!Object.hasOwn(input, 'FromEmailAddress'), 'SES must read the From header of the Raw message (display name kept)');
    assert.match(Buffer.from(input.Content.Raw.Data).toString('utf8'), /^From: DeSciX <router@fixture\.invalid>\r\n/);
    assert.equal(input.ConfigurationSetName, 'fixture-set');
    const wire = Buffer.from(input.Content.Raw.Data).toString('utf8');
    assert.equal(wire,
        'From: DeSciX <router@fixture.invalid>\r\nTo: to@fixture.invalid\r\nReply-To: reply@fixture.invalid\r\nSubject: Hello\r\n'
        + 'MIME-Version: 1.0\r\nContent-Type: text/plain; charset="UTF-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n'
        + Buffer.from('line one\r\nline two').toString('base64'));
    assert.ok(!/(?<!\r)\n/.test(wire), 'every line break is CRLF');
});

test('without a configuration set the command names none', async () => {
    config = { ...MAIL_FIXTURE_CONFIG, SES_CONFIGURATION_SET: undefined };
    await email.sendEmail('to@fixture.invalid', 'S', 'b');
    assert.ok(!Object.hasOwn(commands[0], 'ConfigurationSetName'), JSON.stringify(commands[0]));
});

test('without MAIL_REPLY_TO the message has no Reply-To header', async () => {
    config = { ...MAIL_FIXTURE_CONFIG, MAIL_REPLY_TO: undefined };
    await email.sendEmail('to@fixture.invalid', 'S', 'b');
    assert.ok(!/^Reply-To:/mi.test(sent[0]), sent[0]);
});

test('List-Unsubscribe and List-Unsubscribe-Post reach SES, after Subject, on an html message', async () => {
    await email.sendEmail('to@fixture.invalid', 'S', 'text', null, {
        html: '<p>hi</p>',
        headers: { 'List-Unsubscribe': '<https://x.invalid/u?t=1>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
    });
    const head = sent[0].split('\n\n')[0].split('\n');
    const at = (prefix) => head.findIndex((l) => l.startsWith(prefix));
    assert.ok(at('List-Unsubscribe: <https://x.invalid/u?t=1>') > at('Subject:'));
    assert.ok(head.includes('List-Unsubscribe-Post: List-Unsubscribe=One-Click'));
    assert.ok(sent[0].includes('Content-Type: multipart/alternative'));
});

test('the client is built with the configured region and explicit credentials, once per credential set', async () => {
    const before = clients.length;
    await email.sendEmail('to@fixture.invalid', 'A', 'b');
    await email.sendEmail('to@fixture.invalid', 'B', 'b');
    const built = clients.slice(before);
    assert.ok(built.length <= 1, 'a second send reuses the client');
    const made = clients.at(-1);
    assert.equal(made.region, 'us-east-1');
    assert.deepEqual(made.credentials, { accessKeyId: 'fixture-access-key-id', secretAccessKey: 'fixture-secret-access-key' });
    config = { ...MAIL_FIXTURE_CONFIG, AWS_SES_REGION: 'eu-west-1' };
    await email.sendEmail('to@fixture.invalid', 'C', 'b');
    assert.equal(clients.at(-1).region, 'eu-west-1', 'a changed region builds a new client');
    const afterRegion = clients.length;
    config = { ...MAIL_FIXTURE_CONFIG, AWS_SES_REGION: 'eu-west-1', AWS_SES_ACCESS_KEY_ID: 'rotated-access-key-id' };
    await email.sendEmail('to@fixture.invalid', 'D', 'b');
    assert.equal(clients.length, afterRegion + 1, 'a changed access key id builds a new client');
    assert.equal(clients.at(-1).credentials.accessKeyId, 'rotated-access-key-id');
    config = { ...config, AWS_SES_SECRET_ACCESS_KEY: 'rotated-secret' };
    await email.sendEmail('to@fixture.invalid', 'E', 'b');
    assert.equal(clients.at(-1).credentials.secretAccessKey, 'rotated-secret', 'a changed secret builds a new client');
});

test('a provider answer without MessageId is thrown EMAIL_PROVIDER_NO_MESSAGE_ID', async () => {
    for (const bad of [undefined, {}, { MessageId: '' }, { MessageId: 3 }]) {
        ses.setAnswer(() => bad);
        await assert.rejects(email.sendEmail('to@fixture.invalid', 'S', 'b'), (e) => e.code === 'EMAIL_PROVIDER_NO_MESSAGE_ID');
    }
});

test('an SES error propagates unchanged', async () => {
    const boom = Object.assign(new Error('Email address is not verified'), { name: 'MessageRejected' });
    ses.setAnswer(() => { throw boom; });
    await assert.rejects(email.sendEmail('to@fixture.invalid', 'S', 'b'), (e) => e === boom);
});

test('sendRawViaSes takes an injected client and returns its MessageId', async () => {
    const calls = [];
    const fake = { send: async (command) => { calls.push(command.input); return { MessageId: 'injected-1' }; } };
    const mail = (await import('../src/email/config.js')).normalizeMailConfig(MAIL_FIXTURE_CONFIG);
    const id = await transport.sendRawViaSes(mail, { to: 'a@fixture.invalid', mime: 'Subject: x\n\nb' }, { client: fake });
    assert.equal(id, 'injected-1');
    assert.equal(Buffer.from(calls[0].Content.Raw.Data).toString(), 'Subject: x\r\n\r\nb');
    assert.equal(sent.length, 0, 'the module-level SES client was not used');
});

test('htmlToPlainText: tags removed, block ends become line breaks, entities decoded, style dropped', () => {
    const text = email.htmlToPlainText('<style>p{color:red}</style><h2>Hi &amp; welcome</h2><p>Line<br>two</p><ul><li>a</li><li>b &lt;3</li></ul>');
    assert.equal(text, 'Hi & welcome\nLine\ntwo\na\nb <3');
});

test('htmlToPlainText: head, comments, and unclosed script/style or comment run to the end', () => {
    assert.equal(email.htmlToPlainText('<html><head><title>T</title><style>x{}</style></head><body>Body<!-- hidden --> text</body></html>'), 'Body text');
    assert.equal(email.htmlToPlainText('before<script>var a = 1;'), 'before');
    assert.equal(email.htmlToPlainText('before<style>p{}'), 'before');
    assert.equal(email.htmlToPlainText('before<!-- never closed'), 'before');
});

test('htmlToPlainText: numeric entities decode; an invalid code point stays as written', () => {
    assert.equal(email.htmlToPlainText('&#8212; &#x2550; &#38; &#x1F680; &#0; &#xD800; &#1114112;'), '\u2014 \u2550 & \u{1F680} &#0; &#xD800; &#1114112;');
});

test('htmlToPlainText: entities decode in ONE pass: &#38;lt; is &lt;, &amp;lt; is &lt;, &amp;#38; is &#38;', () => {
    assert.equal(email.htmlToPlainText('&#38;lt; &amp;lt; &amp;#38; &#x26;amp; &LT;'), '&lt; &lt; &#38; &amp; <');
});

test('htmlToPlainText: table cells are separated by a tab, rows by a line break', () => {
    assert.equal(email.htmlToPlainText('<table><tr><td>a</td><td>b</td></tr><tr><th>c</th><td>d</td></tr></table>'), 'a\tb\nc\td');
});
