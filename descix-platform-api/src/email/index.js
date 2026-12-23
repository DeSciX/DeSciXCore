/**
 * @descix/platform-api - Email Infrastructure
 *
 * THE one platform mail sender: sendEmail builds the message and sends it through Amazon SES (ses.js),
 * configured by the keys of config.js (MAIL_CONFIG_KEYS). Used by both Cloud and Powch microservices.
 *
 * Config values are loaded at call time via getCloudConfig() from @descix/cloud-core.
 * All config must be bootstrapped before calling any function here.
 */

import { getCloudConfig } from '@descix/cloud-core';
import {
    MAILBOX_ADDRESS_MAX_LENGTH, mailboxAddress, emailError, describeRefused,
} from './address.js';
import { MAIL_CONFIG_KEYS, normalizeMailConfig } from './config.js';
import { sendRawViaSes } from './ses.js';

export { MAILBOX_ADDRESS_MAX_LENGTH, mailboxAddress, MAIL_CONFIG_KEYS, normalizeMailConfig };

/**
 * Normalize email address (trim and lowercase)
 * @param {string} email - Email address to normalize
 * @returns {string|null} Normalized email or null if invalid
 */
export function normalizeEmail(email) {
    return email ? email.trim().toLowerCase() : null;
}

/**
 * An address masked for display to someone who is not its owner: the first character of the
 * local part, then '***', then the domain ('b***@example.com'). Null for a non-address.
 * @param {*} email
 * @returns {string|null}
 */
export function maskEmail(email) {
    if (!isValidEmail(email)) return null;
    const [local, domain] = normalizeEmail(email).split('@');
    return `${local[0]}***@${domain}`;
}


/**
 * Whether a value is a mailable address (mailboxAddress). The ONE email-shape check; consumers call it
 * rather than re-deriving `includes('@')`. Shape only: deliverability is proven by a verification code.
 *
 * @param {*} email - candidate address (any type; non-strings are not addresses)
 * @returns {boolean}
 */
export function isValidEmail(email) {
    return mailboxAddress(email) !== null;
}

/**
 * The extra headers sendEmail accepts, by exact name (RFC 2369 / RFC 8058 one-click unsubscribe).
 * The ONE allow-list; a caller passing any other header name is refused by name.
 */
export const EMAIL_EXTRA_HEADERS = Object.freeze(['List-Unsubscribe', 'List-Unsubscribe-Post']);


/** The line terminator of every message sendEmail builds, and of a folded header. */
const EOL = '\n';

/** Any C0 or C1 control character (CR, LF, tab and NEL included), DEL, or the Unicode line and paragraph separators. */
const HEADER_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;


/**
 * A header value as it may be written: a non-empty string with no control character (CR/LF would end the
 * header and start another, or the body). Refused with EMAIL_HEADER_VALUE_INVALID, naming the header.
 */
function headerValue(name, value) {
    if (typeof value !== 'string' || value.trim() === '' || HEADER_CONTROL_RE.test(value)) {
        throw emailError('EMAIL_HEADER_VALUE_INVALID',
            `header '${name}' must be a non-empty single-line string with no control characters; got ${describeRefused(value)}. Nothing was sent.`);
    }
    return value;
}

/**
 * A caller-supplied address header value (To): mailboxAddress, the same trim and rule
 * as isValidEmail, or EMAIL_ADDRESS_INVALID.
 */
function headerAddress(name, value) {
    const address = mailboxAddress(value);
    if (address === null) {
        throw emailError('EMAIL_ADDRESS_INVALID',
            `header '${name}' must be exactly one plain address (local@domain; no display name, list, brackets, quotes, whitespace, control or format characters); got ${describeRefused(value)}. Nothing was sent.`);
    }
    return address;
}


/** Longest line a folded Subject may produce (RFC 2047 §2: 76), and the UTF-8/B encoded-word wrapper. */
const HEADER_LINE_MAX = 76;
const ENCODED_WORD_OVERHEAD = '=?UTF-8?B??='.length;
const SUBJECT_PREFIX = 'Subject: ';

/** The most UTF-8 bytes whose B encoding, wrapped, fits in `room` characters. */
const bytesFitting = (room) => Math.floor((room - ENCODED_WORD_OVERHEAD) / 4) * 3;

/** Header lines are never longer than this (RFC 5322 §2.1.1), whatever cannot be folded. */
const HEADER_LINE_HARD_MAX = 998;
/** Text a mail client would decode as an RFC 2047 encoded-word. */
const ENCODED_WORD_LIKE_RE = /=\?[^?]*\?[^?]*\?[^?]*\?=/;

/** The subject as RFC 2047 B-encoded UTF-8 encoded-words, split only between characters, folded within 76. */
function encodedWordsSubject(subject) {
    const words = [];
    let limit = bytesFitting(HEADER_LINE_MAX - SUBJECT_PREFIX.length);
    let chunk = '';
    for (const ch of subject) {
        if (chunk && Buffer.byteLength(chunk + ch, 'utf8') > limit) {
            words.push(chunk);
            chunk = '';
            limit = bytesFitting(HEADER_LINE_MAX - 1);
        }
        chunk += ch;
    }
    if (chunk) words.push(chunk);
    return words.map((w) => `=?UTF-8?B?${Buffer.from(w, 'utf8').toString('base64')}?=`).join(`${EOL} `);
}

/**
 * An ASCII subject folded before spaces (EOL inserted before a space, which a reader removes when it
 * unfolds, restoring the text exactly) so that every line, `Subject: ` included, is within 76; null when a
 * run without spaces is too long to fold that way.
 */
function foldedAsciiSubject(subject) {
    const tokens = subject.split(/(?= [^ ])/);
    const lines = [];
    let line = SUBJECT_PREFIX;
    for (const token of tokens) {
        if (line.length + token.length > HEADER_LINE_MAX && line.trim() !== '' && line !== SUBJECT_PREFIX) {
            lines.push(line);
            line = token;
        } else {
            line += token;
        }
    }
    lines.push(line);
    if (lines.some((l) => l.length > HEADER_LINE_MAX)) return null;
    return lines.join(EOL).slice(SUBJECT_PREFIX.length);
}

/**
 * The Subject header value. Checked by headerValue first, so no control character is ever written or encoded.
 *   - printable ASCII that fits on one line and holds nothing that looks like an encoded-word: as it is;
 *   - printable ASCII too long for one line: folded before spaces within 76 per line;
 *   - anything else (non-ASCII, text that looks like an encoded-word `=?…?=` so a client never decodes the
 *     caller's text as one, or ASCII with a run too long to fold): RFC 2047 B-encoded UTF-8 encoded-words,
 *     folded (EOL + one space) within 76 per line.
 * No line exceeds 76; HEADER_LINE_HARD_MAX (998) is never approached.
 * @param {string} subject
 * @returns {string}
 */
export function encodeSubject(subject) {
    headerValue('Subject', subject);
    const ascii = /^[\x20-\x7e]*$/.test(subject);
    if (ascii && !ENCODED_WORD_LIKE_RE.test(subject)) {
        if (SUBJECT_PREFIX.length + subject.length <= HEADER_LINE_MAX) return subject;
        const folded = foldedAsciiSubject(subject);
        if (folded !== null) return folded;
    }
    const encoded = encodedWordsSubject(subject);
    if (`${SUBJECT_PREFIX}${encoded}`.split(EOL).some((l) => l.length > HEADER_LINE_HARD_MAX)) {
        throw new Error('encodeSubject: a folded line exceeded 998 characters (a defect in this function).');
    }
    return encoded;
}

/** Validate the `headers` option into header lines; [] when absent. Throws before anything is sent. */
function emailExtraHeaderLines(headers) {
    if (headers === null || headers === undefined) return [];
    if (typeof headers !== 'object' || Array.isArray(headers)) {
        throw emailError('EMAIL_HEADERS_INVALID', 'headers must be an object of { name: value }.');
    }
    return Object.entries(headers).map(([name, value]) => {
        if (!EMAIL_EXTRA_HEADERS.includes(name)) {
            throw emailError('EMAIL_HEADER_NOT_ALLOWED',
                `header '${name}' is not allowed; sendEmail accepts only ${EMAIL_EXTRA_HEADERS.join(', ')}.`);
        }
        const line = `${name}: ${headerValue(name, value)}`;
        if (line.length > HEADER_LINE_HARD_MAX) {
            throw emailError('EMAIL_HEADER_TOO_LONG',
                `header '${name}' would be a line of ${line.length} characters; the limit is ${HEADER_LINE_HARD_MAX}. Nothing was sent.`);
        }
        return line;
    });
}

/** Longest base64 line of an encoded body (RFC 2045 §6.8). */
const BASE64_LINE_MAX = 76;

/**
 * One text part as lines: Content-Type with charset UTF-8, Content-Transfer-Encoding base64, a blank line, then
 * the UTF-8 bytes of `text` (line breaks canonical CRLF, RFC 2045 §6.7) in base64 wrapped at 76. SES Raw sends the bytes as written, so no body (8-bit
 * text, one very long line) ever reaches the wire as itself.
 */
function textPart(subtype, text) {
    const encoded = Buffer.from(text.replace(/\r\n|\r|\n/g, '\r\n'), 'utf8').toString('base64');
    const lines = encoded.match(new RegExp(`.{1,${BASE64_LINE_MAX}}`, 'g')) ?? [];
    return [`Content-Type: ${subtype}; charset="UTF-8"`, 'Content-Transfer-Encoding: base64', '', ...lines];
}

/** The named entities htmlToPlainText decodes. */
const NAMED_ENTITIES = Object.freeze({ nbsp: ' ', lt: '<', gt: '>', quot: '"', amp: '&' });

/** A numeric character reference's character, or the reference itself when it names no valid code point. */
function numericEntity(match, digits, radix) {
    const codePoint = parseInt(digits, radix);
    const valid = Number.isInteger(codePoint) && codePoint > 0 && codePoint <= 0x10FFFF && !(codePoint >= 0xD800 && codePoint <= 0xDFFF);
    return valid ? String.fromCodePoint(codePoint) : match;
}

/**
 * The plain-text alternative of an HTML body: comments, <head>, and style/script blocks dropped (an unclosed
 * style or script, or comment, to the end); table cells separated by a tab and rows and other block ends by a
 * line break; tags removed; named (nbsp lt gt quot amp) and numeric (&#NNN; &#xHH;) entities decoded in ONE pass (so `&#38;lt;` is `&lt;`); blank runs
 * collapsed. For a message whose author wrote only HTML.
 * @param {string} html
 * @returns {string}
 */
export function htmlToPlainText(html) {
    return String(html)
        .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
        .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, '')
        .replace(/<(style|script)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi, '')
        .replace(/<\/(td|th)>/gi, '\t')
        .replace(/<br\s*\/?>|<\/(p|div|h[1-6]|li|tr|ul|ol|table)>/gi, '\n')
        .replace(/<[^>]*>/g, '')
        .replace(/&(?:#(\d+)|#x([0-9a-f]+)|(nbsp|lt|gt|quot|amp));/gi, (m, dec, hex, named) => (
            dec !== undefined ? numericEntity(m, dec, 10)
            : hex !== undefined ? numericEntity(m, hex, 16)
            : NAMED_ENTITIES[named.toLowerCase()]))
        .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n')
        .trim();
}

/**
 * Core email sending function: builds the MIME message and sends it through Amazon SES (SES v2 SendEmail,
 * Content.Raw).
 *
 * Sends as the ONE platform sender, config MAIL_FROM_ADDRESS (display name `DeSciX`); Reply-To is config
 * MAIL_REPLY_TO when set. No caller chooses the sender. The configuration is read and checked first
 * (normalizeMailConfig): a missing or malformed key throws a coded error before any client exists.
 *
 * @param {string} toEmail - Recipient email address
 * @param {string} subject - Email subject
 * @param {string} body - Email body (plain text)
 * @param {null} [fromEmail] - must be null or absent: a sender other than the platform sender is refused
 *   (EMAIL_SENDER_NOT_SELECTABLE)
 * @param {Object} [options]
 * @param {string} [options.html] - Optional HTML body. When
 *   present the message is multipart/alternative: the plain `body` is the text part, `html`
 *   the html part (last = preferred). Absent, the message is the same single-part text/plain
 *   it has always been.
 * @param {Object<string,string>} [options.headers] - Optional extra headers, by name. Only the
 *   names in EMAIL_EXTRA_HEADERS are accepted (any other is refused by name, code
 *   EMAIL_HEADER_NOT_ALLOWED); a value must be a non-empty single-line string
 *   (EMAIL_HEADER_VALUE_INVALID). They are written after Subject.
 * Header safety: To must be one address (mailboxAddress, trimmed;
 *   EMAIL_ADDRESS_INVALID); the configured sender and Reply-To are read by normalizeMailConfig as bare addresses (MAIL_CONFIG_INVALID), and no header value may carry a control character, CR and LF included
 *   (EMAIL_HEADER_VALUE_INVALID). Either refusal is thrown before any client is built; nothing is sent.
 *   A non-ASCII subject is RFC 2047-encoded (encodeSubject).
 * @returns {Promise<{message_id: string}>} the provider's message id; a provider answer without
 *   one is thrown (EMAIL_PROVIDER_NO_MESSAGE_ID), never returned as undefined
 */
export async function sendEmail(toEmail, subject, body, fromEmail = null, { html = null, headers: extraHeaders = null } = {}) {
    const extraHeaderLines = emailExtraHeaderLines(extraHeaders);
    if (typeof body !== 'string') {
        throw emailError('EMAIL_BODY_INVALID', `body must be a string; got ${describeRefused(body)}. Nothing was sent.`);
    }
    if (html !== null && html !== undefined && typeof html !== 'string') {
        throw emailError('EMAIL_BODY_INVALID', `html must be a string when given; got ${describeRefused(html)}. Nothing was sent.`);
    }

    if (fromEmail !== null && fromEmail !== undefined) {
        throw emailError('EMAIL_SENDER_NOT_SELECTABLE',
            'sendEmail sends only as the platform sender (config MAIL_FROM_ADDRESS); pass null for fromEmail. Nothing was sent.');
    }
    const mail = normalizeMailConfig(getCloudConfig());

    // Every header value is checked BEFORE anything else happens (no client is built, nothing is sent): an
    // address header holds exactly one address, and no value carries a control character, so no value can
    // end its header and start another (a Bcc) or the body. A non-ASCII subject is RFC 2047-encoded.
    const to = headerAddress('To', toEmail);
    const headers = [
        `From: DeSciX <${mail.MAIL_FROM_ADDRESS}>`,
        `To: ${to}`,
        ...(mail.MAIL_REPLY_TO === null ? [] : [`Reply-To: ${mail.MAIL_REPLY_TO}`]),
        `${SUBJECT_PREFIX}${encodeSubject(subject)}`,
        ...extraHeaderLines,
    ];

    let mime;
    if (html) {
        const boundary = `descix-alt-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
        mime = [
            ...headers,
            'MIME-Version: 1.0',
            `Content-Type: multipart/alternative; boundary="${boundary}"`,
            '',
            `--${boundary}`,
            ...textPart('text/plain', body),
            `--${boundary}`,
            ...textPart('text/html', html),
            `--${boundary}--`
        ].join(EOL);
    } else {
        mime = [
            ...headers,
            'MIME-Version: 1.0',
            ...textPart('text/plain', body),
        ].join(EOL);
    }

    let message_id;
    try {
        message_id = await sendRawViaSes(mail, { to, mime });
    } catch (error) {
        console.error(`Failed to send email to ${to}: ${error.name}: ${error.message}`);
        throw error;
    }
    console.log(`Email sent successfully to ${to} from ${mail.MAIL_FROM_ADDRESS}`);
    return { message_id };
}

/**
 * High-level verification email sender.
 * Sends a verification code email with standard formatting.
 *
 * @param {string} toEmail - Recipient email address
 * @param {string} code - Verification code to send
 * @param {number} [expiryMinutes=15] - Expiry time in minutes for the code
 * @returns {Promise<void>}
 */
export async function sendVerificationEmail(toEmail, code, expiryMinutes = 15) {
    const subject = 'Your DeSciX verification code';
    const body = `Your DeSciX verification code is: ${code}\n\nThis code expires in ${expiryMinutes} minutes.\nIf you did not request this, please ignore this email.`;
    await sendEmail(toEmail, subject, body);
}

/**
 * Render the receipt for a queued airdrop-wallet migration (the `pending_migrations` lane).
 *
 * Honest by construction: it names what was queued, the airdrop wallet it leaves, the DeSciX
 * wallet it lands in, and that nothing moves until the next administrative batch runs. It
 * carries no payment fields — a migration is not a purchase.
 *
 * @param {Object} migration
 * @param {string} migration.airdrop_address - Old airdrop wallet (the batch retires this balance)
 * @param {string} migration.master_wallet_address - The user's DeSciX (passkey master) wallet
 * @param {Array<{symbol: string, amount: string|number}>} migration.tokens - What was queued
 * @returns {{subject: string, body: string}}
 */
export function renderMigrationQueuedEmail({ airdrop_address, master_wallet_address, tokens }) {
    if (!airdrop_address) throw new Error('renderMigrationQueuedEmail: airdrop_address is required');
    if (!master_wallet_address) throw new Error('renderMigrationQueuedEmail: master_wallet_address is required');
    if (!Array.isArray(tokens) || tokens.length === 0) throw new Error('renderMigrationQueuedEmail: tokens[] is required');
    for (const t of tokens) {
        if (!t?.symbol || t.amount === undefined || t.amount === null) {
            throw new Error('renderMigrationQueuedEmail: every token needs a symbol and an amount');
        }
    }

    const subject = 'Your airdrop migration is queued';
    const tokenLines = tokens.map(t => `  ${t.amount} ${t.symbol}`).join('\n');
    const body = `Hello,

Your airdropped tokens are queued to move to your DeSciX wallet.

═══════════════════════════════════════════════
MIGRATION QUEUED
═══════════════════════════════════════════════

Tokens:
${tokenLines}

From (airdrop wallet):  ${airdrop_address}
To (DeSciX wallet):     ${master_wallet_address}

═══════════════════════════════════════════════

Nothing moves yet. The transfer happens when the next administrative batch runs: that batch
retires the balance at the airdrop wallet and credits the same amount to your DeSciX wallet.
You don't need to do anything else.

If you did not request this, reply to this email.

— The DeSciX Team
`;
    return { subject, body };
}

/**
 * Send the queued-migration receipt rendered by `renderMigrationQueuedEmail`.
 *
 * @param {Object} migration - See renderMigrationQueuedEmail
 * @param {string} recipientEmail - Recipient email address
 * @returns {Promise<void>}
 */
export async function sendMigrationQueued(migration, recipientEmail) {
    const { subject, body } = renderMigrationQueuedEmail(migration);
    await sendEmail(recipientEmail, subject, body);
}

