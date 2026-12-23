/**
 * sendEmail refuses header injection: no header value it writes (From, To, Reply-To, Subject, the allow-listed
 * extra headers) may carry a control character, CR and LF included; To, From and Reply-To are each exactly one
 * plain address; a non-ASCII subject is RFC 2047-encoded. A refusal is thrown with a code BEFORE anything is
 * sent.
 *
 * WHAT IT CATCHES: `Subject: ${subject}` written raw, so "X\r\nBcc: a@evil.invalid\r\n\r\nInjected body" adds a
 * Bcc recipient and replaces the body; a To of "a@x.invalid, b@evil.invalid" or "Ann <a@x.invalid>" adding a
 * recipient; a refusal that still reached SES; a non-ASCII subject written as raw UTF-8.
 * The SES transport and the config are mocked; nothing is sent.
 *
 * Run (from descix-platform-api/): node --test --experimental-test-module-mocks tests/send-email-header-injection.test.js
 */
import { test, mock, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { MAIL_FIXTURE_CONFIG, sesNamedExports } from './helpers/ses-fake.js';

const sent = [];
const config = {
    ...MAIL_FIXTURE_CONFIG,
};

mock.module('@aws-sdk/client-sesv2', { namedExports: sesNamedExports(sent) });
mock.module('@descix/cloud-core', { namedExports: { getCloudConfig: () => config } });

let email;
before(async () => { email = await import('../src/email/index.js'); });
beforeEach(() => { sent.length = 0; });

const INJECTION = 'X\r\nBcc: a@evil.invalid\r\n\r\nInjected body';
const headerBlock = (msg) => msg.split('\n\n')[0];

async function refused(promise, code) {
    await assert.rejects(promise, (e) => {
        assert.equal(e.code, code, e.message);
        assert.match(e.message, /Nothing was sent\./);
        return true;
    });
    assert.equal(sent.length, 0, 'a refused message never reaches SES');
}

// --- the injection payload, in every header the function writes ---

test('the Bcc-injection payload in the subject is refused, nothing sent', async () => {
    await refused(email.sendEmail('to@fixture.invalid', INJECTION, 'body'), 'EMAIL_HEADER_VALUE_INVALID');
});

test('negative control: a plain subject IS sent, with exactly one recipient header and no Bcc', async () => {
    await email.sendEmail('to@fixture.invalid', 'X', 'body');
    assert.equal(sent.length, 1);
    const head = headerBlock(sent[0]);
    assert.match(head, /^Subject: X$/m);
    assert.doesNotMatch(head, /^Bcc:/mi);
    assert.equal(head.match(/^To:/gm).length, 1);
});

test('the payload as To or Reply-To (config) is refused, and any fromEmail is refused, nothing sent', async () => {
    await refused(email.sendEmail(INJECTION, 'S', 'b'), 'EMAIL_ADDRESS_INVALID');
    await refused(email.sendEmail('to@fixture.invalid', 'S', 'b', `from@fixture.invalid${INJECTION}`), 'EMAIL_SENDER_NOT_SELECTABLE');
    const reply = config.MAIL_REPLY_TO;
    config.MAIL_REPLY_TO = `reply@fixture.invalid${INJECTION}`;
    try {
        await assert.rejects(email.sendEmail('to@fixture.invalid', 'S', 'b'), (e) => e.code === 'MAIL_CONFIG_INVALID');
        assert.equal(sent.length, 0);
    } finally { config.MAIL_REPLY_TO = reply; }
});

test('the payload in an allow-listed extra header is refused, nothing sent', async () => {
    await refused(email.sendEmail('to@fixture.invalid', 'S', 'b', null, { headers: { 'List-Unsubscribe': `<https://x.invalid/u>${INJECTION}` } }),
        'EMAIL_HEADER_VALUE_INVALID');
});

test('every control character is refused in the subject, not only CR and LF', async () => {
    for (const c of ['\r', '\n', '\t', '\u0000', '\u0008', '\u001b', '\u007f']) {
        await refused(email.sendEmail('to@fixture.invalid', `a${c}b`, 'b'), 'EMAIL_HEADER_VALUE_INVALID');
    }
});

test('an empty or non-string subject is refused', async () => {
    for (const bad of ['', '   ', null, undefined, 7]) {
        await refused(email.sendEmail('to@fixture.invalid', bad, 'b'), 'EMAIL_HEADER_VALUE_INVALID');
    }
});

// --- recipients: one address per To, by the one address rule ---

test('To must be exactly one address: anything carrying a smuggling character, or a second @, is refused', async () => {
    for (const bad of [
        'a@x.invalid, b@evil.invalid',
        'a@x.invalid;b@evil.invalid',
        'Ann <a@x.invalid>',
        '<a@x.invalid>',
        'a@x.invalid>, <b@evil.invalid',
        '"a"@x.invalid',
        'a@x.invalid (comment)',
        'a:b@x.invalid',
        'a[b]@x.invalid',
        'a\\b@x.invalid',
        'a b@x.invalid',
        'a\u0085b@x.invalid',
        'a@x',
        'a@@x.invalid',
        '@x.invalid',
        'a@',
        'x'.repeat(250) + '@x.invalid',
        ['a@x.invalid'],
        null,
    ]) {
        await refused(email.sendEmail(bad, 'S', 'b'), 'EMAIL_ADDRESS_INVALID');
    }
});

test('negative control: real-world addresses main accepted are still sent (trimmed, as isValidEmail trims)', async () => {
    const good = ['a@x.invalid', 'first.last+tag@sub.example.com', "o'brien@example.co.uk", 'a.@x.jp', '.a@x.jp', 'a..b@x.jp',
        'a_b%c@x.jp', 'ä@x.jp', '用户@例子.广告', 'A@X.JP'];
    for (const to of good) await email.sendEmail(to, 'S', 'b');
    await email.sendEmail('  padded@x.jp\n', 'S', 'b');
    assert.equal(sent.length, good.length + 1);
    good.forEach((to, i) => assert.ok(headerBlock(sent[i]).split('\n').includes(`To: ${to}`), sent[i]));
    assert.ok(headerBlock(sent[good.length]).split('\n').includes('To: padded@x.jp'), 'the trimmed address is written');
});

test('isValidEmail and sendEmail apply the same rule (mailboxAddress)', async () => {
    const samples = ['a@x.jp', ' a@x.jp ', 'a.@x.jp', 'Ann <a@x.jp>', 'a,b@x.jp', 'a@x', '用户@例子.广告', 'a\r\n@x.jp'];
    for (const v of samples) {
        sent.length = 0;
        let ok = true;
        try { await email.sendEmail(v, 'S', 'b'); } catch (e) { assert.equal(e.code, 'EMAIL_ADDRESS_INVALID'); ok = false; }
        assert.equal(ok, email.isValidEmail(v), JSON.stringify(v));
        assert.equal(email.mailboxAddress(v) !== null, email.isValidEmail(v));
    }
    assert.equal(email.maskEmail('Ann <a@x.invalid>'), null);
    assert.equal(email.maskEmail('bob@example.com'), 'b***@example.com');
});

// --- configured senders ---

async function withConfig(patch, fn) {
    const saved = { ...config };
    Object.assign(config, patch);
    try { return await fn(); } finally { for (const k of Object.keys(config)) delete config[k]; Object.assign(config, saved); }
}

test('a configured sender ending in a newline is trimmed', async () => {
    await withConfig({ MAIL_FROM_ADDRESS: 'router@fixture.invalid\n', MAIL_REPLY_TO: 'reply@fixture.invalid\r\n' }, async () => {
        await email.sendEmail('to@fixture.invalid', 'S', 'b');
    });
    const head = headerBlock(sent[0]).split('\n');
    assert.ok(head.includes('From: DeSciX <router@fixture.invalid>'), head.join('\n'));
    assert.ok(head.includes('Reply-To: reply@fixture.invalid'), head.join('\n'));
});

test('a malformed configured sender fails loud naming the KEY, never the value, and sends nothing', async () => {
    for (const [key, value] of [
        ['MAIL_REPLY_TO', 'reply@fixture.invalid\r\nBcc: a@evil.invalid'],
        ['MAIL_REPLY_TO', 'not-an-address'],
        ['MAIL_FROM_ADDRESS', 'A <b <c@x.invalid>>'],
        ['MAIL_FROM_ADDRESS', 'a@x.invalid, b@evil.invalid'],
    ]) {
        await withConfig({ [key]: value }, async () => {
            await assert.rejects(email.sendEmail('to@fixture.invalid', 'S', 'b'), (e) => {
                assert.equal(e.code, 'MAIL_CONFIG_INVALID');
                assert.ok(e.message.includes(key), e.message);
                assert.ok(!e.message.includes(value.trim().slice(0, 8)), `the value must not appear: ${e.message}`);
                return true;
            });
        });
        assert.equal(sent.length, 0);
    }
});

// --- RFC 2047 subject ---

const decodeWords = (value) => value.split(' ').map((w) => {
    const m = w.match(/^=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=$/);
    assert.ok(m, `not a UTF-8 B encoded-word: ${w}`);
    assert.ok(w.length <= 75, `encoded-word longer than 75: ${w.length}`);
    return Buffer.from(m[1], 'base64');
});

test('a non-ASCII subject is RFC 2047-encoded and decodes back exactly', async () => {
    const subject = 'You are invited to Électron Ünïversité 学院 on DeSciX 🚀';
    await email.sendEmail('to@fixture.invalid', subject, 'b');
    const value = email.encodeSubject(subject);
    assert.ok(headerBlock(sent[0]).includes(`Subject: ${value}`));
    assert.match(value, /^[\x20-\x7e\n]+$/, 'the header is ASCII');
    const flat = value.split('\n ').join(' ');
    // Each word decodes to whole characters (no split inside a UTF-8 sequence) and they concatenate back.
    const parts = decodeWords(flat).map((b) => { const s = b.toString('utf8'); assert.ok(!s.includes('�')); return s; });
    assert.equal(parts.join(''), subject);
});

/** Decode a whole message's Subject with Python's standard library (email, policy.default: unfolds and decodes RFC 2047), the reference reader. */
function stdlibSubject(message) {
    const r = spawnSync('python3', ['-I', '-c',
        'import sys,email\nfrom email import policy\n'
        + 'm=email.message_from_bytes(sys.stdin.buffer.read(), policy=policy.default)\n'
        + 'sys.stdout.buffer.write(str(m["Subject"]).encode("utf-8"))'],
    { input: Buffer.from(message, 'utf8') });
    assert.equal(r.status, 0, `python3 (the reference RFC 2047 decoder) is required for this gate: ${r.error || r.stderr}`);
    return r.stdout.toString('utf8');
}

test('a 300-character CJK subject round-trips through the standard decoder, and no header line exceeds 76', async () => {
    const subject = Array.from({ length: 300 }, (_, i) => '学院知识社区数据科学开放研究'[i % 14]).join('');
    await email.sendEmail('to@fixture.invalid', subject, 'b');
    const head = headerBlock(sent[0]);
    for (const line of head.split('\n')) assert.ok(line.length <= 76, `${line.length}: ${line}`);
    const subjectLines = head.split('\n').filter((l, i, all) => l.startsWith('Subject: ') || (l.startsWith(' ') && all.slice(0, i).some((x) => x.startsWith('Subject: '))));
    assert.ok(subjectLines.length > 1, 'the subject is folded');
    assert.equal(stdlibSubject(sent[0]), subject);
});

test('negative controls: unfolded, the same words exceed 76; reordered, the reference decoder reads a different subject', () => {
    const subject = Array.from({ length: 300 }, (_, i) => '学院知识社区数据科学开放研究'[i % 14]).join('');
    const value = email.encodeSubject(subject);
    assert.ok(`Subject: ${value.replace(/\n /g, ' ')}`.length > 76, 'without folding the line would exceed the limit');
    const words = value.split('\n ');
    const swapped = [words[words.length - 1], ...words.slice(1, -1), words[0]].join('\n ');
    assert.notEqual(stdlibSubject(`Subject: ${swapped}\nTo: a@x.jp\n\nb`), subject, 'the decoder comparison can fail');
    assert.equal(stdlibSubject(`Subject: ${value}\nTo: a@x.jp\n\nb`), subject);
});

test('a long non-ASCII subject is split into several encoded-words, each line within 76', () => {
    const subject = 'é'.repeat(200);
    const value = email.encodeSubject(subject);
    const lines = `Subject: ${value}`.split('\n');
    assert.ok(lines.length > 1);
    for (const l of lines) assert.ok(l.length <= 76, `${l.length}: ${l}`);
    assert.equal(decodeWords(value.split('\n ').join(' ')).map((b) => b.toString('utf8')).join(''), subject);
});

test('negative control: an ASCII subject is written unchanged (no encoding)', () => {
    assert.equal(email.encodeSubject('Your DeSciX verification code'), 'Your DeSciX verification code');
});

test('a non-ASCII subject carrying the payload is refused, never encoded', async () => {
    await refused(email.sendEmail('to@fixture.invalid', `Ünï${INJECTION}`, 'b'), 'EMAIL_HEADER_VALUE_INVALID');
});


// --- review round 3: format characters, ASCII folding, encoded-word lookalikes, C1 in headers, logs ---

const subjectLines = (msg) => {
    const head = headerBlock(msg).split('\n');
    const i = head.findIndex((l) => l.startsWith('Subject: '));
    const out = [head[i]];
    for (let j = i + 1; j < head.length && head[j].startsWith(' '); j++) out.push(head[j]);
    return out;
};

test('an address carrying a Unicode format character (\\p{Cf}) is refused; without it, the same address is accepted', async () => {
    for (const c of ['​', '‍', '‮', '⁦', '﻿', '­']) {
        for (const addr of [`a${c}b@x.jp`, `ab@x${c}y.jp`]) {
            assert.equal(email.isValidEmail(addr), false, JSON.stringify(addr));
            await refused(email.sendEmail(addr, 'S', 'b'), 'EMAIL_ADDRESS_INVALID');
        }
    }
    assert.equal(email.isValidEmail('ab@xy.jp'), true, 'reversal control');
});

test('a long ASCII subject is folded before spaces: every line within 76, and it unfolds to the exact text', async () => {
    const subject = Array.from({ length: 40 }, (_, i) => `word${i}`).join(' ') + '  two  spaces kept';
    await email.sendEmail('to@fixture.invalid', subject, 'b');
    const lines = subjectLines(sent[0]);
    assert.ok(lines.length > 1, 'folded');
    for (const l of lines) assert.ok(l.length <= 76, `${l.length}: ${l}`);
    assert.doesNotMatch(lines.join('\n'), /=\?UTF-8\?/, 'plain ASCII is folded, not encoded');
    assert.equal(stdlibSubject(sent[0]), subject);
});

test('reversal control: a short ASCII subject is one unchanged line', async () => {
    await email.sendEmail('to@fixture.invalid', 'Your DeSciX verification code', 'b');
    assert.deepEqual(subjectLines(sent[0]), ['Subject: Your DeSciX verification code']);
});

test('an ASCII subject with a run too long to fold is B-encoded instead: within 76, never 998, decodes exactly', async () => {
    const subject = `Token ${'x'.repeat(1200)} end`;
    await email.sendEmail('to@fixture.invalid', subject, 'b');
    for (const l of subjectLines(sent[0])) assert.ok(l.length <= 76, `${l.length}`);
    assert.equal(stdlibSubject(sent[0]), subject);
});

test('caller text that looks like an encoded-word is itself B-encoded, so a client shows it literally', async () => {
    const subject = 'Hello =?UTF-8?B?SGk=?= world';
    await email.sendEmail('to@fixture.invalid', subject, 'b');
    assert.ok(!subjectLines(sent[0]).join('').includes('=?UTF-8?B?SGk=?='), 'the lookalike is not written raw');
    assert.equal(stdlibSubject(sent[0]), subject);
    // Reversal control: written raw, the reference reader decodes the caller's text ("Hi"), which is the hazard.
    assert.equal(stdlibSubject(`Subject: ${subject}\nTo: a@x.jp\n\nb`), 'Hello Hi world');
    // and text with '=?' that is not an encoded-word stays plain
    assert.equal(email.encodeSubject('Is 2+2=4? Yes'), 'Is 2+2=4? Yes');
});

test('an extra header refuses C1 controls, NEL, U+2028 and U+2029 as well as C0/DEL; a plain value is accepted', async () => {
    for (const c of ['\u0085', '\u0090', '\u009f', ' ', ' ', '\u0000', '\u007f']) {
        await refused(email.sendEmail('to@fixture.invalid', 'S', 'b', null, { headers: { 'List-Unsubscribe': `<https://x.invalid/u${c}>` } }),
            'EMAIL_HEADER_VALUE_INVALID');
    }
    await email.sendEmail('to@fixture.invalid', 'S', 'b', null, { headers: { 'List-Unsubscribe': '<https://x.invalid/u>' } });
    assert.ok(headerBlock(sent[0]).includes('List-Unsubscribe: <https://x.invalid/u>'), 'reversal control');
});

function capturingConsole() {
    const lines = [];
    const [log, err] = [console.log, console.error];
    console.log = (...a) => lines.push(a.join(' '));
    console.error = (...a) => lines.push(a.join(' '));
    return { lines, restore: () => { console.log = log; console.error = err; } };
}

test('logs name the trimmed, validated address only', async () => {
    const c = capturingConsole();
    try { await email.sendEmail('  padded@x.jp\n', 'S', 'b'); } finally { c.restore(); }
    const line = c.lines.find((l) => l.startsWith('Email sent successfully'));
    assert.ok(line && line.includes('to padded@x.jp from'), line);
    assert.ok(!line.includes('  padded'), 'reversal control: the raw padded value is not logged');
});

test('a refused value never appears in the error: its length and the code do', async () => {
    const raw = 'victim@x.jp\r\nBcc: spy@evil.invalid';
    const c = capturingConsole();
    try {
        await assert.rejects(email.sendEmail(raw, 'S', 'b'), (e) => {
            assert.equal(e.code, 'EMAIL_ADDRESS_INVALID');
            assert.ok(e.message.startsWith("EMAIL_ADDRESS_INVALID: ") && e.message.includes(`a string of length ${raw.length}`), e.message);
            assert.ok(!e.message.includes('spy@evil') && !e.message.includes('victim@'), e.message);
            return true;
        });
        await assert.rejects(email.sendEmail('to@fixture.invalid', 'secret\nsubject', 'b'), (e) => {
            assert.ok(!e.message.includes('secret'), e.message);
            assert.match(e.message, /a string of length 14/);
            return true;
        });
    } finally { c.restore(); }
    assert.ok(c.lines.every((l) => !l.includes('spy@evil') && !l.includes('secret')), c.lines.join('\n'));
});

test('a List-Unsubscribe value that makes a line over 998 characters is refused, coded; one at the limit passes', async () => {
    const room = 998 - 'List-Unsubscribe: '.length;
    await email.sendEmail('to@fixture.invalid', 'S', 'b', null, { headers: { 'List-Unsubscribe': 'x'.repeat(room) } });
    assert.equal(sent.length, 1);
    sent.length = 0;
    await assert.rejects(email.sendEmail('to@fixture.invalid', 'S', 'b', null, { headers: { 'List-Unsubscribe': 'x'.repeat(room + 1) } }),
        (e) => { assert.equal(e.code, 'EMAIL_HEADER_TOO_LONG'); assert.match(e.message, /Nothing was sent/); return true; });
    assert.equal(sent.length, 0);
});
