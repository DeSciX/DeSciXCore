/**
 * Every text part sendEmail writes is base64 with a declared charset, so SES Raw (which sends the bytes as-is)
 * never carries an 8-bit body declared 7bit or a line over the RFC 5322 limit of 998 characters.
 *
 * WHAT IT CATCHES: a 2,000-character single-line HTML body written as one wire line; a non-ASCII body (═ —)
 * without Content-Transfer-Encoding; a part whose decoded text differs from the input; a single-part message
 * without MIME-Version; base64 lines longer than 76.
 *
 * Run (from descix-platform-api/): node --test --experimental-test-module-mocks tests/send-email-transfer-encoding.test.js
 */
import { test, mock, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { MAIL_FIXTURE_CONFIG, sesNamedExports } from './helpers/ses-fake.js';

const sent = [];
const commands = [];
mock.module('@aws-sdk/client-sesv2', { namedExports: sesNamedExports(sent, { commands }) });
mock.module('@descix/cloud-core', { namedExports: { getCloudConfig: () => ({ ...MAIL_FIXTURE_CONFIG }) } });

let email;
before(async () => { email = await import('../src/email/index.js'); });
beforeEach(() => { sent.length = 0; commands.length = 0; });

const wire = () => Buffer.from(commands.at(-1).Content.Raw.Data).toString('utf8');
const LONG_HTML = `<html><body>${'<p>x</p>'.repeat(300)}</body></html>`; // one line, 2,000+ characters
const NON_ASCII = 'Tokens ═══ queued — 100 DIP ✓ 学院';

/** The parts of a message as { headers, text }: the single part, or each part of the multipart. */
function parts(message) {
    const [head, ...rest] = message.split('\r\n\r\n');
    const body = rest.join('\r\n\r\n');
    const boundary = head.match(/boundary="([^"]+)"/)?.[1];
    const chunks = boundary
        ? body.split(`--${boundary}`).filter((c) => c.trim() !== '' && c.trim() !== '--').map((c) => c.replace(/^\r\n/, ''))
        : [`\r\n${body}`];
    return { head, parts: chunks.map((c) => {
        const [h, ...b] = (boundary ? c : `x\r\n\r\n${body}`).split('\r\n\r\n');
        const headers = boundary ? h : '';
        const encoded = (boundary ? b.join('\r\n\r\n') : body).replace(/\r\n--?$/, '').replace(/\r\n$/, '');
        return { headers, encoded };
    }) };
}
const crlf = (text) => text.replace(/\r\n|\r|\n/g, '\r\n');
const decode = (encoded) => Buffer.from(encoded.replace(/\r\n/g, ''), 'base64').toString('utf8');

function assertWire(message, expectedTexts) {
    for (const line of message.split('\r\n')) assert.ok(line.length <= 998, `a wire line of ${line.length} characters`);
    assert.match(message, /^MIME-Version: 1\.0$/m);
    const { head, parts: ps } = parts(message);
    assert.ok(!/(?<!\r)\n/.test(message));
    assert.equal(ps.length, expectedTexts.length);
    const singlePart = ps.length === 1 && !/multipart/.test(head);
    ps.forEach((p, i) => {
        const section = singlePart ? head : p.headers;
        assert.match(section, /Content-Type: text\/(plain|html); charset="?UTF-8"?/i);
        assert.match(section, /^Content-Transfer-Encoding: base64$/m);
        for (const line of p.encoded.split('\r\n')) assert.ok(line.length <= 76, `base64 line of ${line.length}`);
        assert.equal(decode(p.encoded), crlf(expectedTexts[i]));
    });
}

test('single-part: a non-ASCII body is base64, declared UTF-8, decodes exactly', async () => {
    await email.sendEmail('to@fixture.invalid', 'S', NON_ASCII);
    assertWire(wire(), [NON_ASCII]);
});

test('single-part: a 2,000+ character one-line body never makes a wire line over 998', async () => {
    const body = 'y'.repeat(2500);
    await email.sendEmail('to@fixture.invalid', 'S', body);
    assertWire(wire(), [body]);
});

test('multipart: a 2,000+ character one-line HTML part and a non-ASCII text part both survive exactly', async () => {
    assert.ok(LONG_HTML.length > 2000);
    await email.sendEmail('to@fixture.invalid', 'S', NON_ASCII, null, { html: LONG_HTML });
    assertWire(wire(), [NON_ASCII, LONG_HTML]);
    assert.match(wire(), /multipart\/alternative/);
});

test('multipart: non-ASCII HTML decodes exactly', async () => {
    const html = `<p>${NON_ASCII}</p>`;
    await email.sendEmail('to@fixture.invalid', 'S', 'plain', null, { html });
    assertWire(wire(), ['plain', html]);
});

test('an empty body is a valid, empty base64 part', async () => {
    await email.sendEmail('to@fixture.invalid', 'S', '');
    const { parts: [p] } = parts(wire());
    assert.equal(decode(p.encoded), '');
});

test('line breaks in text/plain and text/html bodies are canonical CRLF before base64 (LF, CR and CRLF all)', async () => {
    await email.sendEmail('to@fixture.invalid', 'S', 'a\nb\rc\r\nd', null, { html: '<p>x</p>\n<p>y</p>' });
    const { parts: ps } = parts(wire());
    assert.equal(decode(ps[0].encoded), 'a\r\nb\r\nc\r\nd');
    assert.equal(decode(ps[1].encoded), '<p>x</p>\r\n<p>y</p>');
});

test('a non-string body or html is refused EMAIL_BODY_INVALID before anything is built', async () => {
    for (const [body, html] of [[undefined, null], [null, null], [7, null], [{}, null], ['ok', 7], ['ok', {}]]) {
        await assert.rejects(email.sendEmail('to@fixture.invalid', 'S', body, null, { html }), (e) => e.code === 'EMAIL_BODY_INVALID' && /Nothing was sent/.test(e.message));
    }
    assert.equal(commands.length, 0);
});
