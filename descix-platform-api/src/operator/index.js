/**
 * @descix/platform-api/operator — the guards every in-process operator tool shares (the Powch passkey
 * re-key, the account admin's delete and merge): which environments an operator run may name, that the
 * Firestore client it booted targets that environment's database, and THE operator email rule.
 *
 * The rule is the one owner of "which accounts may an operator tool touch": a structured
 * { localPart, plusAddressing, domains } matched against an account's `verified_email` only (the
 * unverified `email` field is never consulted). Required, validated, fail closed: there is no default
 * rule and no unfiltered listing. The account admin takes THE operator account rule
 * (normalizeOperatorAccountRule / operatorAccountVerdict): that email rule, or a reviewed one-time list of
 * account ids selected by name.
 *
 * Pure: no Firestore, no file, no network. A consumer words a guard refusal in its own code table and
 * keeps this error as the cause.
 */

/** The environments an operator run names. */
export const OPERATOR_ENVS = Object.freeze(['dev', 'demo', 'prod']);

/** Why an operator guard refused. Nothing was read or written on any of them. */
export const OperatorGuardRefusal = Object.freeze({
    /** The email rule is missing, empty or malformed (fail closed: no rule, no run). */
    RULE_INVALID: 'OPERATOR_RULE_INVALID',
    /** The env is not one of OPERATOR_ENVS. */
    ENV_INVALID: 'OPERATOR_ENV_INVALID',
    /** The target names no project/database/secret, or its database is not the env's. */
    TARGET_INVALID: 'OPERATOR_TARGET_INVALID',
});

export class OperatorGuardError extends Error {
    constructor(code, message) {
        if (!Object.values(OperatorGuardRefusal).includes(code)) throw new Error(`OperatorGuardError: unknown code ${code}`);
        super(message);
        this.name = 'OperatorGuardError';
        this.code = code;
    }
}

const LOCAL_PART = /^[a-z0-9._%-]+$/;
const TAGGED_LOCAL_PART = /^[a-z0-9._%-]+(\+[a-z0-9._%-]+)?$/;
/** A plus-tag: the local part's characters and further '+' (operator+a+b); never whitespace or a control character. */
const TAG = /^[a-z0-9._%+-]+$/;
const DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const RULE_KEYS = Object.freeze(['localPart', 'plusAddressing', 'domains']);

/**
 * The operator email rule, validated; fail closed. Shape (all three keys required, lowercase, nothing
 * defaulted):
 *   { localPart: 'operator', plusAddressing: true, domains: ['example.org', 'example.net', 'example.com'] }
 * names exactly `operator@<domain>` and, with plusAddressing, `operator+<tag>@<domain>` (a non-empty tag of
 * [a-z0-9._%+-], so never whitespace or a control character) for a domain in the set, compared exactly
 * (no subdomain, no suffix). With plusAddressing false the local part may itself carry one tag ('operator+x')
 * and names only that address.
 * @param {unknown} rule
 * @returns {Readonly<{ localPart: string, plusAddressing: boolean, domains: readonly string[] }>}
 * @throws {OperatorGuardError} OPERATOR_RULE_INVALID
 */
export function normalizeOperatorEmailRule(rule) {
    const bad = (why) => new OperatorGuardError(OperatorGuardRefusal.RULE_INVALID, `The operator email rule ${why}; there is no default rule and nothing is listed or written without one. Shape: { localPart: 'operator', plusAddressing: true, domains: ['example.org'] }`);
    if (rule === null || typeof rule !== 'object' || Array.isArray(rule)) throw bad('is required');
    const extra = Object.keys(rule).filter((k) => !RULE_KEYS.includes(k));
    if (extra.length) throw bad(`has unknown keys ${extra.join(', ')}`);
    const { localPart, plusAddressing, domains } = rule;
    if (typeof plusAddressing !== 'boolean') throw bad('needs plusAddressing true or false');
    if (typeof localPart !== 'string' || !(plusAddressing ? LOCAL_PART : TAGGED_LOCAL_PART).test(localPart)) {
        throw bad(`needs a lowercase localPart${plusAddressing ? ' without a + tag' : ''} (got ${JSON.stringify(localPart)})`);
    }
    if (!Array.isArray(domains) || domains.length === 0) throw bad('needs a non-empty domains list');
    const bogus = domains.filter((d) => typeof d !== 'string' || !DOMAIN.test(d));
    if (bogus.length) throw bad(`has domains that are not lowercase host names: ${JSON.stringify(bogus)}`);
    return Object.freeze({ localPart, plusAddressing, domains: Object.freeze([...new Set(domains)]) });
}

/**
 * Whether the rule names `address`. The address is compared as the platform stores it, trimmed and
 * lowercased (normalizeEmail), so OPERATOR+x@EXAMPLE.ORG is operator+x@example.org. A non-string is never named.
 * @param {ReturnType<typeof normalizeOperatorEmailRule>} rule - a normalized rule
 * @param {string|null|undefined} address
 */
export function operatorEmailAllowed(rule, address) {
    if (!rule || !Object.isFrozen(rule) || !Array.isArray(rule.domains)) {
        throw new OperatorGuardError(OperatorGuardRefusal.RULE_INVALID, 'operatorEmailAllowed needs a rule from normalizeOperatorEmailRule');
    }
    if (typeof address !== 'string') return false;
    const parts = address.trim().toLowerCase().split('@');
    if (parts.length !== 2) return false;
    const [local, domain] = parts;
    if (!rule.domains.includes(domain)) return false;
    if (local === rule.localPart) return true;
    const tagged = `${rule.localPart}+`;
    return rule.plusAddressing && local.startsWith(tagged) && TAG.test(local.slice(tagged.length));
}

/**
 * The rule naming exactly one address (a CLI's --email): its local part, tag included, and its domain.
 * @param {string} address
 * @throws {OperatorGuardError} OPERATOR_RULE_INVALID
 */
export function operatorEmailRuleForAddress(address) {
    const parts = typeof address === 'string' ? address.trim().toLowerCase().split('@') : [];
    if (parts.length !== 2) {
        throw new OperatorGuardError(OperatorGuardRefusal.RULE_INVALID, `${JSON.stringify(address)} is not one email address; name the account's own address`);
    }
    return normalizeOperatorEmailRule({ localPart: parts[0], plusAddressing: false, domains: [parts[1]] });
}

/**
 * The range-read prefixes that reach every address the rule can name: '<localPart>@' and, with
 * plusAddressing, '<localPart>+'. A reader range-reads by them and then filters with operatorEmailAllowed
 * (a prefix also reaches addresses the rule does not name, e.g. another domain).
 * @param {ReturnType<typeof normalizeOperatorEmailRule>} rule
 * @returns {string[]}
 */
export function operatorEmailRulePrefixes(rule) {
    if (!rule || !Object.isFrozen(rule) || typeof rule.localPart !== 'string') {
        throw new OperatorGuardError(OperatorGuardRefusal.RULE_INVALID, 'operatorEmailRulePrefixes needs a rule from normalizeOperatorEmailRule');
    }
    return [`${rule.localPart}@`, ...(rule.plusAddressing ? [`${rule.localPart}+`] : [])];
}

// ------------------------------------------------------------------ the operator account rule

/** Why the one-time list rule refused one account (a verdict's `guard`). */
export const OneTimeListGuard = Object.freeze({
    /** The account id is not in the list. */
    NOT_LISTED: 'not_listed',
    /** The account's view carries no server creation time (the USERS doc snapshot's createTime). */
    CREATED_UNKNOWN: 'created_unknown',
    /** The USERS doc was created outside the list's window. */
    CREATED_OUTSIDE_WINDOW: 'created_outside_window',
    /** The account's verified email is not exactly the one the list records for it (or the list records none). */
    EMAIL_MISMATCH: 'email_mismatch',
});

// Removed after the 2026-11 cleanup run (one-time list; tests/operator-one-time-list.test.js fails after 2026-12-15).
const ONE_TIME_LISTS = Object.freeze({
    'prod-sdk-test-run-2026-11-15': Object.freeze({
        env: 'prod',
        /** USERS doc createTime: from (inclusive) .. until (exclusive). */
        window: Object.freeze({ from: '2026-11-15T20:29:00.000Z', until: '2026-11-15T20:50:00.000Z' }),
        /** { accountId (the USERS doc id), verifiedEmail (exact, or null: the account has none) }. */
        accounts: Object.freeze([
            ['i8jCBQzu4wdRgqjOy8R5u71LwwohQ2Ho8sIeOKGV174', null],
            ['ZPb3XYR7NtX1UppETK3Ga5P9rRPAImLC2BYcZVS2D4M', null],
            ['2Wr5AB-U1dYS4PdSEHvRp8QsHVeqnE0X-fpma3wv5JQ', null],
            ['LHypPP6sqSHfkZaqjOMGSNnOeSMfwvIjYM4Xv1CxvLY', null],
            ['-5e2Vp-CnrpwHEah5XcRoyQAm-Kd_T-niPppQ2ktiKI', null],
            ['n_3z0_NBjqhQfpEYcwUGOHVzg73blyfOCupIS6GSyTE', null],
            ['BfmAbPYQMawMSpdkVyGdVXeCYhbz9v15ZWD5t5CNl88', 'sdktmwiaqphl@fldubai.com'],
            ['WRZPkWWtbCcGxIKRpV_Ev-oz2fk26oO5Zwkq9SVllzo', 'sdktmwiasbsm@fldubai.com'],
            ['h3yTnniwiMQLK3HT2BnexIGXKHyW0MlA7LQfBD5wB_w', 'sdktmwiau5zo@fldubai.com'],
            ['GhgZqdIIvlmMpB1MsGKDOqSPT9uW7V9TN18n9nReFwI', 'sdktmwiavytn@fldubai.com'],
            ['0vcH00wqNUYoDQ1sKxazD0XDpwnc7NAaJ1NDhp2wrfY', 'sdktmwiaxuv3@fldubai.com'],
            ['hsu4tt8yQ48dIweuubd5e8IUKPrzMMGl0YA6uj6bE5o', 'sdktmwiazfak@fldubai.com'],
            ['lkMvlTsII-_T5wpjn5eENcNKz8-npqv1-NnfAJaIhxM', 'sdktmwib0rau@fldubai.com'],
            ['G-TxYBKxCA325l8OTM3dO2I7GMuCNiGkmZIKb7dZ71Y', 'sdktmwib3kzd@fldubai.com'],
        ].map(([accountId, verifiedEmail]) => Object.freeze({ accountId, verifiedEmail }))),
    }),
});

/** The names of the reviewed one-time account lists a caller may select with `{ oneTimeList: <name> }`. */
export const OPERATOR_ONE_TIME_LIST_NAMES = Object.freeze(Object.keys(ONE_TIME_LISTS));

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

/**
 * THE operator account rule, validated; fail closed. Exactly one of two forms per instance:
 *  - the email rule { localPart, plusAddressing, domains } (normalizeOperatorEmailRule), or
 *  - a reviewed one-time list, selected BY NAME: { oneTimeList: '<a name in OPERATOR_ONE_TIME_LIST_NAMES>' }.
 *    The ids live only in this module's constant; a caller never passes an id, a window or an email.
 * A rule mixing the two, or naming an unknown list, refuses. A list is bound to its env: `env` must be it.
 * Removed after the 2026-11 cleanup run: the oneTimeList form (with ONE_TIME_LISTS).
 * @param {unknown} rule
 * @param {{ env: string }} opts - the env the operator run names
 * @returns {Readonly<{ kind: 'email', email: ReturnType<typeof normalizeOperatorEmailRule> }
 *   | { kind: 'oneTimeList', name: string, env: string, window: { from: string, until: string }, accounts: readonly { accountId: string, verifiedEmail: string|null }[] }>}
 * @throws {OperatorGuardError} OPERATOR_RULE_INVALID
 */
export function normalizeOperatorAccountRule(rule, { env } = {}) {
    if (rule !== null && typeof rule === 'object' && !Array.isArray(rule) && Object.prototype.hasOwnProperty.call(rule, 'oneTimeList')) {
        const bad = (why) => new OperatorGuardError(OperatorGuardRefusal.RULE_INVALID, `The one-time list rule ${why}. Shape: { oneTimeList: <one of ${OPERATOR_ONE_TIME_LIST_NAMES.map((n) => JSON.stringify(n)).join(', ') || '(none)'}> }, alone (never mixed with the email rule's ${RULE_KEYS.join(', ')}). Nothing was read or written.`);
        const extra = Object.keys(rule).filter((k) => k !== 'oneTimeList');
        if (extra.length) throw bad(`carries ${extra.join(', ')} besides oneTimeList`);
        const { oneTimeList: name } = rule;
        if (typeof name !== 'string' || !Object.prototype.hasOwnProperty.call(ONE_TIME_LISTS, name)) throw bad(`names no known list (got ${JSON.stringify(name)})`);
        const list = ONE_TIME_LISTS[name];
        if (env !== list.env) throw bad(`'${name}' is a list of ${list.env} accounts; this run names env ${JSON.stringify(env)}`);
        return Object.freeze({ kind: 'oneTimeList', name, env: list.env, window: list.window, accounts: list.accounts });
    }
    return Object.freeze({ kind: 'email', email: normalizeOperatorEmailRule(rule) });
}

/**
 * THE verdict of the operator account rule on one account: null when the rule names it, else
 * { guard, detail } (never prints an address the rule does not record). The view is the User owner's
 * account view (its account and accountsByEmailPrefixes reads): { accountId, verifiedEmail, emailKeyed,
 * createdAt }, where `createdAt` is the USERS doc snapshot's server createTime as an ISO instant (null when the
 * read carried none), never a document field.
 *  - email rule: its verified_email (or, a legacy record without one, its email-shaped id) is one the rule names;
 *    guard 'not_in_email_rule' otherwise.
 *  - one-time list: the id is listed (NOT_LISTED), the view has a createTime (CREATED_UNKNOWN) inside the
 *    window (CREATED_OUTSIDE_WINDOW), and its verified email is exactly the listed one, or absent where the
 *    list records none (EMAIL_MISMATCH). Every other blocker of the act still applies; this is only who.
 * @param {ReturnType<typeof normalizeOperatorAccountRule>} rule
 * @param {{ accountId: string, verifiedEmail: string|null, emailKeyed: boolean, createdAt: string|null }} view
 * @returns {null | { guard: string, detail: string }}
 */
export function operatorAccountVerdict(rule, view) {
    if (!rule || !Object.isFrozen(rule) || (rule.kind !== 'email' && rule.kind !== 'oneTimeList')) {
        throw new OperatorGuardError(OperatorGuardRefusal.RULE_INVALID, 'operatorAccountVerdict needs a rule from normalizeOperatorAccountRule');
    }
    if (rule.kind === 'email') {
        const named = view.verifiedEmail
            ? operatorEmailAllowed(rule.email, view.verifiedEmail)
            : view.emailKeyed && operatorEmailAllowed(rule.email, view.accountId);
        return named ? null : { guard: 'not_in_email_rule', detail: view.verifiedEmail ? 'its verified email is not one the operator email rule names' : 'it has no verified email the operator email rule names' };
    }
    const entry = rule.accounts.find((a) => a.accountId === view.accountId);
    if (!entry) return { guard: OneTimeListGuard.NOT_LISTED, detail: `it is not in the one-time list '${rule.name}'` };
    if (typeof view.createdAt !== 'string' || !ISO_INSTANT.test(view.createdAt) || !Number.isFinite(Date.parse(view.createdAt))) {
        return { guard: OneTimeListGuard.CREATED_UNKNOWN, detail: `the User owner's view carries no server createTime of its USERS doc (createdAt ${JSON.stringify(view.createdAt ?? null)}); the list's window cannot be checked` };
    }
    const t = Date.parse(view.createdAt);
    if (!(t >= Date.parse(rule.window.from) && t < Date.parse(rule.window.until))) {
        return { guard: OneTimeListGuard.CREATED_OUTSIDE_WINDOW, detail: `its USERS doc was created ${view.createdAt}, outside the list's window ${rule.window.from} .. ${rule.window.until}` };
    }
    const email = view.verifiedEmail ?? null;
    if (view.emailKeyed || email !== entry.verifiedEmail) {
        return { guard: OneTimeListGuard.EMAIL_MISMATCH, detail: entry.verifiedEmail ? 'its verified email is not the one the list records for it' : 'the list records no email for it, and it now has one (or an email-keyed id)' };
    }
    return null;
}

/**
 * Refuse unless `env` is an operator env and the Firestore client this run reads and writes through
 * (`target`, what the booted service actually targets, overrides included) is the database the env names
 * (`expectedDatabaseId`, from the service's own per-env config, e.g. FIRESTORE_DATABASE_ID of its
 * defaults-config-<env>.json).
 * @param {{ env: string, target: { projectId: string, databaseId: string, secretName: string }, expectedDatabaseId: string }} args
 * @throws {OperatorGuardError} OPERATOR_ENV_INVALID | OPERATOR_TARGET_INVALID
 */
export function assertOperatorTarget({ env, target, expectedDatabaseId } = {}) {
    if (!OPERATOR_ENVS.includes(env)) {
        throw new OperatorGuardError(OperatorGuardRefusal.ENV_INVALID, `env is required and has no default (got ${JSON.stringify(env)}). Name one of: ${OPERATOR_ENVS.join(', ')}.`);
    }
    for (const k of ['projectId', 'databaseId', 'secretName']) {
        if (typeof target?.[k] !== 'string' || !target[k]) {
            throw new OperatorGuardError(OperatorGuardRefusal.TARGET_INVALID, `The run's target has no ${k}; refusing to read or write anywhere unnamed`);
        }
    }
    if (typeof expectedDatabaseId !== 'string' || !expectedDatabaseId) {
        throw new OperatorGuardError(OperatorGuardRefusal.TARGET_INVALID, `No configured Firestore database is known for env ${env}; refusing to guess`);
    }
    if (target.databaseId !== expectedDatabaseId) {
        throw new OperatorGuardError(OperatorGuardRefusal.TARGET_INVALID, `The Firestore client targets database '${target.databaseId}', but env ${env} is '${expectedDatabaseId}'. An override (environment variable or dev-overrides.json) is redirecting this run. Nothing was read or written.`);
    }
}
