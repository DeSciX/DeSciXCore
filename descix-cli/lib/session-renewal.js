/**
 * Session renewal: how the CLI keeps a platform session alive from its OAuth chain, with no browser and no
 * wallet signature. THE ONE OWNER of this state machine: the api-client, the stdio MCP server and every
 * command call it; none of them holds a second copy.
 *
 * WHAT A SESSION IS HERE. /apifront authenticates a SESSION (the OAuth access token's audience is /mcp, not
 * /apifront). The CLI holds a device-login session (24 h) and an OAuth chain (a one-hour access JWT and a
 * rotating refresh token) in wallet.json. When the platform refuses the session (HTTP 401 with its own
 * AUTH_FAILED status), or the session's stored `expires_at` is near, the chain is exchanged for a fresh
 * session: the guest command `exchange_oauth_for_session { oauth_access_token }`.
 *
 * THE STATE MACHINE (renew)
 *   under the wallet lock, re-read wallet.json (another process may have renewed already: adopt its session);
 *   take THIS origin's credential block (wallet-environment.js: one login per origin, never another origin's), and
 *   check the wallet can be written, BEFORE any token is spent;
 *   (a) refresh the OAuth access token only when it has too little life left for a useful session (the session
 *       the platform mints lasts as long as the access token's remaining life, so the token must outlive the
 *       renewal margin plus a buffer or every request would renew again). The refresh token ROTATES: the
 *       rotated pair is persisted atomically before anything else;
 *   (b) exchange the access token for a session;
 *   (c) persist session_token / user_id / the SERVER's expires_at;
 *   the caller then retries its original request once.
 *
 *   exchange refusal                                         does
 *   OAUTH_TOKEN_REQUIRED / OAUTH_TOKEN_INVALID               refresh once (if not just refreshed), exchange once more;
 *                                                            still refused: the chain is dead
 *   OAUTH_GRANT_INACTIVE / OAUTH_GRANT_NOT_EXCHANGEABLE /
 *     OAUTH_SCOPE_NOT_EXCHANGEABLE                           the chain is dead
 *   OAUTH_EXCHANGE_UNAVAILABLE / HTTP 503 / 429              back off (Retry-After) and retry, 3 tries, then fail:
 *                                                            NEVER a login
 *   "Invalid command: exchange_oauth_for_session"            RENEWAL_UNSUPPORTED: this platform does not have the
 *                                                            exchange yet; credentials kept, run `descix login`
 *   CREDENTIAL_NOT_ACCEPTED                                  a CLI defect: fail loud, never retried
 *   a dead chain                                             LOGIN_REQUIRED naming `descix login` and why. The CLI
 *                                                            never opens a browser by itself: interactive and
 *                                                            headless processes behave the same.
 *
 * A REFRESH TOKEN IS NEVER PRESENTED TWICE. The authorization server consumes a refresh token BEFORE it mints the
 * new pair, and a token it has already seen is a REUSE: there is no grace period, and the whole chain with every
 * session minted from it is revoked. So a refresh is retried only after a failure that PROVES the request never
 * reached the server (connection refused, DNS failure) or a 429 (issued before the handler). After a 5xx, a
 * timeout or a lost answer the stored token is kept as it is, the renewal fails as transient, and the message says
 * that a new `descix login` may be needed if it keeps failing.
 *
 * A SESSION THAT STILL WORKS IS NEVER BLOCKED BY A DEAD CHAIN. Renewal before a request is attempted only when the
 * stored session is near its end; if that fails while the session has not ended, it is a ONE-TIME WARNING and the
 * request goes ahead with the session. Only a refusal from the platform (or the session's own end) makes a dead
 * chain an error.
 *
 * ONE RENEWAL AT A TIME. Concurrent callers in one process share one in-flight renewal per wallet file; every
 * process (renewals, login, logout) takes turns through the wallet lock (WalletFileManager.withLock), keyed on the
 * REAL wallet path.
 *
 * WORST CASE, held under the lock: refresh (30 s) + exchange (15 s) + refresh (30 s) + 3 exchange tries (3 x 15 s)
 * + 2 backoffs (2 x 15 s) = 150 s (WORST_CASE_RENEWAL_MS); a waiter waits up to 180 s for the lock, and a holder
 * that is alive is never broken however long it takes.
 */

import axios from 'axios';
import chalk from 'chalk';
import { WalletFileManager, WalletNotWritableError } from './wallet-file.js';
import { isOAuthAccessTokenFresh, refreshOAuthTokens, buildOAuthCredentialBlock, retryAfterMs } from './oauth-client.js';
import { credentialKey, getCredentialBlock, updateCredentialBlock, shortAddress } from './wallet-environment.js';

export const EXCHANGE_COMMAND = 'exchange_oauth_for_session';

/** A session ending within this long is renewed before the request, instead of after a 401. */
export const RENEWAL_MARGIN_MS = 120000;

/** The access token must have this much MORE than the margin left before an exchange, so the session it mints outlives the margin. */
export const SESSION_LIFETIME_BUFFER_MS = 60000;

/** Tries (first attempt included) against a platform that says "later" (503 / 429). */
export const TRANSIENT_TRIES = 3;

const BACKOFF_BASE_MS = 1000;
const BACKOFF_CAP_MS = 15000;
export const EXCHANGE_TIMEOUT_MS = 15000;
export const REFRESH_TIMEOUT_MS = 30000;
export const LOCK_WAIT_MS = 180000;

/** The longest one renewal can take while holding the wallet lock (see the header). */
export const WORST_CASE_RENEWAL_MS =
  REFRESH_TIMEOUT_MS + EXCHANGE_TIMEOUT_MS + REFRESH_TIMEOUT_MS
  + TRANSIENT_TRIES * EXCHANGE_TIMEOUT_MS + (TRANSIENT_TRIES - 1) * BACKOFF_CAP_MS;

/** Network failures that prove a request never reached the server. */
const NEVER_SENT_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH']);

export const RenewalCode = Object.freeze({
  /** The OAuth chain is no use: only a new device login helps. */
  CHAIN_DEAD: 'CHAIN_DEAD',
  /** The platform is unavailable or rate-limiting: try again later. */
  TRANSIENT: 'TRANSIENT',
  /** The CLI sent something the exchange refuses by name: a CLI defect. */
  CLIENT_DEFECT: 'CLIENT_DEFECT',
  /** The chain is dead and only `descix login` helps (never started by the CLI itself). */
  LOGIN_REQUIRED: 'LOGIN_REQUIRED',
  /** This platform does not have the session exchange. */
  RENEWAL_UNSUPPORTED: 'RENEWAL_UNSUPPORTED',
  /** The wallet file cannot be written, so no token was spent. */
  WALLET_NOT_WRITABLE: 'WALLET_NOT_WRITABLE',
  /** An answer this renewal has no rule for. */
  UNEXPECTED: 'UNEXPECTED',
});

export class RenewalError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'RenewalError';
    this.code = code;
    Object.assign(this, extra);
  }
}

/** One line per reason a chain is dead (printed once, in the LOGIN_REQUIRED message). */
export const DEAD_REASON = Object.freeze({
  NO_OAUTH_LOGIN: 'this workspace holds no OAuth login (it was made without one)',
  WALLET_GONE: 'the wallet file is gone (logged out)',
  OAUTH_GRANT_INACTIVE: 'the login was revoked, has expired, or is unknown to the platform',
  OAUTH_GRANT_NOT_EXCHANGEABLE: 'this login predates session renewal (or did not come from a device login)',
  OAUTH_SCOPE_NOT_EXCHANGEABLE: 'this login does not carry the mcp:write scope',
  OAUTH_TOKEN_INVALID: 'the platform no longer accepts this login\'s token even after a refresh',
  REFRESH_REJECTED: 'the refresh token was rejected (revoked, expired or already used)',
});

/**
 * The exact body of the exchange: the command and the OAuth access token, NOTHING else. No user_id, no
 * access_token, no signature, no wallet_address: the command refuses any of them by name
 * (CREDENTIAL_NOT_ACCEPTED), and an expired session in the body would be refused at the route (401) before
 * the guest path.
 */
export function buildExchangeBody(oauthAccessToken) {
  return { command: EXCHANGE_COMMAND, params: { oauth_access_token: oauthAccessToken } };
}

/**
 * Classify one answer of the exchange. Pure.
 * @returns {{kind:'session', session:Object}
 *          |{kind:'refresh_retry', code:string}
 *          |{kind:'dead', code:string, reason:string}
 *          |{kind:'transient', code:string, retryAfterMs:number|null}
 *          |{kind:'unsupported'}
 *          |{kind:'defect', code:string}
 *          |{kind:'unexpected', code:string|null, httpStatus:number}}
 */
export function classifyExchangeReply(httpStatus, body, headers = {}) {
  const msg = body?.message;
  if (httpStatus === 200 && body?.status === 'OK' && msg && typeof msg === 'object') {
    const { session_token, user_id, expires_at } = msg;
    if (typeof session_token === 'string' && session_token && typeof user_id === 'string' && user_id
        && typeof expires_at === 'string' && !Number.isNaN(Date.parse(expires_at))) {
      return { kind: 'session', session: { session_token, user_id, expires_at, expires_in: msg.expires_in ?? null, scope: msg.scope ?? null } };
    }
    return { kind: 'unexpected', code: 'MALFORMED_SESSION', httpStatus };
  }
  const code = typeof body?.code === 'string' ? body.code : null;
  const wait = retryAfterMs(headers) ?? (Number.isInteger(body?.data?.retry_after_seconds) ? body.data.retry_after_seconds * 1000 : null);
  switch (code) {
    case 'CREDENTIAL_NOT_ACCEPTED':
      return { kind: 'defect', code };
    case 'OAUTH_TOKEN_REQUIRED':
    case 'OAUTH_TOKEN_INVALID':
      return { kind: 'refresh_retry', code };
    case 'OAUTH_GRANT_INACTIVE':
    case 'OAUTH_GRANT_NOT_EXCHANGEABLE':
    case 'OAUTH_SCOPE_NOT_EXCHANGEABLE':
      return { kind: 'dead', code, reason: DEAD_REASON[code] };
    case 'OAUTH_EXCHANGE_UNAVAILABLE':
    case 'RATE_LIMITED':
      return { kind: 'transient', code, retryAfterMs: wait };
    default:
      if (httpStatus === 503 || httpStatus === 429) return { kind: 'transient', code: code || `HTTP_${httpStatus}`, retryAfterMs: wait };
      // A platform without the command answers HTTP 400 with no code: "Invalid command: exchange_oauth_for_session".
      if (httpStatus === 400 && code === null && typeof msg === 'string' && /invalid command/i.test(msg)) return { kind: 'unsupported' };
      return { kind: 'unexpected', code, httpStatus };
  }
}

/** Renewals in flight in THIS process, by real wallet path: concurrent callers share one. */
const inflight = new Map();

/** Warnings already printed in this process (a renewal that failed while the session still works is said once). */
const warned = new Set();

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Refusal codes that mean the login is gone from the wallet: the in-memory session is dropped, never warned past. */
const LOGIN_GONE = new Set(['WALLET_GONE', 'LEGACY_WALLET', 'NO_LOGIN_FOR_ORIGIN']);

/** A filesystem read that failed for a reason that may pass (EACCES, EIO, ...): not a verdict about the login. */
const isTransientReadError = (e) => typeof e?.syscall === 'string' && e?.code !== 'WALLET_CORRUPT';

export class SessionRenewal {
  /**
   * @param {object} client a DeSciXApiClient (baseUrl, credentials, walletPath)
   * @param {object} [opts]
   * @param {(ms:number)=>Promise<void>} [opts.sleep] test seam
   * @param {()=>number} [opts.now] test seam, epoch ms
   * @param {number} [opts.marginMs]
   * @param {number} [opts.lockWaitMs] test seam: how long to wait for the wallet lock
   */
  constructor(client, opts = {}) {
    this.client = client;
    this.sleep = opts.sleep || defaultSleep;
    this.now = opts.now || Date.now;
    this.marginMs = opts.marginMs ?? RENEWAL_MARGIN_MS;
    this.lockWaitMs = opts.lockWaitMs ?? LOCK_WAIT_MS;
  }

  /** Is there anything to renew from: a session to replace or an OAuth chain to exchange? */
  canRecover() {
    const c = this.client.credentials;
    return !!(c && !c.login?.missing && (c.accessToken || c.oauth));
  }

  _sessionEndsSoon(credentials) {
    const at = Date.parse(credentials?.sessionExpiresAt);
    return !Number.isNaN(at) && at - this.now() < this.marginMs;
  }

  _sessionEnded(credentials) {
    const at = Date.parse(credentials?.sessionExpiresAt);
    return !Number.isNaN(at) && at <= this.now();
  }

  /**
   * Before a request: renew when the session ends within the margin (the server's own expires_at), or when there
   * is no session but there is a chain. NOTHING is refreshed or renewed otherwise: a session that works is left
   * alone, and the OAuth access token is only refreshed when an exchange is about to be made. If a proactive
   * renewal fails while the session has not ended, that is a one-time warning and the request goes ahead.
   */
  async ensureFresh() {
    if (!this.client.credentials) return;
    // A login can be created after this process started (`descix login` in another terminal): while this origin has no
    // login in memory, the file is asked again before the answer is "run descix login". A read with no lock (a half-written
    // file seen by it is re-read under the lock: loadWalletFileSettled).
    if (this.client.credentials.login?.missing) await this._adoptFromFile();
    const c = this.client.credentials;
    if (c.login?.missing) throw this._noLogin(c.login);
    if (!c.accessToken && !c.oauth) return; // never logged in: the caller's own check says so
    const hasSession = !!c.accessToken;
    if (hasSession && !this._sessionEndsSoon(c)) return;
    try {
      await this._shared({ rejectedToken: null, force: false });
    } catch (e) {
      // A renewal that could not even start (another process holds the wallet lock too long) is the same as one
      // that failed: while the session has not ended, warn once and go ahead.
      // A login that was REMOVED (logout in another process) is not a failed renewal: the session is no longer ours to use.
      if (hasSession && !this._sessionEnded(c) && !LOGIN_GONE.has(e?.refusalCode) && (e instanceof RenewalError || e?.code === 'WALLET_LOCK_TIMEOUT' || isTransientReadError(e))) {
        this._warnOnce(e);
        return;
      }
      throw e;
    }
  }

  /** This origin has no login (or the wallet was written by an older CLI): say exactly which command creates it. */
  _noLogin(login) {
    const why = login.legacy
      ? `This wallet was written by an older descix CLI, which this CLI does not adopt a login from; it holds no login for ${login.origin}.`
      : `This workspace has no login for ${login.origin}${login.otherOrigins?.length ? ` (it is signed in to ${login.otherOrigins.join(', ')}; no login is ever used at another origin)` : ''}.`;
    return new RenewalError(RenewalCode.LOGIN_REQUIRED, `${why} Run '${login.command}'.`, { refusalCode: login.legacy ? 'LEGACY_WALLET' : 'NO_LOGIN_FOR_ORIGIN', reason: why });
  }

  _warnOnce(e) {
    const key = `${e.code}:${e.message}`;
    if (warned.has(key)) return;
    warned.add(key);
    console.error(chalk.yellow(`Session renewal did not succeed (${e.message}). Continuing with the current session, which the platform has not refused.`));
  }

  /**
   * After the platform refused the session (401 AUTH_FAILED): renew and return; the caller retries its request
   * once. `rejectedToken` is the session token the platform refused. A renewal failure is thrown: the session is
   * known to be bad.
   */
  async recover({ rejectedToken = this.client.credentials?.accessToken ?? null } = {}) {
    // A concurrent renewal in this process already replaced the refused session: nothing more to do.
    const current = this.client.credentials?.accessToken ?? null;
    if (rejectedToken && current && current !== rejectedToken) return;
    await this._shared({ rejectedToken, force: true });
  }

  /** Renew now, whatever the session's age (descix reconnect). */
  async renewNow() {
    await this._shared({ rejectedToken: this.client.credentials?.accessToken ?? null, force: true });
  }

  /** One renewal at a time per (real wallet file, origin): two origins of one wallet renew independently. */
  async _key() {
    const p = this.client.walletPath;
    return p ? `${await WalletFileManager.realWalletPath(p)}|${this._origin()}` : this.client;
  }

  async _shared(args) {
    const key = await this._key();
    const running = inflight.get(key);
    if (running) {
      await running.promise; // the same outcome, error included, as the renewal this caller shares
      if (running.owner !== this) await this._adoptFromFile();
      return;
    }
    const entry = { owner: this, promise: null };
    entry.promise = this._run(args).finally(() => { if (inflight.get(key) === entry) inflight.delete(key); });
    inflight.set(key, entry);
    await entry.promise;
  }

  async _run(args) {
    try {
      await this._renew(args);
    } catch (e) {
      if (!(e instanceof RenewalError) || e.code !== RenewalCode.CHAIN_DEAD) throw e;
      // The CLI never starts a login by itself (no browser, interactive or not): it says what to do.
      throw new RenewalError(
        RenewalCode.LOGIN_REQUIRED,
        `Your DeSciX login can no longer renew its session: ${e.reason}. Run 'descix login' to sign in again.`,
        { reason: e.reason, refusalCode: e.refusalCode },
      );
    }
  }

  _origin() {
    return credentialKey(this.client.baseUrl);
  }

  _adopt(walletData) {
    const was = this.client.credentials;
    const adopted = WalletFileManager.toCredentials(walletData, this._origin());
    if (!adopted.login && ((was?.userId && was.userId !== adopted.userId) || (was?.walletAddress && was.walletAddress !== adopted.walletAddress))) {
      const who = (c) => (c.walletAddress ? shortAddress(c.walletAddress) : 'an account without a wallet address');
      console.error(`[SessionRenewal] The wallet's login for ${this._origin()} changed: this process now acts as ${who(adopted)} (it was ${who(was)}).`);
    }
    this.client.credentials = { ...(this.client.credentials || {}), ...adopted };
  }

  async _adoptFromFile() {
    const p = this.client.walletPath;
    const data = p ? await WalletFileManager.loadWalletFileSettled(p) : null;
    if (data) this._adopt(data);
  }

  /** The whole renewal, serialized across processes by the wallet lock. */
  async _renew({ rejectedToken, force }) {
    const walletPath = this.client.walletPath || null;
    if (!walletPath) return this._renewLocked(null, null, { rejectedToken, force });
    await this._preflight(walletPath); // before the lock too: a read-only directory cannot even hold the lock file
    return WalletFileManager.withLock(walletPath, async () => {
      // Re-read AFTER taking the lock: another process may have refreshed and exchanged while this one waited.
      // A torn or hand-edited file throws WalletCorruptError naming its real path; it is never read as "logged out".
      const raw = await WalletFileManager.loadWalletFile(walletPath);
      return this._renewLocked(walletPath, raw, { rejectedToken, force });
    }, { timeoutMs: this.lockWaitMs });
  }

  async _renewLocked(walletPath, file, { rejectedToken, force }) {
    if (walletPath && !file) {
      // The wallet is gone (logout in another process removed it): nothing in memory may keep being used or written back.
      this.client.credentials = { ...WalletFileManager.toCredentials({}, this._origin()) };
      throw new RenewalError(RenewalCode.CHAIN_DEAD, DEAD_REASON.WALLET_GONE, { reason: DEAD_REASON.WALLET_GONE, refusalCode: 'WALLET_GONE' });
    }
    if (file) {
      this._adopt(file);
      // THIS origin's block or nothing: never another origin's tokens.
      if (this.client.credentials.login?.missing) throw this._noLogin(this.client.credentials.login);
    }
    const c = this.client.credentials || {};

    // Another process renewed while this one waited: its session is the answer.
    if (file) {
      const block = getCredentialBlock(file, this._origin());
      const sessionOk = block?.sessionToken && !this._sessionEndsSoon({ sessionExpiresAt: block.expiresAt });
      if (sessionOk && (force ? block.sessionToken !== rejectedToken : true)) return;
    }

    if (!c.oauth?.refresh_token) {
      throw new RenewalError(RenewalCode.CHAIN_DEAD, DEAD_REASON.NO_OAUTH_LOGIN, { reason: DEAD_REASON.NO_OAUTH_LOGIN, refusalCode: 'NO_OAUTH_LOGIN' });
    }

    // BEFORE any token is spent: a refresh consumes the refresh token at the server, so a write that cannot
    // succeed must fail first.
    if (walletPath) await this._preflight(walletPath);

    let refreshedThisRound = false;
    const refresh = async () => {
      await this._refreshAndPersist(walletPath, file);
      refreshedThisRound = true;
    };
    // The session the platform mints lasts as long as the access token's remaining life: refresh first when that
    // would not outlive the renewal margin (plus a buffer), or every request would renew again.
    if (!isOAuthAccessTokenFresh(this.client.credentials.oauth, this.marginMs + SESSION_LIFETIME_BUFFER_MS)) await refresh();

    // Every path below either returns, throws, backs off (bounded by TRANSIENT_TRIES) or refreshes once (bounded by
    // refreshedThisRound): this ceiling only makes "cannot loop" true by construction rather than by reading.
    for (let attempt = 0, steps = 0; ;) {
      if (++steps > TRANSIENT_TRIES + 3) {
        throw new RenewalError(RenewalCode.UNEXPECTED, 'The session exchange did not settle within its bound; no session was minted.');
      }
      const reply = await this._postExchange(this.client.credentials.oauth.access_token);
      const verdict = classifyExchangeReply(reply.status, reply.data, reply.headers);
      switch (verdict.kind) {
        case 'session':
          await this._persistSession(walletPath, file, verdict.session);
          return;
        case 'refresh_retry':
          if (refreshedThisRound) {
            throw new RenewalError(RenewalCode.CHAIN_DEAD, DEAD_REASON.OAUTH_TOKEN_INVALID, { reason: DEAD_REASON.OAUTH_TOKEN_INVALID, refusalCode: verdict.code });
          }
          await refresh();
          continue; // the one retry after a refresh does not count as a transient try
        case 'dead':
          throw new RenewalError(RenewalCode.CHAIN_DEAD, verdict.reason, { reason: verdict.reason, refusalCode: verdict.code });
        case 'unsupported':
          throw new RenewalError(
            RenewalCode.RENEWAL_UNSUPPORTED,
            `${this.client.baseUrl} does not support session renewal yet (it does not know ${EXCHANGE_COMMAND}). Your credentials are kept; run 'descix login' to start a new session.`,
          );
        case 'transient':
          if (++attempt >= TRANSIENT_TRIES) {
            throw new RenewalError(RenewalCode.TRANSIENT, `The platform could not renew the session (${verdict.code}); try again shortly. No new login is needed.`, { refusalCode: verdict.code });
          }
          await this.sleep(this._backoff(attempt, verdict.retryAfterMs));
          continue;
        case 'defect':
          throw new RenewalError(RenewalCode.CLIENT_DEFECT, `The platform refused the session exchange as ${verdict.code}: the CLI sent a credential it must not. This is a CLI defect; report it.`, { refusalCode: verdict.code });
        default:
          throw new RenewalError(RenewalCode.UNEXPECTED, `The session exchange got an answer it has no rule for (HTTP ${verdict.httpStatus}, code ${verdict.code ?? 'none'}).`, { refusalCode: verdict.code });
      }
    }
  }

  async _preflight(walletPath) {
    try {
      await WalletFileManager.assertWritable(walletPath);
    } catch (e) {
      if (e instanceof WalletNotWritableError) throw new RenewalError(RenewalCode.WALLET_NOT_WRITABLE, e.message);
      throw e;
    }
  }

  _backoff(attempt, serverWaitMs) {
    const own = Math.min(BACKOFF_BASE_MS * 2 ** (attempt - 1), BACKOFF_CAP_MS);
    return Math.min(Math.max(serverWaitMs ?? 0, own), BACKOFF_CAP_MS);
  }

  async _axiosConfig() {
    const config = { headers: { 'Content-Type': 'application/json' }, timeout: EXCHANGE_TIMEOUT_MS, validateStatus: () => true };
    if (this.client.baseUrl.includes('localhost') || this.client.baseUrl.includes('127.0.0.1')) {
      const https = await import('https');
      config.httpsAgent = new https.Agent({ rejectUnauthorized: false });
    }
    return config;
  }

  /** POST the exchange (idempotent: the access token is not consumed). A transport failure is "the platform did not answer": transient, never a dead chain. */
  async _postExchange(oauthAccessToken) {
    try {
      const resp = await axios.post(`${this.client.baseUrl}/apifront/`, buildExchangeBody(oauthAccessToken), await this._axiosConfig());
      return { status: resp.status, data: resp.data, headers: resp.headers || {} };
    } catch (e) {
      return { status: 503, data: { code: 'OAUTH_EXCHANGE_UNAVAILABLE', message: e.message }, headers: {} };
    }
  }

  /**
   * Spend the refresh token ONCE; persist BOTH rotated tokens atomically before anything uses them. It is retried
   * only after a failure that proves the request never reached the server (see the header).
   */
  async _refreshAndPersist(walletPath, file) {
    const oauth = this.client.credentials.oauth;
    let tokens;
    for (let attempt = 0; ;) {
      try {
        tokens = await refreshOAuthTokens(this.client.baseUrl, { refreshToken: oauth.refresh_token, clientId: oauth.client_id }, { timeoutMs: REFRESH_TIMEOUT_MS });
        break;
      } catch (e) {
        const answered = typeof e.httpStatus === 'number';
        if (answered && e.httpStatus >= 400 && e.httpStatus < 500 && e.httpStatus !== 429) {
          throw new RenewalError(RenewalCode.CHAIN_DEAD, DEAD_REASON.REFRESH_REJECTED, { reason: DEAD_REASON.REFRESH_REJECTED, refusalCode: e.oauthError || `HTTP_${e.httpStatus}` });
        }
        const neverSent = !answered && NEVER_SENT_CODES.has(e.code);
        // A 429 is retried only when it is not the authorization server's own answer (a JSON { error } body): such a
        // 429 came from the token handler, which may already have consumed the token.
        const rateLimited = answered && e.httpStatus === 429 && !e.oauthError;
        if (!(neverSent || rateLimited) || ++attempt >= TRANSIENT_TRIES) {
          const detail = answered ? `HTTP ${e.httpStatus}` : (e.code || e.message);
          throw new RenewalError(
            RenewalCode.TRANSIENT,
            neverSent || rateLimited
              ? `The platform could not refresh the login (${detail}); try again shortly. No new login is needed.`
              : `The platform did not give a clean answer to the login refresh (${detail}). The refresh was NOT retried: the platform may already have used the refresh token, `
                + `and presenting it again would revoke the login. Try again shortly; if it keeps failing, run 'descix login'.`,
            { refusalCode: e.oauthError || null },
          );
        }
        await this.sleep(this._backoff(attempt, e.retryAfterMs ?? null));
      }
    }
    const updated = buildOAuthCredentialBlock({ clientId: oauth.client_id, tokens, tokenEndpointBase: this.client.baseUrl });
    this.client.credentials.oauth = updated;
    if (walletPath && file) {
      updateCredentialBlock(file, this._origin(), { oauth: updated });
      await WalletFileManager.saveWalletFile(walletPath, file);
    }
  }

  async _persistSession(walletPath, file, session) {
    const c = this.client.credentials;
    c.accessToken = session.session_token;
    c.userId = session.user_id;
    c.sessionExpiresAt = session.expires_at;
    if (walletPath && file) {
      updateCredentialBlock(file, this._origin(), { sessionToken: session.session_token, userId: session.user_id, expiresAt: session.expires_at, oauth: c.oauth });
      await WalletFileManager.saveWalletFile(walletPath, file);
    }
  }
}

export default SessionRenewal;
