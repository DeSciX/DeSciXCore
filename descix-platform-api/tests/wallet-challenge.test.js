/**
 * THE wallet challenge text (src/challenge): the one builder and parser the sign-in, wallet-binding, holdings and
 * write-window purposes share. Pure: no store, no network. A conformance block drives off the exported tables, so a
 * purpose or field added without its table entry fails here.
 *
 * Run (from descix-platform-api/): npm run test:wallet-challenge
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import * as hidden from '../src/challenge/hidden-text.js';
import * as challengeEntry from '../src/challenge/index.js';
import { Wallet } from 'ethers';
import { APP_ID_MAX, isWriteWindowScope } from '@descix/cloud-core/naming';
import {
    CHALLENGE_PURPOSE,
    CHALLENGE_PURPOSES,
    CHALLENGE_FIELDS,
    CHALLENGE_REFUSAL,
    CHALLENGE_CHAIN_ID,
    WRITE_WINDOW_MAX_SECONDS,
    ChallengeError,
    newChallengeNonce,
    buildChallengeText,
    parseChallengeText,
    assertChallengeAcceptable,
    CHALLENGE_CLOCK_SKEW_SECONDS,
    HIDDEN_TEXT_CHARS,
    hasHiddenText,
    isIllFormedText,
    recoverChallengeSigner,
    verifyChallengeSignature,
} from '../src/challenge/index.js';

const ORIGIN = 'https://descix.net';
const T0 = new Date('2026-12-08T10:00:00.000Z');
const wallet = Wallet.createRandom();
const other = Wallet.createRandom();
const refusedWith = (code) => (e) => e instanceof ChallengeError && e.code === code;

/** A valid input for a purpose, from the exported field table's own examples (no hand copy per purpose). */
function inputFor(purpose, over = {}) {
    const fields = {};
    for (const key of CHALLENGE_PURPOSES[purpose].fields) fields[key] = CHALLENGE_FIELDS[key].example(T0);
    return {
        purpose, origin: ORIGIN, address: wallet.address, nonce: newChallengeNonce(),
        challengeId: 'chal_0123456789abcdef', issuedAt: T0, fields, ...over,
    };
}
const PURPOSES = Object.keys(CHALLENGE_PURPOSES);

test('conformance: the purpose table names the four purposes, each with a lifetime, fields and a statement', () => {
    assert.deepEqual(PURPOSES.sort(), ['holdings', 'register-wallet', 'sign-in', 'write-window']);
    assert.equal(CHALLENGE_PURPOSES['sign-in'].ttlSeconds, 120);
    for (const p of ['register-wallet', 'holdings', 'write-window']) assert.equal(CHALLENGE_PURPOSES[p].ttlSeconds, 600);
    for (const [name, def] of Object.entries(CHALLENGE_PURPOSES)) {
        assert.ok(Number.isInteger(def.ttlSeconds) && def.ttlSeconds > 0, name);
        assert.ok(Array.isArray(def.fields), name);
        for (const key of def.fields) assert.ok(CHALLENGE_FIELDS[key], `${name} names unknown field ${key}`);
        assert.equal(typeof def.statement, 'function', name);
        assert.ok(def.statementPattern instanceof RegExp, name);
    }
    for (const [key, f] of Object.entries(CHALLENGE_FIELDS)) {
        assert.equal(typeof f.example, 'function', key);
        assert.equal(typeof f.valid, 'function', key);
        assert.ok(f.valid(f.example(T0), T0), `${key} example must be valid`);
    }
    assert.ok(Object.isFrozen(CHALLENGE_PURPOSES) && Object.isFrozen(CHALLENGE_FIELDS) && Object.isFrozen(CHALLENGE_REFUSAL));
});

for (const purpose of PURPOSES) {
    test(`round trip (${purpose}): parse(build(x)) returns x and rebuilds the identical text`, () => {
        const input = inputFor(purpose);
        const text = buildChallengeText(input);
        const parsed = parseChallengeText(text);
        assert.equal(parsed.purpose, purpose);
        assert.equal(parsed.origin, ORIGIN);
        assert.equal(parsed.address, input.address);
        assert.equal(parsed.nonce, input.nonce);
        assert.equal(parsed.challengeId, input.challengeId);
        assert.equal(parsed.issuedAt, T0.toISOString());
        assert.equal(parsed.expiresAt, new Date(T0.getTime() + CHALLENGE_PURPOSES[purpose].ttlSeconds * 1000).toISOString());
        assert.deepEqual(parsed.fields, input.fields);
        assert.equal(parsed.chainId, CHALLENGE_CHAIN_ID);
        assert.equal(buildChallengeText({ ...input, issuedAt: parsed.issuedAt, address: parsed.address, ...{ origin: parsed.origin } }), text);
    });

    test(`builder (${purpose}): refuses a missing, extra or malformed field`, () => {
        const input = inputFor(purpose);
        for (const key of CHALLENGE_PURPOSES[purpose].fields) {
            const missing = { ...input.fields }; delete missing[key];
            assert.throws(() => buildChallengeText({ ...input, fields: missing }), refusedWith(CHALLENGE_REFUSAL.INVALID_FIELD), `${key} missing`);
            assert.throws(() => buildChallengeText({ ...input, fields: { ...input.fields, [key]: 'bad value\nURI: https://evil.example' } }), refusedWith(CHALLENGE_REFUSAL.INVALID_FIELD), `${key} newline`);
        }
        assert.throws(() => buildChallengeText({ ...input, fields: { ...input.fields, extra: 'x' } }), refusedWith(CHALLENGE_REFUSAL.INVALID_FIELD));
    });
}

test('builder: text carries domain, address, URI, chain, nonce, issued, expiration, request id, in SIWE shape', () => {
    const input = inputFor('sign-in');
    assert.equal(buildChallengeText(input), [
        'descix.net wants you to sign in with your Ethereum account:',
        wallet.address,
        '',
        'DeSciX sign-in: sign in to DeSciX',
        '',
        'URI: https://descix.net',
        'Version: 1',
        'Chain ID: 137',
        `Nonce: ${input.nonce}`,
        'Issued At: 2026-12-08T10:00:00.000Z',
        'Expiration Time: 2026-12-08T10:02:00.000Z',
        'Request ID: chal_0123456789abcdef',
    ].join('\n'));
});

test('builder: a local origin keeps its port in the domain line, and nothing but a bare origin is accepted', () => {
    const text = buildChallengeText(inputFor('sign-in', { origin: 'https://localhost:5599' }));
    assert.ok(text.startsWith('localhost:5599 wants you to sign in'));
    assert.equal(parseChallengeText(text).origin, 'https://localhost:5599');
    for (const bad of ['descix.net', 'https://descix.net/', 'https://descix.net/x', 'https://u:p@descix.net', 'ftp://descix.net', 'https://descix.net?a=1', '', undefined]) {
        assert.throws(() => buildChallengeText(inputFor('sign-in', { origin: bad })), refusedWith(CHALLENGE_REFUSAL.INVALID_FIELD), String(bad));
    }
});

test('builder: nonce, address, challenge id and time are validated', () => {
    for (const nonce of ['', 'short', 'G'.repeat(32), 'A'.repeat(32), newChallengeNonce() + '0', undefined]) {
        assert.throws(() => buildChallengeText(inputFor('sign-in', { nonce })), refusedWith(CHALLENGE_REFUSAL.INVALID_FIELD), String(nonce));
    }
    assert.match(newChallengeNonce(), /^[0-9a-f]{32}$/);
    assert.notEqual(newChallengeNonce(), newChallengeNonce());
    assert.throws(() => buildChallengeText(inputFor('sign-in', { address: '0x1234' })), refusedWith(CHALLENGE_REFUSAL.INVALID_FIELD));
    assert.throws(() => buildChallengeText(inputFor('sign-in', { challengeId: 'has space' })), refusedWith(CHALLENGE_REFUSAL.INVALID_FIELD));
    assert.throws(() => buildChallengeText(inputFor('sign-in', { issuedAt: 'yesterday' })), refusedWith(CHALLENGE_REFUSAL.INVALID_FIELD));
    assert.throws(() => buildChallengeText({ ...inputFor('sign-in'), purpose: 'nope' }), refusedWith(CHALLENGE_REFUSAL.UNKNOWN_PURPOSE));
    assert.throws(() => buildChallengeText({ ...inputFor('sign-in'), purpose: '__proto__' }), refusedWith(CHALLENGE_REFUSAL.UNKNOWN_PURPOSE));
    // a lower-case address is normalized to the checksummed form EIP-4361 requires
    assert.ok(buildChallengeText(inputFor('sign-in', { address: wallet.address.toLowerCase() })).includes(`\n${wallet.address}\n`));
});

test('write-window: names scope, connector, user, summary and the window expiry; the window is capped', () => {
    const input = inputFor('write-window', { fields: {
        userId: 'user_1', connectorId: 'chain-9', scope: 'app:fatswarm', summary: 'Switch the public model, wake and sleep',
        windowExpiresAt: new Date(T0.getTime() + WRITE_WINDOW_MAX_SECONDS * 1000).toISOString(),
    } });
    const text = buildChallengeText(input);
    assert.ok(text.includes('scope app:fatswarm'));
    assert.ok(text.includes('connector chain-9'));
    assert.ok(text.includes('Switch the public model, wake and sleep'));
    assert.deepEqual(parseChallengeText(text).fields, input.fields);
    assert.equal(WRITE_WINDOW_MAX_SECONDS, 600);
    const at = (s) => new Date(T0.getTime() + s * 1000).toISOString();
    for (const windowExpiresAt of [at(601), at(0), at(-5), 'soon']) {
        assert.throws(() => buildChallengeText({ ...input, fields: { ...input.fields, windowExpiresAt } }), refusedWith(CHALLENGE_REFUSAL.INVALID_FIELD), windowExpiresAt);
    }
    for (const scope of ['app:', 'apps:x', 'Platform', 'platform ', 'app:a b', '', 'app:-x', 'app:a/b', 'app:a.b', 'app:x@y']) {
        assert.throws(() => buildChallengeText({ ...input, fields: { ...input.fields, scope } }), refusedWith(CHALLENGE_REFUSAL.INVALID_FIELD), scope);
    }
    assert.equal(parseChallengeText(buildChallengeText({ ...input, fields: { ...input.fields, scope: 'platform' } })).fields.scope, 'platform');
    for (const summary of ['', ' lead', 'trail ', 'two\nlines', 'bidi ‮ flip', 'x'.repeat(201)]) {
        assert.throws(() => buildChallengeText({ ...input, fields: { ...input.fields, summary } }), refusedWith(CHALLENGE_REFUSAL.INVALID_FIELD), JSON.stringify(summary));
    }
});

test('parse: refuses any text the builder did not produce', () => {
    const good = buildChallengeText(inputFor('sign-in'));
    const lines = good.split('\n');
    const mutants = {
        empty: '',
        trailingNewline: good + '\n',
        crlf: good.replaceAll('\n', '\r\n'),
        extraLine: good + '\nResources:',
        droppedLine: lines.filter((_, i) => i !== 6).join('\n'),
        reordered: [...lines.slice(0, 8), lines[9], lines[8], ...lines.slice(10)].join('\n'),
        spacesInHeader: good.replace('wants you', 'wants  you'),
        lowerCaseAddress: good.replace(wallet.address, wallet.address.toLowerCase()),
        wrongVersion: good.replace('Version: 1', 'Version: 2'),
        wrongChain: good.replace('Chain ID: 137', 'Chain ID: 1'),
        domainUriMismatch: good.replace('URI: https://descix.net', 'URI: https://evil.example'),
        expiryStretched: good.replace('10:02:00.000Z', '12:02:00.000Z'),
        nonCanonicalTime: good.replace('2026-12-08T10:00:00.000Z', '2026-12-08T10:00:00Z'),
        statementEdited: good.replace('sign in to DeSciX', 'send all funds'),
        unknownPurpose: good.replace('DeSciX sign-in:', 'DeSciX transfer:'),
        notAString: undefined,
    };
    for (const [name, text] of Object.entries(mutants)) {
        assert.throws(() => parseChallengeText(text), (e) => e instanceof ChallengeError && [CHALLENGE_REFUSAL.MALFORMED, CHALLENGE_REFUSAL.UNKNOWN_PURPOSE].includes(e.code), name);
    }
    // the same for a write window, where the statement carries free text
    const wGood = buildChallengeText(inputFor('write-window'));
    const windowEnd = CHALLENGE_FIELDS.windowExpiresAt.example(T0);
    assert.throws(() => parseChallengeText(wGood.replace(windowEnd, new Date(Date.parse(windowEnd) + 60e3).toISOString())), refusedWith(CHALLENGE_REFUSAL.MALFORMED), 'window stretched past the cap');
    assert.throws(() => parseChallengeText(wGood.replace('scope platform', 'scope Platform')), refusedWith(CHALLENGE_REFUSAL.MALFORMED), 'scope off the table');
    assert.throws(() => parseChallengeText(wGood.replace(': ' + CHALLENGE_FIELDS.summary.example(T0), ':  ' + CHALLENGE_FIELDS.summary.example(T0))), refusedWith(CHALLENGE_REFUSAL.MALFORMED));
});

test('acceptable: wrong purpose, wrong origin and expiry are refused; the boundary instant is expired', () => {
    const input = inputFor('holdings');
    const parsed = parseChallengeText(buildChallengeText(input));
    const ok = { origin: ORIGIN, purpose: 'holdings', now: new Date(T0.getTime() + 1000) };
    assert.doesNotThrow(() => assertChallengeAcceptable(parsed, ok));
    assert.throws(() => assertChallengeAcceptable(parsed, { ...ok, purpose: 'sign-in' }), refusedWith(CHALLENGE_REFUSAL.WRONG_PURPOSE));
    assert.throws(() => assertChallengeAcceptable(parsed, { ...ok, purpose: 'write-window' }), refusedWith(CHALLENGE_REFUSAL.WRONG_PURPOSE));
    assert.throws(() => assertChallengeAcceptable(parsed, { ...ok, origin: 'https://dev.descix.net' }), refusedWith(CHALLENGE_REFUSAL.WRONG_ORIGIN));
    assert.throws(() => assertChallengeAcceptable(parsed, { ...ok, origin: 'https://evil.example' }), refusedWith(CHALLENGE_REFUSAL.WRONG_ORIGIN));
    const expiry = new Date(parsed.expiresAt).getTime();
    assert.doesNotThrow(() => assertChallengeAcceptable(parsed, { ...ok, now: new Date(expiry - 1) }));
    assert.throws(() => assertChallengeAcceptable(parsed, { ...ok, now: new Date(expiry) }), refusedWith(CHALLENGE_REFUSAL.EXPIRED));
    assert.throws(() => assertChallengeAcceptable(parsed, { ...ok, now: new Date(expiry + 3600e3) }), refusedWith(CHALLENGE_REFUSAL.EXPIRED));
    for (const missing of ['origin', 'purpose', 'now']) {
        assert.throws(() => assertChallengeAcceptable(parsed, { ...ok, [missing]: undefined }), refusedWith(CHALLENGE_REFUSAL.INVALID_FIELD), missing);
    }
});

test('signature: EIP-191 recovery gives the signer; verification binds text, signer and expected address', async () => {
    const input = inputFor('sign-in');
    const text = buildChallengeText(input);
    const signature = await wallet.signMessage(text);
    assert.equal(recoverChallengeSigner(text, signature), wallet.address);
    const ctx = { text, signature, expectedAddress: wallet.address, origin: ORIGIN, purpose: 'sign-in', now: new Date(T0.getTime() + 1000) };
    const verified = verifyChallengeSignature(ctx);
    assert.equal(verified.purpose, 'sign-in');
    assert.equal(verified.address, wallet.address);
    // the expected address compares case-insensitively, as a stored lower-case wallet would
    assert.doesNotThrow(() => verifyChallengeSignature({ ...ctx, expectedAddress: wallet.address.toLowerCase() }));
});

test('signature: another wallet fails, whether it signs the text or the text names it', async () => {
    const text = buildChallengeText(inputFor('sign-in'));
    const ctx = { text, expectedAddress: wallet.address, origin: ORIGIN, purpose: 'sign-in', now: new Date(T0.getTime() + 1000) };
    const byOther = await other.signMessage(text);
    const byWallet = await wallet.signMessage(text);
    const otherText = buildChallengeText(inputFor('sign-in', { address: other.address }));
    const byWalletOnOtherText = await wallet.signMessage(otherText);
    // another wallet signs this wallet's challenge
    assert.throws(() => verifyChallengeSignature({ ...ctx, signature: byOther }), refusedWith(CHALLENGE_REFUSAL.SIGNER_MISMATCH));
    // the right wallet signs, but the caller expected another account
    assert.throws(() => verifyChallengeSignature({ ...ctx, signature: byWallet, expectedAddress: other.address }), refusedWith(CHALLENGE_REFUSAL.SIGNER_MISMATCH));
    // another wallet's challenge text, signed by this wallet: the text names the other wallet
    assert.throws(() => verifyChallengeSignature({ ...ctx, text: otherText, signature: byWalletOnOtherText }), refusedWith(CHALLENGE_REFUSAL.SIGNER_MISMATCH));
});

test('signature: a tampered text, garbage, a wrong purpose, a wrong domain and an expired challenge are refused', async () => {
    const text = buildChallengeText(inputFor('sign-in'));
    const signature = await wallet.signMessage(text);
    const ctx = { text, signature, expectedAddress: wallet.address, origin: ORIGIN, purpose: 'sign-in', now: new Date(T0.getTime() + 1000) };
    assert.doesNotThrow(() => verifyChallengeSignature(ctx));
    // tampered text: no longer builder text
    assert.throws(() => verifyChallengeSignature({ ...ctx, text: text.replace('sign in to DeSciX', 'send all funds') }), refusedWith(CHALLENGE_REFUSAL.MALFORMED));
    // a tampered but still well-formed text (another nonce): the signature recovers a different signer
    const reNonced = buildChallengeText(inputFor('sign-in'));
    assert.throws(() => verifyChallengeSignature({ ...ctx, text: reNonced }), refusedWith(CHALLENGE_REFUSAL.SIGNER_MISMATCH));
    for (const bad of ['', '0x', 'not a signature', undefined]) {
        assert.throws(() => verifyChallengeSignature({ ...ctx, signature: bad }), refusedWith(CHALLENGE_REFUSAL.BAD_SIGNATURE), String(bad));
    }
    assert.throws(() => verifyChallengeSignature({ ...ctx, purpose: 'holdings' }), refusedWith(CHALLENGE_REFUSAL.WRONG_PURPOSE));
    assert.throws(() => verifyChallengeSignature({ ...ctx, origin: 'https://dev.descix.net' }), refusedWith(CHALLENGE_REFUSAL.WRONG_ORIGIN));
    assert.throws(() => verifyChallengeSignature({ ...ctx, now: new Date(T0.getTime() + 121e3) }), refusedWith(CHALLENGE_REFUSAL.EXPIRED));
});

test('error: carries a code from the table; an unknown code is a programming error', () => {
    assert.throws(() => new ChallengeError('NOPE', 'x'), /unknown code/);
    for (const code of Object.values(CHALLENGE_REFUSAL)) assert.equal(new ChallengeError(code, 'm').code, code);
});

test('window end: a write window that has ended is refused while its challenge is still live', async () => {
    const ms = (sec) => new Date(T0.getTime() + sec * 1000);
    const input = inputFor('write-window');
    input.fields.windowExpiresAt = ms(60).toISOString();
    const text = buildChallengeText(input);
    const parsed = parseChallengeText(text);
    const ok = { origin: ORIGIN, purpose: 'write-window' };
    assert.doesNotThrow(() => assertChallengeAcceptable(parsed, { ...ok, now: ms(59) }));
    assert.throws(() => assertChallengeAcceptable(parsed, { ...ok, now: ms(60) }), refusedWith(CHALLENGE_REFUSAL.EXPIRED));
    assert.throws(() => assertChallengeAcceptable(parsed, { ...ok, now: ms(90) }), refusedWith(CHALLENGE_REFUSAL.EXPIRED), 'challenge itself lives to 600s');
    const signature = await wallet.signMessage(text);
    assert.throws(() => verifyChallengeSignature({ text, signature, expectedAddress: wallet.address, ...ok, now: ms(90) }), refusedWith(CHALLENGE_REFUSAL.EXPIRED));
});

test('not before: a challenge issued more than the skew ahead of now is refused', () => {
    assert.equal(CHALLENGE_CLOCK_SKEW_SECONDS, 60);
    const parsed = parseChallengeText(buildChallengeText(inputFor('sign-in')));
    const ok = { origin: ORIGIN, purpose: 'sign-in' };
    const ms = (sec) => new Date(T0.getTime() + sec * 1000);
    assert.doesNotThrow(() => assertChallengeAcceptable(parsed, { ...ok, now: ms(-60) }));
    assert.throws(() => assertChallengeAcceptable(parsed, { ...ok, now: ms(-61) }), refusedWith(CHALLENGE_REFUSAL.NOT_YET_VALID));
    assert.throws(() => assertChallengeAcceptable(parsed, { ...ok, now: ms(-3600) }), refusedWith(CHALLENGE_REFUSAL.NOT_YET_VALID));
});

test('hidden characters: each class is refused in a summary, one code point at a time', () => {
    const classes = {
        'lone high surrogate': '\uD800', 'lone low surrogate': '\uDC00', 'private use': '\uE000', 'supplementary private use': '\u{F0000}',
        unassigned: '\u0378', 'hangul filler U+3164': '\u3164', 'combining grapheme joiner U+034F': '\u034F', 'variation selector': '\uFE0F',
        'variation selector supplement': '\u{E0100}', 'blank braille U+2800': '\u2800', 'zero width space': '\u200B', 'bidi override': '\u202E',
        'bidi isolate': '\u2066', 'BOM': '\uFEFF', 'tag character': '\u{E0041}', 'line separator': '\u2028', 'paragraph separator': '\u2029',
        'no-break space': '\u00A0', 'ideographic space': '\u3000', NUL: '\u0000', 'escape': '\u001B', newline: '\n', tab: '\t', 'carriage return': '\r', DEL: '\u007F',
    };
    const input = inputFor('write-window');
    for (const [name, ch] of Object.entries(classes)) {
        assert.throws(() => buildChallengeText({ ...input, fields: { ...input.fields, summary: `a${ch}b` } }), refusedWith(CHALLENGE_REFUSAL.INVALID_FIELD), name);
        assert.ok(hasHiddenText(`a${ch}b`) || /[\n\t\p{Z}]/u.test(ch), name);
    }
    // the predicate itself: well-formed and visible text passes; an ordinary space and non-Latin text are fine
    assert.equal(hasHiddenText('Switch the public model, wake and sleep'), false);
    assert.equal(hasHiddenText('Wechsle das Modell \u00E9 \u65E5\u672C\u8A9E \u{1F600}'), false);
    assert.equal(HIDDEN_TEXT_CHARS.test('\u200B'), true);
    assert.equal(HIDDEN_TEXT_CHARS.test('\n'), false, 'newline and tab are the sign screen\'s own line breaks, not hidden');
    assert.equal(isIllFormedText('a\uD800'), true);
    assert.equal(isIllFormedText('a\u{1F600}'), false);
    assert.equal(isIllFormedText(undefined), true);
    // a visible summary with an emoji and CJK still builds and round-trips
    const summary = 'Wechsle \u65E5\u672C\u8A9E \u{1F600}';
    assert.equal(parseChallengeText(buildChallengeText({ ...input, fields: { ...input.fields, summary } })).fields.summary, summary);
});

test('builder: refuses an issuedAt its own parser would refuse (years past 9999), and a bad-checksum expected address', async () => {
    for (const issuedAt of [new Date('+010000-01-01T00:00:00.000Z'), new Date('9999-12-31T23:59:00.000Z'), new Date(NaN)]) {
        assert.throws(() => buildChallengeText(inputFor('sign-in', { issuedAt })), refusedWith(CHALLENGE_REFUSAL.INVALID_FIELD), String(issuedAt));
    }
    const text = buildChallengeText(inputFor('sign-in'));
    const signature = await wallet.signMessage(text);
    const ctx = { text, signature, origin: ORIGIN, purpose: 'sign-in', now: new Date(T0.getTime() + 1000) };
    const flipped = wallet.address.replace(/[a-f]/i, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));
    assert.notEqual(flipped, wallet.address);
    assert.throws(() => verifyChallengeSignature({ ...ctx, expectedAddress: flipped }), refusedWith(CHALLENGE_REFUSAL.INVALID_FIELD));
    assert.doesNotThrow(() => verifyChallengeSignature({ ...ctx, expectedAddress: wallet.address.toLowerCase() }));
});

test('challenge-text: the hidden-character file has no imports and runs with no Node built-ins; the challenge entry re-exports it', () => {
    const src = readFileSync(new URL('../src/challenge/hidden-text.js', import.meta.url), 'utf8');
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    assert.doesNotMatch(code, /\bimport\b|\brequire\b|\bprocess\b|\bBuffer\b|from\s+['"]/, 'no import, require or Node global');
    // evaluated in a fresh context: only the language's own globals exist there
    const ctx = vm.createContext({});
    const out = vm.runInContext(`(() => { ${code.replaceAll('export const', 'const')}; return { HIDDEN_TEXT_CHARS, hasHiddenText, isIllFormedText }; })()`, ctx);
    assert.deepEqual(Object.keys(out).sort(), Object.keys(hidden).sort());
    assert.equal(out.hasHiddenText('a\u200Bb'), true);
    assert.equal(out.isIllFormedText('a\uD800'), true);
    assert.equal(out.hasHiddenText('plain text'), false);
    for (const name of Object.keys(hidden)) assert.equal(challengeEntry[name], hidden[name], `${name} is the same export`);
});

test('scope: the challenge field and the registry write-window scope rule are ONE rule (cloud-core naming)', () => {
    const field = CHALLENGE_FIELDS.scope;
    const input = inputFor('write-window');
    const cases = [
        'platform', 'app:fatswarm', 'app:descix_ssgpod', 'app:daita-AbC_9', 'app:A', 'app:x'.padEnd(4 + APP_ID_MAX, 'x'),
        `app:${'a'.repeat(APP_ID_MAX)}`, `app:${'a'.repeat(APP_ID_MAX + 1)}`, 'app:', 'app:_x', 'app:-x', 'app:a b', 'app:a/b', 'app:a.b',
        'app:daita-alex@example.org', 'Platform', 'platform ', '', 'apps:x', null, undefined, 5,
    ];
    for (const scope of cases) {
        assert.equal(field.valid(scope), isWriteWindowScope(scope), `field and rule disagree on ${JSON.stringify(scope)}`);
        if (isWriteWindowScope(scope)) {
            const text = buildChallengeText({ ...input, fields: { ...input.fields, scope } });
            assert.equal(parseChallengeText(text).fields.scope, scope, `a scope the rule accepts must round-trip: ${scope}`);
        } else {
            assert.throws(() => buildChallengeText({ ...input, fields: { ...input.fields, scope } }), refusedWith(CHALLENGE_REFUSAL.INVALID_FIELD));
        }
    }
    assert.ok(isWriteWindowScope('app:descix_ssgpod'), 'a hosted service id with an underscore is a scope');
});

test('purpose names: CHALLENGE_PURPOSE names exactly the keys of CHALLENGE_PURPOSES', () => {
    assert.deepEqual(Object.values(CHALLENGE_PURPOSE).sort(), Object.keys(CHALLENGE_PURPOSES).sort());
    assert.ok(Object.isFrozen(CHALLENGE_PURPOSE));
});
