/**
 * @descix/platform-api/workspace-credentials - THE ONE builder of Google credentials from the platform key.
 *
 * The platform key is the service account key in config GOOGLE_APPLICATION_CREDENTIALS. Every credential built
 * from it acts as the service account ITSELF: there is no domain-wide delegation, no acting user and no JWT
 * subject. Reach into a person's Drive is by sharing: a user shares a folder or file with the address named by
 * config DRIVE_SHARE_ADDRESS (driveShareAddress()), an address that reaches the service account.
 *
 *   - a caller names a PURPOSE (WORKSPACE_PURPOSE), never scopes and never a user;
 *   - WORKSPACE_GRANTS fixes, per purpose, the exact scopes;
 *   - nothing falls back: a missing key, an unknown purpose, or an acting-user option throws a coded error
 *     before any client exists.
 *
 * Config is passed in by the caller (Cloud passes its `utils`), so this module holds no config of its own.
 */

import { google } from 'googleapis';
import { mailboxAddress } from '../email/address.js';

/** The OAuth scopes the platform key may ask for. */
export const WORKSPACE_SCOPE = Object.freeze({
    DIRECTORY_GROUP: 'https://www.googleapis.com/auth/admin.directory.group',
    DRIVE: 'https://www.googleapis.com/auth/drive',
    CLOUD_PLATFORM: 'https://www.googleapis.com/auth/cloud-platform',
    GENERATIVE_LANGUAGE_RETRIEVER: 'https://www.googleapis.com/auth/generative-language.retriever',
    GENERATIVE_LANGUAGE_TUNING: 'https://www.googleapis.com/auth/generative-language.tuning',
});

/** The purposes a credential is built for. */
export const WORKSPACE_PURPOSE = Object.freeze({
    /**
     * Admin SDK Directory groups.* and members.* (community, app and platform-admin groups), as the service account
     * itself: it holds the Groups Administrator admin role, so it needs no delegation and reaches no other data.
     */
    DIRECTORY_GROUPS: 'directory.groups',
    /** Drive files/permissions, and Sheets and Docs through the drive scope, on what users shared with DRIVE_SHARE_ADDRESS. */
    DRIVE: 'drive',
    /** Generative Language API (Gemini model tuning), as the service account itself: no delegation, no console entry. */
    GENERATIVE_LANGUAGE: 'generative-language',
});

/** Per purpose: the exact scopes. */
export const WORKSPACE_GRANTS = Object.freeze({
    [WORKSPACE_PURPOSE.DIRECTORY_GROUPS]: Object.freeze({
        scopes: Object.freeze([WORKSPACE_SCOPE.DIRECTORY_GROUP]),
    }),
    [WORKSPACE_PURPOSE.DRIVE]: Object.freeze({
        scopes: Object.freeze([WORKSPACE_SCOPE.DRIVE]),
    }),
    [WORKSPACE_PURPOSE.GENERATIVE_LANGUAGE]: Object.freeze({
        scopes: Object.freeze([
            WORKSPACE_SCOPE.CLOUD_PLATFORM,
            WORKSPACE_SCOPE.GENERATIVE_LANGUAGE_RETRIEVER,
            WORKSPACE_SCOPE.GENERATIVE_LANGUAGE_TUNING,
        ]),
    }),
});

/** The config key naming the address users share Drive folders and files with (an address that reaches the service account). */
export const DRIVE_SHARE_ADDRESS = 'DRIVE_SHARE_ADDRESS';

function credentialError(code, message) {
    const err = new Error(`${code}: ${message}`);
    err.code = code;
    return err;
}

function grantFor(purpose) {
    const grant = Object.hasOwn(WORKSPACE_GRANTS, purpose) ? WORKSPACE_GRANTS[purpose] : null;
    if (!grant) {
        throw credentialError('WORKSPACE_PURPOSE_UNKNOWN',
            `no Workspace credential purpose '${String(purpose)}'; the purposes are ${Object.values(WORKSPACE_PURPOSE).join(', ')}.`);
    }
    return grant;
}

/**
 * The address users share Drive folders and files with, read from config DRIVE_SHARE_ADDRESS (trimmed; one
 * bare address by the platform's address rule). The one owner: every message, doc and check that tells a
 * user where to share calls this, never a literal.
 *
 * @param {object} config - the booted config (Cloud `utils`, or getCloudConfig())
 * @returns {string}
 * @throws DRIVE_SHARE_ADDRESS_MISSING when the key is unset or blank; DRIVE_SHARE_ADDRESS_INVALID when it is not one address
 */
export function driveShareAddress(config) {
    const raw = config?.[DRIVE_SHARE_ADDRESS];
    if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) {
        throw credentialError('DRIVE_SHARE_ADDRESS_MISSING',
            `config ${DRIVE_SHARE_ADDRESS} is not set; it names the address users share Drive folders and files with.`);
    }
    const address = mailboxAddress(raw);
    if (address === null) {
        throw credentialError('DRIVE_SHARE_ADDRESS_INVALID', `config ${DRIVE_SHARE_ADDRESS} is not one email address.`);
    }
    return address;
}

/**
 * The credential for one purpose: a google.auth.JWT signed with the platform key, asking for exactly the
 * purpose's scopes, as the service account itself (no subject). No network call is made here; the token is
 * requested on first use.
 *
 * @param {string} purpose - a WORKSPACE_PURPOSE value
 * @param {object} config - the booted config (Cloud `utils`, or getCloudConfig())
 * @returns {import('google-auth-library').JWT}
 * @throws WORKSPACE_PURPOSE_UNKNOWN; WORKSPACE_ACTING_USER_REMOVED when a third argument is passed;
 *   WORKSPACE_CREDENTIALS_MISSING when GOOGLE_APPLICATION_CREDENTIALS carries no client_email and private_key
 */
export function workspaceAuth(purpose, config, ...rest) {
    if (rest.length > 0) {
        throw credentialError('WORKSPACE_ACTING_USER_REMOVED',
            'workspaceAuth takes (purpose, config) only: domain-wide delegation and acting users are removed; every credential '
            + `acts as the service account itself. Users share Drive with ${DRIVE_SHARE_ADDRESS} (driveShareAddress()).`);
    }
    const { scopes } = grantFor(purpose);
    const key = config?.GOOGLE_APPLICATION_CREDENTIALS;
    if (!key?.client_email || !key?.private_key) {
        throw credentialError('WORKSPACE_CREDENTIALS_MISSING',
            'GOOGLE_APPLICATION_CREDENTIALS holds no service account key (client_email, private_key). '
            + 'Ensure the elevated_credentials_descix secret is loaded.');
    }
    return new google.auth.JWT({
        email: key.client_email,
        key: key.private_key,
        scopes: [...scopes],
    });
}
