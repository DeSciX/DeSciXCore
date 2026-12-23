/**
 * @descix/platform-api/challenge — THE wallet challenge text: the one builder, parser and signature check
 * shared by every purpose a wallet proves itself for (sign-in, wallet registration, holdings, write window).
 *
 * The text is EIP-4361 (SIWE) shaped. Powch's sign screen matches only the domain line against the
 * requesting site (it does not read the URI line); the full origin is checked by assertChallengeAcceptable,
 * which is the check that counts. One fixed layout, twelve lines:
 *
 *   <domain> wants you to sign in with your Ethereum account:
 *   <EIP-55 address>
 *
 *   DeSciX <purpose>: <statement>
 *
 *   URI: <origin>
 *   Version: 1
 *   Chain ID: 137
 *   Nonce: <128-bit hex>
 *   Issued At: <iso>
 *   Expiration Time: <iso>
 *   Request ID: <challenge id>
 *
 * Contract: buildChallengeText is the only producer; parseChallengeText accepts exactly what it produces
 * (it parses, rebuilds from what it parsed, and demands the identical text), so a hand-edited text, an
 * edited statement or a stretched expiry is MALFORMED, never "close enough". The lifetimes and the
 * purpose-specific fields live in the two exported tables below; nothing else enumerates them.
 *
 * Not here: the nonce store, single-use consumption, the session. Those are the platform's
 * walletChallenges owner (Cloud). This module is pure: no store, no network, no clock of its own
 * (callers pass `now`).
 */
import { randomBytes } from 'node:crypto';
import { getAddress, verifyMessage } from 'ethers';
import { isWriteWindowScope } from '@descix/cloud-core/naming';
import { HIDDEN_TEXT_CHARS, hasHiddenText, isIllFormedText } from './hidden-text.js';

export { HIDDEN_TEXT_CHARS, hasHiddenText, isIllFormedText };

/** EIP-4361 Chain ID: every environment resolves to Polygon mainnet. */
export const CHALLENGE_CHAIN_ID = 137;

/** assertChallengeAcceptable refuses a challenge whose Issued At is more than this far ahead of `now`. */
export const CHALLENGE_CLOCK_SKEW_SECONDS = 60;

/** A write window is open for at most this long, counted from the challenge's Issued At. */
export const WRITE_WINDOW_MAX_SECONDS = 600;

/** Why a challenge was refused. */
export const CHALLENGE_REFUSAL = Object.freeze({
    /** Text the builder did not produce (any deviation, however small). */
    MALFORMED: 'CHALLENGE_MALFORMED',
    /** The purpose is not in CHALLENGE_PURPOSES. */
    UNKNOWN_PURPOSE: 'CHALLENGE_UNKNOWN_PURPOSE',
    /** A builder or verifier input is missing or invalid. */
    INVALID_FIELD: 'CHALLENGE_INVALID_FIELD',
    /** The challenge was made for another purpose than the one being consumed. */
    WRONG_PURPOSE: 'CHALLENGE_WRONG_PURPOSE',
    /** The challenge names another origin than this environment's. */
    WRONG_ORIGIN: 'CHALLENGE_WRONG_ORIGIN',
    /** Issued At is more than CHALLENGE_CLOCK_SKEW_SECONDS in the future. */
    NOT_YET_VALID: 'CHALLENGE_NOT_YET_VALID',
    /** At or past the Expiration Time (for a write window, also its windowExpiresAt). */
    EXPIRED: 'CHALLENGE_EXPIRED',
    /** The signature is not a well-formed EIP-191 signature. */
    BAD_SIGNATURE: 'CHALLENGE_BAD_SIGNATURE',
    /** The signature recovers to a wallet other than the one the challenge names or the caller expects. */
    SIGNER_MISMATCH: 'CHALLENGE_SIGNER_MISMATCH',
});

export class ChallengeError extends Error {
    constructor(code, message) {
        if (!Object.values(CHALLENGE_REFUSAL).includes(code)) throw new Error(`ChallengeError: unknown code ${code}`);
        super(message);
        this.name = 'ChallengeError';
        this.code = code;
    }
}

const refuse = (code, message) => { throw new ChallengeError(code, message); };

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const isCanonicalIso = (s) => typeof s === 'string' && ISO_RE.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString() === s;
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const SUMMARY_MAX = 200;

/**
 * The purpose-specific statement fields. `valid(value, issuedAt)` is strict (a string of exactly the allowed
 * shape); `example(issuedAt)` is a valid value, so a conformance test can build every purpose from this table.
 */
export const CHALLENGE_FIELDS = Object.freeze({
    /** The account the proof is about (a Cloud user id). An id outside this shape (a legacy email-keyed account) cannot be carried: the platform refuses it before it asks for a text. */
    userId: Object.freeze({ valid: (v) => typeof v === 'string' && ID_RE.test(v), example: () => 'user_1' }),
    /** The connector grant chain a write window belongs to. */
    connectorId: Object.freeze({ valid: (v) => typeof v === 'string' && ID_RE.test(v), example: () => 'chain-1' }),
    /** What a write window may touch: the platform, or one app. The rule is cloud-core naming's (the registry app-id rule), not a second one here. */
    scope: Object.freeze({ valid: (v) => isWriteWindowScope(v), example: () => 'platform' }),
    /** When the window ends: after Issued At, at most WRITE_WINDOW_MAX_SECONDS later. */
    windowExpiresAt: Object.freeze({
        valid: (v, issuedAt) => {
            if (!isCanonicalIso(v)) return false;
            const ms = Date.parse(v) - issuedAt.getTime();
            return ms > 0 && ms <= WRITE_WINDOW_MAX_SECONDS * 1000;
        },
        example: (issuedAt) => new Date(issuedAt.getTime() + WRITE_WINDOW_MAX_SECONDS * 1000).toISOString(),
    }),
    /** One line a person reads on the sign screen: what the window is for. Plain text, no control or bidi characters. */
    summary: Object.freeze({
        valid: (v) => typeof v === 'string' && v.length >= 1 && v.length <= SUMMARY_MAX && v === v.trim() && !hasHiddenText(v) && !/[\n\t\p{Z}]/u.test(v.replaceAll(' ', '')),
        example: () => 'Switch the public model',
    }),
});

/**
 * The purpose table: the one owner of lifetimes, fields and the statement line of each purpose.
 * `statement(fields)` builds the sentence after `DeSciX <purpose>: `; `statementPattern` matches it back, with a
 * named group per field. A purpose is consumed only as itself (WRONG_PURPOSE).
 */
/** The purpose names, so a consumer imports the name it consumes instead of retyping it. Each is a key of CHALLENGE_PURPOSES. */
export const CHALLENGE_PURPOSE = Object.freeze({
    SIGN_IN: 'sign-in',
    REGISTER_WALLET: 'register-wallet',
    HOLDINGS: 'holdings',
    WRITE_WINDOW: 'write-window',
});

export const CHALLENGE_PURPOSES = Object.freeze({
    [CHALLENGE_PURPOSE.SIGN_IN]: Object.freeze({
        ttlSeconds: 120,
        fields: Object.freeze([]),
        statement: () => 'sign in to DeSciX',
        statementPattern: /^sign in to DeSciX$/,
    }),
    [CHALLENGE_PURPOSE.REGISTER_WALLET]: Object.freeze({
        ttlSeconds: 600,
        fields: Object.freeze(['userId']),
        statement: (f) => `bind this wallet to account ${f.userId}`,
        statementPattern: /^bind this wallet to account (?<userId>\S+)$/,
    }),
    [CHALLENGE_PURPOSE.HOLDINGS]: Object.freeze({
        ttlSeconds: 600,
        fields: Object.freeze([]),
        statement: () => 'prove you control this wallet to read its holdings',
        statementPattern: /^prove you control this wallet to read its holdings$/,
    }),
    [CHALLENGE_PURPOSE.WRITE_WINDOW]: Object.freeze({
        ttlSeconds: 600,
        fields: Object.freeze(['userId', 'connectorId', 'scope', 'windowExpiresAt', 'summary']),
        statement: (f) => `allow connector ${f.connectorId} to write in scope ${f.scope} for user ${f.userId} until ${f.windowExpiresAt}: ${f.summary}`,
        statementPattern: /^allow connector (?<connectorId>\S+) to write in scope (?<scope>\S+) for user (?<userId>\S+) until (?<windowExpiresAt>\S+): (?<summary>.+)$/,
    }),
});

/** A fresh 128-bit nonce, lower-case hex (32 characters). The store that remembers it is not this module's. */
export function newChallengeNonce() {
    return randomBytes(16).toString('hex');
}

/** `https://host[:port]` and nothing else: the origin both the domain line and the URI line derive from. */
function originParts(origin) {
    if (typeof origin !== 'string' || origin === '') refuse(CHALLENGE_REFUSAL.INVALID_FIELD, 'origin is required');
    let url;
    try { url = new URL(origin); } catch { refuse(CHALLENGE_REFUSAL.INVALID_FIELD, `origin is not a URL: ${origin}`); }
    if (!['https:', 'http:'].includes(url.protocol) || url.origin !== origin) {
        refuse(CHALLENGE_REFUSAL.INVALID_FIELD, `origin must be a bare http(s) origin (scheme, host, optional port): ${origin}`);
    }
    return { domain: url.host, uri: url.origin };
}

function toIssuedAt(issuedAt) {
    const d = issuedAt instanceof Date ? issuedAt : (isCanonicalIso(issuedAt) ? new Date(issuedAt) : null);
    // the canonical form is what the parser reads back: a year past 9999 prints as +YYYYYY and would not
    if (!d || Number.isNaN(d.getTime()) || !isCanonicalIso(d.toISOString())) refuse(CHALLENGE_REFUSAL.INVALID_FIELD, 'issuedAt must be a Date or a canonical ISO string, years 0000-9999');
    return d;
}

function purposeOf(purpose) {
    const def = Object.hasOwn(CHALLENGE_PURPOSES, purpose) ? CHALLENGE_PURPOSES[purpose] : null;
    if (!def) refuse(CHALLENGE_REFUSAL.UNKNOWN_PURPOSE, `unknown challenge purpose: ${String(purpose)}`);
    return def;
}

/**
 * Build the challenge text. The expiry is issuedAt plus the purpose's lifetime from the table; a caller never
 * names one.
 *
 * @param {{ purpose: string, origin: string, address: string, nonce: string, challengeId: string,
 *           issuedAt: Date|string, fields?: object }} input
 * @returns {string}
 */
export function buildChallengeText(input) {
    if (!input || typeof input !== 'object') refuse(CHALLENGE_REFUSAL.INVALID_FIELD, 'input is required');
    const def = purposeOf(input.purpose);
    const { domain, uri } = originParts(input.origin);
    if (typeof input.address !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(input.address)) refuse(CHALLENGE_REFUSAL.INVALID_FIELD, 'address must be a 0x wallet address');
    let address;
    try { address = getAddress(input.address); } catch { refuse(CHALLENGE_REFUSAL.INVALID_FIELD, 'address has a bad checksum'); }
    if (typeof input.nonce !== 'string' || !/^[0-9a-f]{32}$/.test(input.nonce)) refuse(CHALLENGE_REFUSAL.INVALID_FIELD, 'nonce must be 32 lower-case hex characters (128 bits)');
    if (typeof input.challengeId !== 'string' || !ID_RE.test(input.challengeId)) refuse(CHALLENGE_REFUSAL.INVALID_FIELD, 'challengeId must be 1-128 of A-Z a-z 0-9 _ -');
    const issuedAt = toIssuedAt(input.issuedAt);
    const expiresAt = new Date(issuedAt.getTime() + def.ttlSeconds * 1000);
    if (!isCanonicalIso(expiresAt.toISOString())) refuse(CHALLENGE_REFUSAL.INVALID_FIELD, 'issuedAt is too late: the expiration would leave years 0000-9999');

    const fields = input.fields ?? {};
    if (typeof fields !== 'object' || Array.isArray(fields)) refuse(CHALLENGE_REFUSAL.INVALID_FIELD, 'fields must be an object');
    const given = Object.keys(fields).sort();
    const wanted = [...def.fields].sort();
    if (given.join() !== wanted.join()) refuse(CHALLENGE_REFUSAL.INVALID_FIELD, `${input.purpose} takes exactly the fields [${wanted.join(', ')}], got [${given.join(', ')}]`);
    for (const key of def.fields) {
        if (!CHALLENGE_FIELDS[key].valid(fields[key], issuedAt)) refuse(CHALLENGE_REFUSAL.INVALID_FIELD, `field ${key} is invalid`);
    }

    return [
        `${domain} wants you to sign in with your Ethereum account:`,
        address,
        '',
        `DeSciX ${input.purpose}: ${def.statement(fields)}`,
        '',
        `URI: ${uri}`,
        'Version: 1',
        `Chain ID: ${CHALLENGE_CHAIN_ID}`,
        `Nonce: ${input.nonce}`,
        `Issued At: ${issuedAt.toISOString()}`,
        `Expiration Time: ${expiresAt.toISOString()}`,
        `Request ID: ${input.challengeId}`,
    ].join('\n');
}

const LINE = {
    header: /^(.+) wants you to sign in with your Ethereum account:$/,
    statement: /^DeSciX (\S+): (.+)$/,
    uri: /^URI: (.+)$/,
    nonce: /^Nonce: (.+)$/,
    issuedAt: /^Issued At: (.+)$/,
    expiresAt: /^Expiration Time: (.+)$/,
    requestId: /^Request ID: (.+)$/,
};

/**
 * Parse a challenge text. Refuses (MALFORMED / UNKNOWN_PURPOSE) any text buildChallengeText did not produce.
 *
 * @param {string} text
 * @returns {{ purpose: string, origin: string, address: string, nonce: string, challengeId: string,
 *             issuedAt: string, expiresAt: string, chainId: number, fields: object }}
 */
export function parseChallengeText(text) {
    const malformed = (why) => refuse(CHALLENGE_REFUSAL.MALFORMED, `not a DeSciX challenge text: ${why}`);
    if (typeof text !== 'string') malformed('not a string');
    const lines = text.split('\n');
    if (lines.length !== 12) malformed(`expected 12 lines, got ${lines.length}`);
    const at = (i, re, what) => { const m = re.exec(lines[i]); if (!m) malformed(`line ${i + 1} is not ${what}`); return m; };
    at(0, LINE.header, 'the domain line');
    const statement = at(3, LINE.statement, 'the statement');
    const purpose = statement[1];
    const def = purposeOf(purpose);
    const body = def.statementPattern.exec(statement[2]);
    if (!body) malformed('the statement does not match its purpose');
    const parsed = {
        purpose,
        origin: at(5, LINE.uri, 'the URI line')[1],
        address: lines[1],
        nonce: at(8, LINE.nonce, 'the nonce line')[1],
        challengeId: at(11, LINE.requestId, 'the request id line')[1],
        issuedAt: at(9, LINE.issuedAt, 'the issued-at line')[1],
        expiresAt: at(10, LINE.expiresAt, 'the expiration line')[1],
        chainId: CHALLENGE_CHAIN_ID,
        fields: Object.fromEntries(def.fields.map((key) => [key, body.groups[key]])),
    };
    let rebuilt;
    try { rebuilt = buildChallengeText(parsed); } catch (e) {
        if (e instanceof ChallengeError) malformed(`its parts do not rebuild (${e.message})`);
        throw e;
    }
    if (rebuilt !== text) malformed('it differs from the text the builder produces for its own parts');
    return parsed;
}

const asMs = (now) => (now instanceof Date ? now.getTime() : (Number.isFinite(now) ? now : NaN));

/**
 * Refuse a parsed challenge made for another origin or purpose, issued more than CHALLENGE_CLOCK_SKEW_SECONDS
 * in the future, or at or past its Expiration Time (a write window also at or past its windowExpiresAt).
 * origin, purpose and now are all required: there is no default for any of them.
 *
 * `parsed` must come from the text the platform STORED when it issued the challenge, never from text the
 * client submitted: the store compares the submitted text to its own, then parses its own. Issued At, expiry
 * and every field here are only as trustworthy as that text.
 */
export function assertChallengeAcceptable(parsed, { origin, purpose, now } = {}) {
    if (typeof origin !== 'string' || origin === '') refuse(CHALLENGE_REFUSAL.INVALID_FIELD, 'origin is required');
    if (typeof purpose !== 'string' || !Object.hasOwn(CHALLENGE_PURPOSES, purpose)) refuse(CHALLENGE_REFUSAL.INVALID_FIELD, 'a known purpose is required');
    const nowMs = asMs(now);
    if (Number.isNaN(nowMs)) refuse(CHALLENGE_REFUSAL.INVALID_FIELD, 'now is required');
    if (parsed.purpose !== purpose) refuse(CHALLENGE_REFUSAL.WRONG_PURPOSE, `challenge is for ${parsed.purpose}, not ${purpose}`);
    if (parsed.origin !== origin) refuse(CHALLENGE_REFUSAL.WRONG_ORIGIN, `challenge is for ${parsed.origin}, not ${origin}`);
    if (nowMs < Date.parse(parsed.issuedAt) - CHALLENGE_CLOCK_SKEW_SECONDS * 1000) refuse(CHALLENGE_REFUSAL.NOT_YET_VALID, `challenge is issued at ${parsed.issuedAt}, too far ahead of now`);
    if (nowMs >= Date.parse(parsed.expiresAt)) refuse(CHALLENGE_REFUSAL.EXPIRED, `challenge expired at ${parsed.expiresAt}`);
    if (parsed.purpose === 'write-window' && nowMs >= Date.parse(parsed.fields.windowExpiresAt)) {
        refuse(CHALLENGE_REFUSAL.EXPIRED, `the write window ended at ${parsed.fields.windowExpiresAt}`);
    }
}

/** EIP-191 (`personal_sign`) recovery: the checksummed address that signed `text`. */
export function recoverChallengeSigner(text, signature) {
    if (typeof text !== 'string' || typeof signature !== 'string' || signature === '') refuse(CHALLENGE_REFUSAL.BAD_SIGNATURE, 'signature is required');
    try { return verifyMessage(text, signature); } catch { return refuse(CHALLENGE_REFUSAL.BAD_SIGNATURE, 'signature is not a valid EIP-191 signature'); }
}

/**
 * The whole check, in one order: the text is the builder's, it is for this origin and purpose and still live,
 * and the EIP-191 signer is both the wallet the text names and the wallet the caller expects. Returns the parsed
 * challenge. Single use is the store's job, not this function's.
 */
export function verifyChallengeSignature({ text, signature, expectedAddress, origin, purpose, now } = {}) {
    const parsed = parseChallengeText(text);
    assertChallengeAcceptable(parsed, { origin, purpose, now });
    if (typeof expectedAddress !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(expectedAddress)) refuse(CHALLENGE_REFUSAL.INVALID_FIELD, 'expectedAddress must be a 0x wallet address');
    try { getAddress(expectedAddress); } catch { refuse(CHALLENGE_REFUSAL.INVALID_FIELD, 'expectedAddress has a bad checksum'); }
    const signer = recoverChallengeSigner(text, signature);
    if (signer.toLowerCase() !== parsed.address.toLowerCase()) refuse(CHALLENGE_REFUSAL.SIGNER_MISMATCH, 'the signer is not the wallet the challenge names');
    if (signer.toLowerCase() !== expectedAddress.toLowerCase()) refuse(CHALLENGE_REFUSAL.SIGNER_MISMATCH, 'the signer is not the expected wallet');
    return parsed;
}
