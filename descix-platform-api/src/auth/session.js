/**
 * @descix/platform-api - Session Management
 *
 * Creates and manages user sessions in Firestore.
 * Shared between Cloud and Powch microservices.
 */

import crypto from 'crypto';
import { UserSession, UserSessionStoreError, USER_SESSION_KIND, hashSessionToken, appEpochOf, AuthProvider } from '@descix/cloud-core';
import { assertValidAppId } from '@descix/cloud-core/naming';

/**
 * Create a unified user session for any authentication provider. This mints a ROOT session.
 *
 * @param {string} userId - DeSciX user ID (descix_*)
 * @param {string} provider - Provider type (AuthProvider.DISCORD, AuthProvider.GOOGLE, AuthProvider.DESCIX, etc.)
 * @param {number} expiresInSeconds - Session expiration in seconds (default: 86400 = 24 hours)
 * @param {{ minted_host: string|null, scope?: string, ceiling?: string, issued_from?: { provider: string, client_id?: string, chain_id?: string } }} opts
 *        minted_host (required): the exact origin the session is issued to (e.g. 'https://descix.net'), or an
 *        explicit null when no browser page receives it (a CLI, an MCP client, a server); a session for a host page
 *        is minted by mintHostSession. scope: the session's scope (default: the provider, as always); ceiling: the
 *        write ceiling the session and every app session derived from it may never exceed (e.g. an MCP scope;
 *        default none); issued_from: how the session came to be (a token exchange records its client and chain
 *        here so it can be revoked). An unknown key is refused.
 * @returns {Promise<string>} Session token
 * @throws {TypeError} an unknown option, or the minted_host option is missing (undefined)
 * @throws {UserSessionShapeError} minted_host is neither an exact origin nor null (field 'minted_host')
 * @throws {UserSessionStoreError} when the session document was not written (the token would be dead)
 */
export async function createUserSession(userId, provider, expiresInSeconds = 86400, opts = {}) {
    const known = ['minted_host', 'scope', 'ceiling', 'issued_from'];
    const unknown = Object.keys(opts || {}).filter((k) => !known.includes(k));
    if (unknown.length) {
        throw new TypeError(`createUserSession: unknown option(s) ${unknown.join(', ')}; the options are ${known.join(', ')}`);
    }
    if (opts?.minted_host === undefined) {
        throw new TypeError('createUserSession: the minted_host option is missing; pass the exact origin the session is issued to, or null when no browser page receives it');
    }
    const sessionToken = crypto.randomUUID();
    const session = new UserSession(
        provider,
        sessionToken,
        null,                    // refresh_token
        expiresInSeconds,
        opts?.scope ?? provider, // scope
        'Bearer',
        null,                    // id_token
        userId,
        null,                    // create_datetime: now
        { kind: USER_SESSION_KIND.ROOT, ceiling: opts?.ceiling, issued_from: opts?.issued_from, minted_host: opts.minted_host }
    );
    if (!(await UserSession.to_firestore(session))) {
        // to_firestore reports a failed write as false (the helper logs it by digest): a token that was never stored must not be handed out
        throw new UserSessionStoreError('session write', null);
    }
    return sessionToken;
}

/**
 * Mint the session a host page receives: a root session stamped with that host's exact origin, provider powch
 * (Powch is its one caller). The only function that mints a session for a host; a host never receives a copy
 * of another origin's session.
 *
 * @param {string} userId - DeSciX user ID
 * @param {string} hostOrigin - the exact origin of the page that receives the session (e.g. a postMessage
 *        event.origin): scheme and host, optional port, no path
 * @param {number} lifetime - the session's lifetime in whole seconds (>= 1)
 * @returns {Promise<string>} Session token
 * @throws {TypeError} hostOrigin is not a string, or lifetime is not an integer >= 1
 * @throws {UserSessionShapeError} hostOrigin is not an exact origin (field 'minted_host')
 * @throws {UserSessionStoreError} when the session document was not written
 */
export async function mintHostSession(userId, hostOrigin, lifetime) {
    if (typeof hostOrigin !== 'string') {
        throw new TypeError(`mintHostSession: hostOrigin must be the exact origin of the receiving page (a string); got ${hostOrigin === null ? 'null' : typeof hostOrigin}`);
    }
    if (!Number.isInteger(lifetime) || lifetime < 1) {
        throw new TypeError(`mintHostSession: lifetime must be an integer number of seconds >= 1; got ${String(lifetime)}`);
    }
    return createUserSession(userId, AuthProvider.POWCH, lifetime, { minted_host: hostOrigin });
}

/** Why deriveAppSession / revokeAppSession refused. Each is the `code` of an AppSessionError. */
export const AppSessionRefusal = Object.freeze({
    /** What was passed is not a root UserSession (an app session can never derive another). */
    NOT_A_ROOT_SESSION: 'NOT_A_ROOT_SESSION',
    /** The root is expired, gone from the store, or has under one second left. */
    ROOT_NOT_LIVE: 'ROOT_NOT_LIVE',
    /** The root carries no expiry, so an app session's lifetime cannot be bounded by it. */
    ROOT_HAS_NO_EXPIRY: 'ROOT_HAS_NO_EXPIRY',
    /** appId is not a registry app id (naming.assertValidAppId). */
    APP_ID_INVALID: 'APP_ID_INVALID',
    /** The store holds something under the derived token that is not this (root, app) pair's app session. */
    APP_SESSION_CONFLICT: 'APP_SESSION_CONFLICT',
    /** The session store could not be read or written for the operation (the message never names a document). */
    APP_SESSION_STORE_FAILED: 'APP_SESSION_STORE_FAILED',
    /** The root already holds MAX_APP_SESSIONS_PER_ROOT app sessions. */
    APP_SESSION_LIMIT: 'APP_SESSION_LIMIT',
});

/** How many app sessions one root may hold: the bound on a user's app-session documents is (their roots) x this. */
export const MAX_APP_SESSIONS_PER_ROOT = 32;

/** How many of a user's app sessions for one app revokeAppSession(userId, app) handles per call (`remaining` says when more are left). */
export const REVOKE_USER_SCAN_LIMIT = MAX_APP_SESSIONS_PER_ROOT * 16;

export class AppSessionError extends Error {
    constructor(code, message, options) {
        super(`${code}: ${message}`, options);
        this.name = 'AppSessionError';
        this.code = code;
        if (code === AppSessionRefusal.APP_SESSION_STORE_FAILED) this.statusCode = 503; // the store failed: retryable, never a 4xx
    }
}

/** A session-store failure as an AppSessionError: the store error's own message (it names no document), no cause. */
function storeFailure(e) {
    if (e instanceof UserSessionStoreError) return new AppSessionError(AppSessionRefusal.APP_SESSION_STORE_FAILED, e.message);
    throw e;
}

function checkAppId(appId) {
    try {
        assertValidAppId(appId);
    } catch (e) {
        throw new AppSessionError(AppSessionRefusal.APP_ID_INVALID, e.message, { cause: e });
    }
}

function checkRoot(rootSession) {
    if (!(rootSession instanceof UserSession) || rootSession.kind !== USER_SESSION_KIND.ROOT) {
        throw new AppSessionError(AppSessionRefusal.NOT_A_ROOT_SESSION,
            `a root UserSession is required (got ${rootSession instanceof UserSession ? `a ${rootSession.kind} session` : typeof rootSession})`);
    }
}

/**
 * The app session's token: sha256 over the root token, the app id and the pair's epoch, under a fixed label.
 * Deterministic, so the (root, app, epoch) triple has exactly one possible app-session document: two
 * simultaneous derivations write the same id and the second `create` loses (no duplicates, nothing to
 * reconcile). It cannot be computed from the stored `parent` (a digest of the root token), so a reader of the
 * session store cannot mint or recover it from there. The root token is never stored on, or recoverable from,
 * the app session. Revoking the pair raises the epoch: the old token is never derived again.
 */
function appSessionToken(rootToken, appId, epoch) {
    return crypto.createHash('sha256').update(`descix-app-session-v2\0${rootToken}\0${appId}\0${epoch}`).digest('hex');
}

function assertSameAppSession(found, { token, appId, parent, userId, epoch }) {
    if (found.kind !== USER_SESSION_KIND.APP || found.app_id !== appId || found.parent !== parent
        || found.user_id !== userId || found.access_token !== token || found.app_epoch !== epoch) {
        throw new AppSessionError(AppSessionRefusal.APP_SESSION_CONFLICT,
            `the session stored for app ${appId} under the derived token is not that (root, app) pair's app session`);
    }
}

/**
 * Derive (or reuse) the app session of `appId` from a live ROOT session. The session owner's only app-session
 * mint: nobody else writes a session with kind 'app'.
 *
 *   - reuse: a live app session for (root, appId) is returned as stored (`created` false);
 *   - mint: otherwise one is written whose lifetime is the root's remaining whole seconds, so it never
 *     outlives its root (and is_authenticated also ends it the moment the root is gone or expired); it
 *     carries the root's `ceiling` and `issued_from`, so an app session can never exceed its root's ceiling;
 *   - never from an app session, an expired or vanished root, or a root with no expiry;
 *   - concurrent calls for one (root, appId) converge on one document (see appSessionToken);
 *   - a root holds at most MAX_APP_SESSIONS_PER_ROOT app sessions.
 *
 * `appId` is the registry's canonical id (naming.assertValidAppId refuses anything else; nothing is normalized).
 * The root must be the one is_authenticated returned for this request: its `app_epochs` are the revocations
 * this call honours (a revoke that lands in between yields an app session that is_authenticated refuses once,
 * and the next derivation reads the new epoch).
 *
 * Reads: a reuse is 1; a mint is 1 + 1 (count under the root) + 1 write (root index) + 1 write (create).
 *
 * @param {UserSession} rootSession  the root session is_authenticated returned for this request
 * @param {string} appId
 * @returns {Promise<{ session: UserSession, created: boolean }>}  session.access_token is the app session's token
 * @throws {AppSessionError} code: one of AppSessionRefusal
 */
export async function deriveAppSession(rootSession, appId) {
    checkRoot(rootSession);
    checkAppId(appId);
    const now = new Date();
    const rootExpiry = UserSession.expires_at(rootSession);
    if (rootExpiry === null) {
        throw new AppSessionError(AppSessionRefusal.ROOT_HAS_NO_EXPIRY,
            'the root session carries no expiry, so an app session cannot be bounded by it');
    }
    const lifetime = Math.floor((rootExpiry.getTime() - now.getTime()) / 1000);
    if (lifetime < 1) {
        throw new AppSessionError(AppSessionRefusal.ROOT_NOT_LIVE, 'the root session is expired or has under one second left');
    }

    const parent = hashSessionToken(rootSession.access_token);
    const epoch = appEpochOf(rootSession, appId);
    const token = appSessionToken(rootSession.access_token, appId, epoch);
    const userId = rootSession.user_id;
    const expected = { token, appId, parent, userId, epoch };

    const existing = await UserSession.from_firestore(userId, token);
    if (existing) return { session: settleExisting(existing, expected, now), created: false };

    try {
        const held = await UserSession.app_sessions_of_root(userId, parent, MAX_APP_SESSIONS_PER_ROOT);
        if (held.length >= MAX_APP_SESSIONS_PER_ROOT) {
            throw new AppSessionError(AppSessionRefusal.APP_SESSION_LIMIT, `the root session already holds ${MAX_APP_SESSIONS_PER_ROOT} app sessions`);
        }
        // The root must be findable by `parent` before any app session names it; a false here means the root
        // document is gone (the index write never re-creates it).
        if (!(await UserSession.index_root(rootSession))) {
            throw new AppSessionError(AppSessionRefusal.ROOT_NOT_LIVE, 'the root session is no longer in the store');
        }
    } catch (e) {
        if (e instanceof AppSessionError) throw e;
        throw storeFailure(e);
    }

    const minted = new UserSession(
        rootSession.provider, token, null, lifetime, `app:${appId}`, 'Bearer', null, userId, now,
        {
            kind: USER_SESSION_KIND.APP, app_id: appId, parent, app_epoch: epoch,
            issued_from: rootSession.issued_from ?? { provider: rootSession.provider },
            ceiling: rootSession.ceiling,
            minted_host: null, // an app session goes to the app's own code, never to the page its root was issued to
        }
    );
    let created;
    try {
        created = await UserSession.create_new_in_firestore(minted);
    } catch (e) {
        throw storeFailure(e);
    }
    if (created) return { session: minted, created: true };

    // Lost the race: the winner's document is the one app session of this triple.
    const winner = await UserSession.from_firestore(userId, token);
    if (!winner) {
        throw new AppSessionError(AppSessionRefusal.APP_SESSION_STORE_FAILED, 'the app session exists but could not be read back');
    }
    return { session: settleExisting(winner, expected, now), created: false };
}

function settleExisting(found, expected, now) {
    assertSameAppSession(found, expected);
    if (UserSession.is_expired(found, now)) {
        // Its lifetime was clamped to the root's, so this is the last moment of the root: not live enough to derive from.
        throw new AppSessionError(AppSessionRefusal.ROOT_NOT_LIVE, 'the app session of this root has already ended with it');
    }
    return found;
}

/**
 * Revoke app sessions so that the revoked token can never be valid again (the epoch of the (root, app) pair is
 * raised on the root; the old token is no longer derivable and is_authenticated refuses it even if its
 * document is rewritten). The next derivation for that pair mints a NEW session under the new epoch (rotation only):
 * blocking an app is the entitlement gate's job (revoke_app_access flips access and the gate refuses before any derivation).
 *
 *   - `target` a live ROOT UserSession: revokes that root's session for `appId`;
 *   - `target` a user id string: revokes the app session of `appId` under EVERY root of that user
 *     (what an admin revoking a user's access to an app needs; revoke_app_access can call this).
 *
 * Reads/writes: root form 1 transaction (1 read, 1 write) + 1 delete; user form 1 query, then per app session
 * found 1 parent lookup + that transaction + 1 delete.
 *
 * @param {UserSession|string} target
 * @param {string} appId
 * @returns {Promise<{ revoked: number, remaining: boolean }>}  how many (root, app) pairs were revoked; `remaining` is true when
 *          the user form hit REVOKE_USER_SCAN_LIMIT and more app sessions are left (call it again)
 * @throws {AppSessionError}  carries `.revoked`, the pairs already revoked when it failed
 */
export async function revokeAppSession(target, appId) {
    checkAppId(appId);
    let revoked = 0;
    try {
        if (typeof target === 'string') {
            if (!target) throw new AppSessionError(AppSessionRefusal.NOT_A_ROOT_SESSION, 'a root UserSession or a user id is required');
            const found = await UserSession.app_sessions_of_app(target, appId, REVOKE_USER_SCAN_LIMIT);
            for (const app of found) {
                if (app.kind !== USER_SESSION_KIND.APP) continue;
                const root = await UserSession.find_root_by_digest(target, app.parent);
                if (root) {
                    if (await UserSession.rotate_app_epoch(root, appId)) revoked += 1;
                }
                await UserSession.delete_from_firestore(target, app.access_token);
            }
            return { revoked, remaining: found.length >= REVOKE_USER_SCAN_LIMIT };
        }
        checkRoot(target);
        const rotated = await UserSession.rotate_app_epoch(target, appId);
        if (!rotated) throw new AppSessionError(AppSessionRefusal.ROOT_NOT_LIVE, 'the root session is no longer in the store');
        await UserSession.delete_from_firestore(target.user_id, appSessionToken(target.access_token, appId, rotated.previous));
        return { revoked: 1, remaining: false };
    } catch (e) {
        let err = e;
        if (!(e instanceof AppSessionError)) {
            try { err = storeFailure(e); } catch (x) { err = x; } // a store error becomes typed; anything else stays what it is
        }
        if (err && typeof err === 'object') err.revoked = revoked; // the pairs already revoked when it failed: partial work is never hidden
        throw err;
    }
}
