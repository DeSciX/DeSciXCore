/**
 * @descix/platform-api - the mail configuration contract (THE owner of the mail config keys).
 *
 * sendEmail reads its transport settings through normalizeMailConfig and nowhere else. The key table
 * MAIL_CONFIG_KEYS is the contract: tests pin it against the config schema (secret keys declared secret,
 * every key a dev-override key) so a key added here without its schema entry fails CI, and the service
 * config files (defaults-config*.json) carry only keys this table names.
 *
 * Nothing falls back: a required key that is unset, empty or malformed throws a coded error that names the
 * KEY (never the value) before any client exists. An optional key, when unset, means the feature is off
 * (no Reply-To header; no SES configuration set), not a substitute value. The AWS credentials are always
 * passed to the client explicitly, never taken from the process environment or a profile.
 */

import { mailboxAddress, emailError } from './address.js';

/**
 * Per key: whether its value is a secret (it must also be in config-schema.json secret_keys), whether it
 * is required, and what it is. Non-secret keys come from defaults-config-{env}.json or the Secret Manager
 * config blob; secret keys from the Secret Manager blob only.
 */
export const MAIL_CONFIG_KEYS = Object.freeze({
    MAIL_FROM_ADDRESS: Object.freeze({
        secret: false, required: true,
        what: 'the one platform sender: a bare address (no display name; the display name is the literal DeSciX) on an SES-verified identity',
    }),
    MAIL_REPLY_TO: Object.freeze({
        secret: false, required: false,
        what: 'Reply-To: a bare address; unset means no Reply-To header (replies go to MAIL_FROM_ADDRESS)',
    }),
    AWS_SES_REGION: Object.freeze({
        secret: false, required: true,
        what: 'the AWS region of the SES identity, e.g. us-east-1',
    }),
    SES_CONFIGURATION_SET: Object.freeze({
        secret: false, required: false,
        what: 'SES configuration set name (bounce/complaint event publishing); unset means the send names none',
    }),
    AWS_SES_ACCESS_KEY_ID: Object.freeze({
        secret: true, required: true,
        what: 'access key id of the send-only IAM user',
    }),
    AWS_SES_SECRET_ACCESS_KEY: Object.freeze({
        secret: true, required: true,
        what: 'secret access key of the send-only IAM user',
    }),
});

const REGION_RE = /^[a-z]{2}(-[a-z]+)+-\d$/;
const CONFIGURATION_SET_RE = /^[A-Za-z0-9_-]{1,64}$/;

const unset = (raw) => raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '');

function configInvalid(key, why) {
    return emailError('MAIL_CONFIG_INVALID', `config ${key} ${why}. Nothing was sent.`);
}

/** A bare address (mailboxAddress): a display name, a list or any other form is refused naming the key. */
function bareAddress(key, raw) {
    const address = typeof raw === 'string' ? mailboxAddress(raw) : null;
    if (address === null) throw configInvalid(key, 'must be exactly one bare address (local@domain; no display name, list or brackets)');
    return address;
}

/** A string-valued key, trimmed (secrets often end with a newline); the error never carries the value. */
function stringValue(key, raw) {
    if (typeof raw !== 'string') throw configInvalid(key, 'must be a string');
    return raw.trim();
}

/**
 * The full mail configuration bag from a config object (the booted cloud config, or any partial): every key
 * of MAIL_CONFIG_KEYS present, optional keys that are unset as null, values trimmed and checked.
 *
 * @param {object} config - the booted config (getCloudConfig(), or Cloud `utils`)
 * @returns {{MAIL_FROM_ADDRESS: string, MAIL_REPLY_TO: string|null, AWS_SES_REGION: string,
 *   SES_CONFIGURATION_SET: string|null, AWS_SES_ACCESS_KEY_ID: string, AWS_SES_SECRET_ACCESS_KEY: string}}
 * @throws MAIL_CONFIG_MISSING (a required key unset); MAIL_CONFIG_INVALID (a malformed address, region, configuration
 *   set or credential; an address with a display name). Each names the key.
 */
export function normalizeMailConfig(config) {
    for (const [key, spec] of Object.entries(MAIL_CONFIG_KEYS)) {
        if (spec.required && unset(config?.[key])) {
            throw emailError('MAIL_CONFIG_MISSING', `config ${key} is not set (${spec.what}). Nothing was sent.`);
        }
    }
    const optionalOf = (key, read) => (unset(config?.[key]) ? null : read(config[key]));

    const region = stringValue('AWS_SES_REGION', config.AWS_SES_REGION);
    if (!REGION_RE.test(region)) throw configInvalid('AWS_SES_REGION', 'is not an AWS region name (like us-east-1)');

    const configurationSet = optionalOf('SES_CONFIGURATION_SET', (raw) => {
        const name = stringValue('SES_CONFIGURATION_SET', raw);
        if (!CONFIGURATION_SET_RE.test(name)) {
            throw configInvalid('SES_CONFIGURATION_SET', 'is not a configuration set name (1-64 letters, digits, - or _)');
        }
        return name;
    });

    const credential = (key) => {
        const value = stringValue(key, config[key]);
        if (value === '' || /\s/.test(value)) throw configInvalid(key, 'is not a credential (empty or holds whitespace)');
        return value;
    };

    return {
        MAIL_FROM_ADDRESS: bareAddress('MAIL_FROM_ADDRESS', config.MAIL_FROM_ADDRESS),
        MAIL_REPLY_TO: optionalOf('MAIL_REPLY_TO', (raw) => bareAddress('MAIL_REPLY_TO', raw)),
        AWS_SES_REGION: region,
        SES_CONFIGURATION_SET: configurationSet,
        AWS_SES_ACCESS_KEY_ID: credential('AWS_SES_ACCESS_KEY_ID'),
        AWS_SES_SECRET_ACCESS_KEY: credential('AWS_SES_SECRET_ACCESS_KEY'),
    };
}
