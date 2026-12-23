/**
 * THE ONE OWNER OF "which login in wallet.json belongs to which origin".
 *
 * A wallet.json is a map of per-origin CREDENTIAL BLOCKS under `credentials`; each block holds that origin's wallet
 * IDENTITY (address, signature if that login was issued one, community, token, email) and its login:
 *
 *   credentials: { "<normalized origin>": { apiUrl, environment, walletAddress, signature?, communityId, tokenSymbol, email,
 *                                           userId, sessionToken, expiresAt, oauth } }
 *
 * One workspace can be signed in to DEV and PROD at once (`descix --env prod ...` for a deploy from a DEV
 * workspace). No token of one origin is ever sent to another: every reader asks this module for the block of the
 * origin its command RESOLVED (lib/origin.js is the one owner of that), and an origin with no block has no login
 * ("run descix login --env <env>"), never a fallback to another origin's block.
 *
 * OLDER WALLETS ARE NEVER ADOPTED. A wallet file with no `credentials` map is the shape an older CLI writes (the
 * login, its identity and perhaps a stamp at the top level). This CLI does not read a login from it, move it or
 * delete it: it counts as no login for any origin until a 6.x `descix login` writes a block. Adopting an older login
 * would make two CLI versions share one refresh chain, and a refresh token the older one rotated and could not save
 * would be spent when this one presented it, which revokes the chain for both. Login fields found BESIDE a
 * `credentials` map (an older CLI wrote the file again) are ignored the same way and never sent anywhere.
 *
 * The environment NAME comes from `environment-report.js::environmentNameFor` — the one owner of that derivation,
 * shared with the printed env line — so this file holds no second copy of either the origin table or the matching
 * rule; origins are compared by `origin.js::normalizeOrigin`.
 */
// The origin -> env-name derivation used to live in this file. It now has ONE owner, consumed
// here and by the printed env line, because two derivations of one fact is the mirror drift
// this contract exists to end.
import { environmentNameFor } from './environment-report.js';
import { normalizeOrigin } from './origin.js';

/**
 * The environment stamp to persist alongside a freshly obtained credential.
 *
 * @param {string} apiUrl - the origin the credential was actually obtained against
 *                          (i.e. `apiClient.baseUrl` at the moment of the exchange)
 * @returns {{ apiUrl: string, environment: string }} `environment` is the ENV_MAP name whose
 *          url matches (`dev` | `demo` | `prod`), or `'custom'` when the origin is a real one
 *          that simply is not in the map — a self-hosted or port-forwarded gateway.
 *
 * @throws when called with no origin. There is no default: guessing which environment a
 *         credential came from is exactly the misreport this contract exists to end, and every
 *         caller has the origin in hand.
 */
export function walletEnvironmentStamp(apiUrl) {
    if (!apiUrl || String(apiUrl).trim() === '') {
        throw new Error(
            'walletEnvironmentStamp: refusing to stamp a credential with no origin — ' +
            'the environment a wallet was obtained against cannot be guessed.',
        );
    }

    return {
        apiUrl: normalizeOrigin(apiUrl),
        environment: environmentNameFor(apiUrl),
    };
}


/** The wallet field that holds the per-origin blocks. */
export const CREDENTIALS_FIELD = 'credentials';

/** The login in a block: the session, its user and the OAuth chain. */
export const LOGIN_FIELDS = Object.freeze(['userId', 'sessionToken', 'expiresAt', 'oauth']);

/**
 * The wallet IDENTITY a login carries. It is PER ORIGIN: DEV and PROD are different accounts, so each block holds
 * its own address, signature (only if that login was issued one), community and token facts and email. Nothing
 * identity-shaped at the top level of a wallet is authoritative; readers never look there.
 */
export const IDENTITY_FIELDS = Object.freeze(['walletAddress', 'signature', 'communityId', 'tokenSymbol', 'email']);

/** The top-level fields an older CLI's wallet carries besides the identity: the stamp it wrote. */
const FLAT_STAMP_FIELDS = Object.freeze(['apiUrl', 'environment']);

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The key of an origin's block. Throws on an empty origin: there is no default origin. */
export function credentialKey(origin) {
    return walletEnvironmentStamp(origin).apiUrl;
}

function blocksOf(wallet) {
    const blocks = wallet?.[CREDENTIALS_FIELD];
    return isPlainObject(blocks) ? blocks : {};
}

/** The block of `origin` in `wallet`, or null when there is none. */
export function getCredentialBlock(wallet, origin) {
    const block = blocksOf(wallet)[credentialKey(origin)];
    return isPlainObject(block) ? block : null;
}

/** The origins `wallet` holds a login for. */
export function credentialOrigins(wallet) {
    return Object.keys(blocksOf(wallet));
}

/**
 * Write (replace) `origin`'s block in `wallet` — the other origins' blocks are untouched. `fields` are the login's
 * userId / sessionToken / expiresAt / oauth and the identity it carries; the block is stamped with the origin and
 * its environment name. Mutates and returns `wallet`.
 */
export function setCredentialBlock(wallet, origin, fields) {
    const stamp = walletEnvironmentStamp(origin);
    const block = { ...stamp };
    for (const f of [...LOGIN_FIELDS, ...IDENTITY_FIELDS]) if (fields[f] !== undefined && fields[f] !== null) block[f] = fields[f];
    wallet[CREDENTIALS_FIELD] = { ...blocksOf(wallet), [stamp.apiUrl]: block };
    return wallet;
}

/** Merge `patch` into `origin`'s EXISTING block. Throws when there is none: a patch never creates a login. */
export function updateCredentialBlock(wallet, origin, patch) {
    const existing = getCredentialBlock(wallet, origin);
    if (!existing) throw new Error(`updateCredentialBlock: the wallet holds no login for ${credentialKey(origin)}`);
    return setCredentialBlock(wallet, origin, { ...existing, ...patch });
}

/** Remove `origin`'s block (and the `credentials` map when it empties). Returns whether there was one. */
export function removeCredentialBlock(wallet, origin) {
    const key = credentialKey(origin);
    if (!getCredentialBlock(wallet, origin)) return false;
    const rest = { ...blocksOf(wallet) };
    delete rest[key];
    if (Object.keys(rest).length) wallet[CREDENTIALS_FIELD] = rest; else delete wallet[CREDENTIALS_FIELD];
    return true;
}

/** Does the wallet carry a login at the top level (the shape an older CLI writes)? */
export function hasFlatLogin(wallet) {
    return LOGIN_FIELDS.some((f) => wallet?.[f] !== undefined && wallet?.[f] !== null);
}

/** Does the wallet carry anything an older CLI wrote at the top level: a login OR an identity (address, signature, community, token, email)? */
export function hasOlderFields(wallet) {
    return hasFlatLogin(wallet) || IDENTITY_FIELDS.some((f) => wallet?.[f] !== undefined && wallet?.[f] !== null);
}

/** Is there a non-empty `credentials` map (the shape this CLI writes)? */
export function hasCredentialsMap(wallet) {
    return Object.keys(blocksOf(wallet)).length > 0;
}

/**
 * Is this the shape an older CLI wrote: no `credentials` map, and a login or an identity at the top level? Such a
 * wallet holds no login this CLI can use, for any origin.
 */
export function isLegacyWallet(wallet) {
    return !hasCredentialsMap(wallet) && hasOlderFields(wallet);
}

/** Remove the top-level login, stamp and identity fields (a 6.x login being written supersedes them). Mutates and returns `wallet`. */
export function stripFlatLogin(wallet) {
    for (const f of [...LOGIN_FIELDS, ...IDENTITY_FIELDS, ...FLAT_STAMP_FIELDS, 'API_KEY']) delete wallet[f];
    return wallet;
}

/**
 * The command that creates a login for `origin`, spelled as the CLI accepts it: `--env <name>` for a named
 * environment, `--api-url <origin>` for any other.
 */
export function loginCommandFor(origin) {
    const { apiUrl, environment } = walletEnvironmentStamp(origin);
    return environment === 'custom' ? `descix login --api-url ${apiUrl}` : `descix login --env ${environment}`;
}

/** An address as the CLI shows it (status, login): the first 10 characters and the last 6. The one place that shortens. */
export function shortAddress(address) {
    return `${address.substring(0, 10)}...${address.slice(-6)}`;
}
