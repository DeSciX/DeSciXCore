/**
 * @descix/cloud-core/service-principal
 *
 * THE one owner of "a service calls the platform's /apifront AS ITSELF": the Google OIDC ID token
 * its runtime service account mints, and the call that carries it. No user session, no wallet, no
 * access_token, no user_id: the identity is the token.
 *
 * Two consumers, one path:
 *   - createServiceBootstrap().register() (../service-bootstrap) calls register_service through
 *     createServicePrincipalClient, so boot registration and an app's own record calls mint and
 *     send the identity the same way.
 *   - an app's hosted service calls the commands the platform admits its own service account for
 *     (the eight app-record commands, for its own app) through the same client.
 *
 * THE AUDIENCE IS THE URL. `coreApiUrl` is the env's apifront URL, the value services already
 * carry as CORE_API_URL (e.g. 'https://descix.net/apifront'). The token is minted for exactly that
 * URL and the command is POSTed to exactly that URL; the platform verifies the audience against its
 * own origin + '/apifront'. There is no second derivation of the audience anywhere in this package.
 *
 * OFF THE PLATFORM there is no service identity. On Cloud Run the metadata server mints the
 * token for the service's runtime account with no setup. Under a developer's own Application
 * Default Credentials (user credentials, `descix serve` on a laptop) Google refuses to mint an ID
 * token, and this module FAILS LOUD with SERVICE_IDENTITY_UNAVAILABLE. There is no wallet or
 * session fallback: a call that ran as a different identity would read and write as someone else.
 */

import { GoogleAuth } from 'google-auth-library';

/** The path the apifront command route is served at on the platform origin. */
export const APIFRONT_PATH = '/apifront';

/** Client-side refusal codes (the server's own codes arrive on ServicePrincipalCallError.code). */
export const SERVICE_PRINCIPAL_CLIENT_CODES = Object.freeze({
    /** No Google ID token could be minted here (not on the platform's runtime, or ADC cannot mint). */
    IDENTITY_UNAVAILABLE: 'SERVICE_IDENTITY_UNAVAILABLE',
    /** `coreApiUrl` is missing or is not an absolute '.../apifront' URL. */
    API_URL_INVALID: 'SERVICE_PRINCIPAL_API_URL_INVALID',
    /** The platform answered something that is not JSON. */
    NON_JSON_REPLY: 'SERVICE_PRINCIPAL_NON_JSON_REPLY',
    /** The platform answered with a redirect; redirects are never followed (the token is for one URL). */
    REDIRECT_REFUSED: 'SERVICE_PRINCIPAL_REDIRECT_REFUSED',
    /** The request never got a complete reply: the platform could not be reached, or the connection broke. */
    TRANSPORT_FAILED: 'SERVICE_PRINCIPAL_TRANSPORT_FAILED',
    /** No complete reply within the client's time budget; the request was aborted. */
    CALL_TIMEOUT: 'SERVICE_PRINCIPAL_CALL_TIMEOUT',
    /** `params` carried a field that is never the caller's to send on this path. */
    PARAM_REFUSED: 'SERVICE_PRINCIPAL_PARAM_REFUSED',
});

/**
 * The time budget of one call, whole request to last byte, unless the client is built with its own
 * `timeoutMs`. 30 seconds is above what an app-record command takes on the platform; a service whose
 * commands take longer passes a larger `timeoutMs`.
 */
export const SERVICE_PRINCIPAL_CALL_TIMEOUT_MS = 30000;

/**
 * Fields a service never sends in `params` on this path: the identity is the token, and the platform
 * stamps the service account itself. Sending one is refused by name before anything is sent.
 */
export const SERVICE_PRINCIPAL_REFUSED_PARAMS = Object.freeze(['user_id', 'access_token', 'service_account']);

/** Hosts a local run may name over http as well as https (a local platform backend). */
const LOCAL_HOSTS = Object.freeze(['localhost', '127.0.0.1']);

/**
 * A command the platform refused (or answered unreadably). Branch on `code`:
 *   - the server's own code when it sent one (RECORDS_SERVICE_ONLY, APP_PRINCIPAL_APP_MISMATCH,
 *     SERVICE_PRINCIPAL_TYPED_TABLE, PERMISSION_DENIED, ...);
 *   - SERVICE_PRINCIPAL_NON_JSON_REPLY when the reply was not JSON;
 *   - null when the server refused without a code.
 * `message` is the server's own message when it sent one.
 */
export class ServicePrincipalCallError extends Error {
    /**
     * @param {{command: string, code: string|null, message: string, httpStatus: number, data?: *}} f
     */
    constructor({ command, code, message, httpStatus, data }) {
        super(message);
        this.name = 'ServicePrincipalCallError';
        this.command = command;
        this.code = code;
        this.httpStatus = httpStatus;
        this.data = data;
    }
}

/**
 * The call never got a complete reply. `code` is SERVICE_PRINCIPAL_TRANSPORT_FAILED (unreachable, connection
 * broken) or SERVICE_PRINCIPAL_CALL_TIMEOUT; `origin` names where it was going; `cause` is the underlying error.
 * Whether the platform acted on a write that timed out is unknown.
 */
export class ServicePrincipalTransportError extends Error {
    constructor({ command, code, origin, message, cause }) {
        super(message, { cause });
        this.name = 'ServicePrincipalTransportError';
        this.command = command;
        this.code = code;
        this.origin = origin;
    }
}

/** The service identity could not be minted, `coreApiUrl` is unusable, or `params` carried a refused field. */
export class ServicePrincipalConfigError extends Error {
    constructor(code, message, { cause } = {}) {
        super(message, cause ? { cause } : undefined);
        this.name = 'ServicePrincipalConfigError';
        this.code = code;
    }
}

/**
 * Read the Authorization value out of whatever shape google-auth-library handed back.
 *
 * google-auth-library v10 returns a WHATWG `Headers` INSTANCE from `getRequestHeaders()` where v9
 * returned a plain object. A `Headers` instance has no enumerable own properties, so
 * `Object.assign({}, minted)` copies NOTHING — a service once POSTed with no Authorization header at
 * all while logging success, across five deployed revisions. Read by SHAPE (does it have `get`?),
 * never by version number; refuse an unusable result rather than return a header that authenticates
 * nothing.
 *
 * @param {Headers|Object} minted — the value returned by `client.getRequestHeaders()`
 * @returns {string} the Authorization header value
 * @throws {Error} when no Authorization value can be read, naming the shape that was seen
 */
export function authorizationFrom(minted) {
    const authorization = typeof minted?.get === 'function'
        ? minted.get('authorization')
        : (minted?.Authorization || minted?.authorization);
    if (!authorization) {
        const shape = typeof minted?.get === 'function'
            ? 'a Headers instance'
            : `a ${minted === null ? 'null' : typeof minted}`;
        throw new Error(
            `minted identity headers carried no Authorization value (saw ${shape}; ` +
            'google-auth-library shape change?)'
        );
    }
    return authorization;
}

/**
 * Build a minter of `{ Authorization: 'Bearer <id_token>' }` for an audience URL, from Application
 * Default Credentials. The one implementation behind mintServiceIdentityHeaders and every
 * createServicePrincipalClient.
 *
 * `reuseClients: true` (what each createServicePrincipalClient uses) keeps one google-auth-library
 * IdTokenClient per audience for the life of the minter. That client holds the token and fetches a
 * new one when the held one is within its eager-refresh window of expiry (google-auth-library's
 * default: 5 minutes), so a service calling many times mints once per token lifetime, not per call.
 * A failed client creation is never kept: the next call tries again and fails loud again.
 * `reuseClients: false` asks ADC afresh on every call (mintServiceIdentityHeaders).
 *
 * @param {{reuseClients: boolean, googleAuth?: {getIdTokenClient: Function}}} options — `googleAuth`
 *   is injectable for tests; otherwise one GoogleAuth is created on first use
 * @returns {(audienceUrl: string) => Promise<{Authorization: string}>}
 */
export function createIdentityHeaderMinter({ reuseClients, googleAuth } = {}) {
    if (typeof reuseClients !== 'boolean') {
        throw new TypeError(`createIdentityHeaderMinter: reuseClients must be true or false (got ${JSON.stringify(reuseClients ?? null)}).`);
    }
    const clients = new Map();
    let auth = googleAuth || null;
    const authFor = () => (reuseClients ? (auth = auth || new GoogleAuth()) : (googleAuth || new GoogleAuth()));
    return async function mint(audienceUrl) {
        let pending = reuseClients ? clients.get(audienceUrl) : undefined;
        if (!pending) {
            pending = authFor().getIdTokenClient(audienceUrl);
            if (reuseClients) {
                clients.set(audienceUrl, pending);
                pending.catch(() => clients.delete(audienceUrl));
            }
        }
        const client = await pending;
        return { Authorization: authorizationFrom(await client.getRequestHeaders()) };
    };
}

/**
 * Mint an `Authorization: Bearer <id_token>` header for `audienceUrl` from Application Default
 * Credentials, asking ADC afresh on each call. On Cloud Run this mints for the runtime service
 * account off the metadata server with zero setup. Under local developer ADC (user credentials)
 * ID-token minting is unsupported and this REJECTS.
 *
 * The audience MUST be the exact URL the token authorizes, not a wildcard or an origin.
 *
 * @param {string} audienceUrl
 * @returns {Promise<{Authorization: string}>} PLAIN-OBJECT headers, safe to spread.
 */
export const mintServiceIdentityHeaders = createIdentityHeaderMinter({ reuseClients: false });

/**
 * Refuse a `coreApiUrl` that cannot be the platform's apifront URL, and return its normalized form, which
 * is both where commands are POSTed and the audience the token is minted for.
 *
 * The audience the platform accepts is its origin + '/apifront' exactly, so the input must already BE its
 * own normalized form: a mixed-case host, a default port written out, a trailing slash, a query, a fragment
 * or surrounding characters would mint a token for a different string. https only, except `localhost` and
 * `127.0.0.1`, which a local run may name over http or https. A URL carrying a user name or password is
 * refused.
 * @param {*} coreApiUrl
 * @returns {string} the normalized URL (equal to the input)
 */
function requireApifrontUrl(coreApiUrl) {
    const refuse = (why) => new ServicePrincipalConfigError(
        SERVICE_PRINCIPAL_CLIENT_CODES.API_URL_INVALID,
        `createServicePrincipalClient: coreApiUrl ${why}. It must be the platform's apifront URL for this ` +
        `environment, exactly '<platform origin>${APIFRONT_PATH}' (for example 'https://descix.net${APIFRONT_PATH}'), ` +
        'taken from platform config (CORE_API_URL), never from request input; it is both where commands are ' +
        'POSTed and the audience the identity token is minted for. There is no default.'
    );
    if (typeof coreApiUrl !== 'string' || !coreApiUrl) throw refuse(`is required (got ${JSON.stringify(coreApiUrl ?? null)})`);
    let url;
    try {
        url = new URL(coreApiUrl);
    } catch {
        throw refuse(`is not an absolute URL (got ${JSON.stringify(coreApiUrl)})`);
    }
    const local = LOCAL_HOSTS.includes(url.hostname);
    if (!(url.protocol === 'https:' || (local && url.protocol === 'http:'))) {
        throw refuse(`must use https (http only for ${LOCAL_HOSTS.join(' or ')}) (got ${JSON.stringify(coreApiUrl)})`);
    }
    if (url.username || url.password) throw refuse('must not carry a user name or password');
    if (url.pathname !== APIFRONT_PATH || url.search || url.hash) {
        throw refuse(`must end in '${APIFRONT_PATH}' with no trailing slash, query or fragment (got ${JSON.stringify(coreApiUrl)})`);
    }
    const normalized = url.href;
    if (normalized !== coreApiUrl) {
        throw refuse(`is not in normalized form (got ${JSON.stringify(coreApiUrl)}, normalized ${JSON.stringify(normalized)}; ` +
            'a mixed-case host, a default port or surrounding characters change the token audience)');
    }
    return normalized;
}

/** The server's message as text, whatever shape it arrived in. */
function messageText(m) {
    if (typeof m === 'string') return m;
    if (m == null) return '';
    try {
        return JSON.stringify(m);
    } catch {
        return String(m);
    }
}

/**
 * A client that calls the platform's /apifront AS THIS SERVICE: every request carries only the
 * service's Google ID token (audience = coreApiUrl) and the body `{command, params}`. No user_id,
 * access_token, wallet address or signature is ever sent.
 *
 * @param {Object} options
 * @param {string} options.coreApiUrl  REQUIRED, no default: the env's apifront URL
 *                                     (e.g. 'https://descix.net/apifront', i.e. CORE_API_URL).
 * @param {number} [options.timeoutMs=SERVICE_PRINCIPAL_CALL_TIMEOUT_MS] Budget of one call, request to last
 *                                     byte; a positive integer of milliseconds.
 * @param {Function} [options.fetchImpl=fetch]                                Injectable for tests.
 * @param {Function} [options.identityHeaderProvider] Injectable for tests. Default: this client's own
 *                                     createIdentityHeaderMinter({ reuseClients: true }), which keeps
 *                                     the token until shortly before it expires.
 * @returns {{ coreApiUrl: string, invoke: (command: string, params?: Object) => Promise<*> }}
 *   `invoke` resolves with the reply's `message` (the command's result) on status OK, and rejects:
 *   - ServicePrincipalCallError on a refusal or an unreadable reply (code, message, httpStatus);
 *     A redirect is never followed: it rejects with SERVICE_PRINCIPAL_REDIRECT_REFUSED;
 *   - ServicePrincipalTransportError SERVICE_PRINCIPAL_TRANSPORT_FAILED / SERVICE_PRINCIPAL_CALL_TIMEOUT when
 *     no complete reply arrived (it names the origin and carries the cause);
 *   - ServicePrincipalConfigError SERVICE_IDENTITY_UNAVAILABLE when no identity can be minted here, and
 *     SERVICE_PRINCIPAL_PARAM_REFUSED when params carry user_id, access_token or service_account.
 * @throws {ServicePrincipalConfigError} SERVICE_PRINCIPAL_API_URL_INVALID on a missing or malformed coreApiUrl
 */
export function createServicePrincipalClient(options = {}) {
    const {
        coreApiUrl,
        fetchImpl = fetch,
        identityHeaderProvider = createIdentityHeaderMinter({ reuseClients: true }),
        timeoutMs = SERVICE_PRINCIPAL_CALL_TIMEOUT_MS,
    } = options;
    const url = requireApifrontUrl(coreApiUrl);
    const origin = new URL(url).origin;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
        throw new TypeError(`createServicePrincipalClient: timeoutMs must be a positive integer of milliseconds (got ${JSON.stringify(timeoutMs)}).`);
    }

    async function identityHeaders() {
        try {
            const headers = await identityHeaderProvider(url);
            if (typeof headers?.Authorization !== 'string' || !headers.Authorization.startsWith('Bearer ')) {
                throw new Error('the identity provider returned no Bearer Authorization value');
            }
            return headers;
        } catch (err) {
            throw new ServicePrincipalConfigError(
                SERVICE_PRINCIPAL_CLIENT_CODES.IDENTITY_UNAVAILABLE,
                `no service identity: a Google ID token for audience ${url} could not be minted here ` +
                `(${err?.message || err}). The token is minted for the runtime service account of the deployed ` +
                'service (Cloud Run metadata server); a developer machine running `descix serve` has no such ' +
                'identity, and there is no wallet or user-session fallback. Exercise these calls from the ' +
                'deployed service; in unit tests inject identityHeaderProvider.',
                { cause: err }
            );
        }
    }

    /**
     * Call one platform command as this service.
     * @param {string} command
     * @param {Object} [params={}]
     * @returns {Promise<*>} the reply's `message`
     */
    async function invoke(command, params = {}) {
        if (typeof command !== 'string' || !command) {
            throw new TypeError(`servicePrincipalClient.invoke: command must be a non-empty string (got ${JSON.stringify(command ?? null)}).`);
        }
        if (params === null || typeof params !== 'object' || Array.isArray(params)) {
            throw new TypeError(`servicePrincipalClient.invoke('${command}'): params must be an object.`);
        }
        const refused = SERVICE_PRINCIPAL_REFUSED_PARAMS.filter((f) => Object.hasOwn(params, f));
        if (refused.length > 0) {
            throw new ServicePrincipalConfigError(
                SERVICE_PRINCIPAL_CLIENT_CODES.PARAM_REFUSED,
                `servicePrincipalClient.invoke('${command}'): params carry ${refused.join(', ')}, which a service never ` +
                'sends on this path: the identity is the service account\'s token, and the platform derives the caller ' +
                'from it. Nothing was sent.'
            );
        }
        const auth = await identityHeaders();

        // One budget covers the whole call, request to last byte (the body read included).
        const controller = new AbortController();
        let timedOut = false;
        const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
        const transportError = (err) => {
            const cause = err?.cause;
            const detail = cause ? ` (${[cause.code, cause.message].filter(Boolean).join(': ')})` : '';
            return timedOut
                ? new ServicePrincipalTransportError({
                    command, origin, cause: err, code: SERVICE_PRINCIPAL_CLIENT_CODES.CALL_TIMEOUT,
                    message: `${command}: no complete reply from ${origin} within ${timeoutMs} ms; the request was aborted ` +
                        '(whether a write took effect is unknown)',
                })
                : new ServicePrincipalTransportError({
                    command, origin, cause: err, code: SERVICE_PRINCIPAL_CLIENT_CODES.TRANSPORT_FAILED,
                    message: `${err?.message || err}${detail} — ${command} got no reply from ${origin}`,
                });
        };

        let response;
        let body;
        try {
            try {
                response = await fetchImpl(url, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', Authorization: auth.Authorization },
                    body: JSON.stringify({ command, params }),
                    redirect: 'manual',
                    signal: controller.signal,
                });
            } catch (err) {
                throw transportError(err);
            }

            if (response.status >= 300 && response.status < 400) {
                throw new ServicePrincipalCallError({
                    command,
                    code: SERVICE_PRINCIPAL_CLIENT_CODES.REDIRECT_REFUSED,
                    httpStatus: response.status,
                    message: `${command}: ${origin} answered a redirect (HTTP ${response.status}); redirects are not followed, ` +
                        'because the identity token is minted for one URL. coreApiUrl must be the apifront URL itself.',
                });
            }

            try {
                body = await response.json();
            } catch (parseErr) {
                if (timedOut) throw transportError(parseErr);
                throw new ServicePrincipalCallError({
                    command,
                    code: SERVICE_PRINCIPAL_CLIENT_CODES.NON_JSON_REPLY,
                    httpStatus: response.status,
                    message: `${command} returned a non-JSON response (HTTP ${response.status}): ${parseErr.message}`,
                });
            }
        } finally {
            clearTimeout(timer);
        }

        if (body?.status !== 'OK') {
            const text = messageText(body?.message);
            throw new ServicePrincipalCallError({
                command,
                code: typeof body?.code === 'string' && body.code ? body.code : null,
                httpStatus: response.status,
                message: text || `${command} failed (HTTP ${response.status})`,
                data: body?.data,
            });
        }
        return body.message;
    }

    return { coreApiUrl: url, invoke };
}
