/**
 * @descix/platform-api - the address rule (a leaf: no imports).
 *
 * mailboxAddress is THE one address rule. It lives apart from email/index.js so the Workspace credential
 * owner (workspace/credentials.js), which reads the configured Drive share address, applies the same rule
 * without importing the mail sender. email/index.js re-exports the public names unchanged.
 */

/** The longest address accepted (RFC 5321 forward-path limit). */
export const MAILBOX_ADDRESS_MAX_LENGTH = 254;

/**
 * The characters that can smuggle a header, a recipient or a display name into an address header, or make
 * one address display as another: any C0 or C1 control character (CR and LF included) or DEL, any
 * whitespace, any Unicode format character (\p{Cf}: zero-width space and joiners, bidi overrides and
 * isolates, the BOM), and , ; : < > ( ) [ ] \ ".
 */
const ADDRESS_FORBIDDEN_RE = /[\u0000-\u001f\u007f-\u009f\s\p{Cf},;:<>()[\]\\"]/u;
/** One '@' between a non-empty local part and a domain of two or more non-empty dot-separated labels. */
const ADDRESS_SHAPE_RE = /^[^@]+@[^@.]+(\.[^@.]+)+$/u;

/**
 * THE ONE address rule, for header safety (not RFC purity): `value` trimmed of surrounding whitespace is an
 * address when it is at most MAILBOX_ADDRESS_MAX_LENGTH characters, has no ADDRESS_FORBIDDEN_RE character,
 * and is local@domain with one '@' and a dotted domain. Anything else main accepted is still accepted
 * (dot-edge and doubled dots in the local part, `'`, `_`, `+`, non-ASCII local parts and domains). Such a
 * value is exactly one address and cannot end a header or add a recipient.
 *
 * @param {*} value
 * @returns {string|null} the trimmed address, or null when it is not one
 */
export function mailboxAddress(value) {
    if (typeof value !== 'string') return null;
    const address = value.trim();
    if (address.length === 0 || address.length > MAILBOX_ADDRESS_MAX_LENGTH) return null;
    if (ADDRESS_FORBIDDEN_RE.test(address) || !ADDRESS_SHAPE_RE.test(address)) return null;
    return address;
}

/** A coded error: `<CODE>: <message>`, with err.code. */
export function emailError(code, message) {
    const err = new Error(`${code}: ${message}`);
    err.code = code;
    return err;
}

/** How a refused value is described in an error or a log: its type and length, never the value. */
export function describeRefused(value) {
    return typeof value === 'string' ? `a string of length ${value.length}` : `a ${value === null ? 'null' : typeof value}`;
}
