/**
 * DeSciX HTTP-Only API Client
 *
 * Self-contained HTTP client for CLI/MCP.
 * No service imports - all communication via HTTP.
 * Uses WorkspaceConfig for workspace/config resolution.
 */

import path from 'path';
import axios from 'axios';
import { WorkspaceConfig } from './workspace-config.js';
import { resolveOrigin } from './origin.js';
import { reportEnvironment, EXPLICIT_ORIGIN_SOURCE } from './environment-report.js';
import { diag } from './diagnostic-log.js';
import { SessionRenewal } from './session-renewal.js';
import { isOAuthAccessTokenFresh } from './oauth-client.js';
import { WalletFileManager } from './wallet-file.js';

/**
 * THE effective API origin for this invocation, with the source that chose it: the environment
 * variable (which the --api-url / --env flags fold into), then the workspace's env.apiUrl, then
 * ~/.descix/config.json, then the declared default. Every surface that SHOWS or USES the origin
 * consumes this — `config show` used to print the workspace file's value while every command
 * used the environment variable's, so an inherited DESCIX_API_URL silently pointed commands at
 * production while `config show` said dev (JARVIS-FRAQTL, 2026-09-16).
 *
 * Never returns null and never throws for an ABSENT configuration (nothing configured is the
 * declared default, carrying `source: default`, which the caller prints). Throws
 * OriginInvalidError when a source named an origin that cannot be used.
 *
 * @param {string|null|undefined} workspaceEnvApiUrl - the loaded workspace's env.apiUrl
 * @returns {Promise<{origin: string, source: string, isDefault: boolean}>}
 */
export async function resolveEffectiveOrigin(workspaceEnvApiUrl) {
  let globalApiUrl = null;
  try {
    const { GlobalConfig } = await import('./global-config.js');
    const gc = await GlobalConfig.load();
    globalApiUrl = gc.api_url || null;
  } catch {}
  return resolveOrigin({
    envVar: process.env.DESCIX_API_URL,
    workspaceEnvApiUrl,
    globalApiUrl,
  });
}

export class DeSciXApiClient {
  constructor(options = {}) {
    this.baseUrl = options.baseUrl || null; // Will be loaded async
    this.credentials = null;
    this.workspaceRoot = options.workspaceRoot || null; // Set by initialize()
    this._workspaceConfig = null; // Cached WorkspaceConfig
    this._initialized = false;
    // serviceMode: a headless service-context client (an app microservice reusing this
    // api-client to call /apifront AS the developer). It NEVER falls back to interactive
    // device login on a 401 — a Cloud Run service has no TTY — it hard-fails instead.
    this.serviceMode = options.serviceMode === true;
    // The wallet file this client's credentials came from (set by loadCredentials); renewals persist there.
    this.walletPath = options.walletPath || null;
    // THE session-renewal state machine (lib/session-renewal.js): the one owner, consumed here and nowhere else.
    this._renewal = this._makeRenewal(options);
  }

  /** The renewal owner for this client. A subclass with another credential model (the service client) overrides it. */
  _makeRenewal(options = {}) {
    return new SessionRenewal(this, options.renewal || {});
  }

  /**
   * Initialize the client by finding workspace root and loading config
   * This is the primary initialization method - call before any API operations
   *
   * Uses WorkspaceConfig for unified path resolution.
   *
   * @returns {Promise<void>}
   */
  async initialize() {
    if (this._initialized) {
      return;
    }

    // Step 1: Try to load WorkspaceConfig (finds .descix/workspace.json upward)
    this._workspaceConfig = await WorkspaceConfig.tryLoad();

    if (this._workspaceConfig) {
      this.workspaceRoot = this._workspaceConfig.getWorkspaceRoot();
    } else {
      this.workspaceRoot = null;
    }

    // Step 2: Settle the API origin, and SAY SO.
    //
    // THE PRINT LIVES HERE, NOT IN detectApiUrl(), AND THAT IS THE WHOLE POINT. detectApiUrl()
    // is only reached when `baseUrl` was NOT supplied to the constructor. Six construction
    // sites DO supply it (service-api-client, wizard/setup, commands/auth, commands/status,
    // commands/doctor, bin/mcp-server), so a print hung off detectApiUrl() would go silent on
    // exactly the paths a developer is most likely to be pointing somewhere unexpected.
    // initialize() is the one seam both paths cross. (Enumerated across all 87
    // `new DeSciXApiClient(` sites, 2026-08-30.)
    let originSource;
    if (!this.baseUrl) {
      const resolved = await this.detectApiUrl();
      this.baseUrl = resolved.origin;
      originSource = resolved.source;
    } else {
      this.baseUrl = String(this.baseUrl).trim().replace(/\/+$/, '');
      originSource = EXPLICIT_ORIGIN_SOURCE;
    }
    // KEPT ON THE CLIENT, not just printed and dropped. `status` and `doctor` have to SHOW the
    // resolved origin and its source in their own report bodies; when this was a local variable
    // the only way for them to state an origin was to derive one themselves, and both did —
    // from GlobalConfig.api_url, which is legitimately null. That produced three different
    // answers for one state seconds apart (status "production (null)", doctor "API URL: null",
    // app list the real origin). A consumer can only ferry the owner's answer if the owner's
    // answer is still reachable.
    this.originSource = originSource;

    // I1 (A', rev 2): ALWAYS, not default-only. Silence was the defect; PROD was not.
    reportEnvironment({ origin: this.baseUrl, source: originSource });

    // Step 3: Load credentials from known wallet location. A CORRUPT wallet does not stop a command that needs no login
    // (help, tell-me-how, login itself, any guest call): it is warned about, naming the real path, and the command goes
    // on as a guest. A command that needs a login fails loud at its first authenticated call (see invoke).
    try {
      await this.loadCredentials();
    } catch (e) {
      if (e.code !== 'WALLET_CORRUPT') throw e;
      console.error(`[ApiClient] ${e.message} Commands that need a login will fail until then; continuing as a guest.`);
    }

    this._initialized = true;
  }

  /**
   * Detect the API origin from workspace config or environment.
   *
   * Returns the SOURCE alongside the origin, because "where did this come from" is the question
   * every misreport in this contract failed to answer, and the caller must print it.
   *
   * @returns {Promise<{origin: string, source: string, isDefault: boolean}>}
   */
  async detectApiUrl() {
    return resolveEffectiveOrigin(this._workspaceConfig?.env?.apiUrl);
  }

  /**
   * Ensure client is initialized (workspace root found, config loaded)
   * @returns {Promise<void>}
   */
  async ensureInitialized() {
    if (!this._initialized) {
      await this.initialize();
    }
  }

  /**
   * Ensure baseUrl is loaded (calls initialize if needed)
   * @returns {Promise<string>} Base URL
   */
  async ensureBaseUrl() {
    await this.ensureInitialized();
    return this.baseUrl;
  }

  /**
   * attach the
   * cached OAuth access token as the standard `Authorization: Bearer` header when the
   * credential cache holds a FRESH one.
   *
   * This REPLACES the retired gcloud-IAM transport seam (_isIamGatedOrigin/_mintIamBearer/
   * _applyIamAuthIfNeeded): `apiFront-http-dev` now deploys --allow-unauthenticated and the
   * OAuth bearer — verified by the app layer (verifyMcpAccessToken on /mcp; scope/exposure
   * gate + checkCommandPermission) — is the wall. No Google identity token, no gcloud, no
   * ~1h SSO reauth. The CLI's session credential still travels in the request BODY for the
   * /apifront auth middleware (user_id + access_token).
   *
   * ensureSession() keeps the token fresh (SessionRenewal's silent refresh); this method only ATTACHES it.
   * No-op when no OAuth credential is cached — never a fabricated fallback.
   *
   * @param {Object} axiosConfig
   * @returns {Object}
   */
  _applyOAuthBearerIfAvailable(axiosConfig) {
    const oauthBlock = this.credentials?.oauth;
    // Only a FRESH token is worth sending: a stale one is refused by whatever verifies it, and refreshing it just
    // for the header would spend the refresh token on a session that works (renewal refreshes only when it exchanges).
    if (!oauthBlock?.access_token || !isOAuthAccessTokenFresh(oauthBlock, 0)) return axiosConfig;
    axiosConfig.headers = { ...(axiosConfig.headers || {}), Authorization: `Bearer ${oauthBlock.access_token}` };
    return axiosConfig;
  }

  /**
   * Build request body for API call
   * @param {string} command - Command name
   * @param {Object} params - Command parameters
   * @param {Object} credentials - Optional credentials override
   * @returns {Object} Request body
   */
  buildRequestBody(command, params = {}, credentials = null) {
    const creds = credentials || this.credentials || {};

    // The session is the credential: user_id + access_token. A wallet address and a signature are never
    // sent (the platform refuses a signature as a credential, and the session exchange refuses it by name).
    const requestBody = {
      command,
      params,
      user_id: creds.userId || null,
      access_token: creds.accessToken || null,
      guild_id: params.guild_id || null
    };

    if (params.streaming) {
      requestBody.streaming = true;
    }

    return requestBody;
  }

  /**
   * Make sure the session is usable before a request: renew it when it ends within the margin and keep the
   * OAuth access token fresh. The state machine is SessionRenewal's; this is only the seam.
   * @returns {Promise<void>}
   */
  async ensureSession() {
    await this._renewal.ensureFresh();
  }

  /** Renew the session now, whatever its age (descix reconnect). Throws a RenewalError naming what to do. */
  async renewSession() {
    await this._renewal.renewNow();
  }

  /**
   * Invoke a command via HTTP (raw, no session management)
   * Used internally for auth commands to avoid recursion
   * @param {string} command - Command name
   * @param {Object} params - Command parameters
   * @param {Object} credentials - Optional credentials override
   * @returns {Promise<Object>} Response data
   */
  async invokeRaw(command, params = {}, credentials = null, options = {}) {
    diag(`[ApiClient] invoking ${command}...`);
    await this.ensureBaseUrl();
    diag(`[ApiClient] Base URL: ${this.baseUrl}`);
    
    const requestBody = this.buildRequestBody(command, params, credentials);
    if (options.skipSessionCheck) {
      requestBody.access_token = null; // Force guest-like call for refresh
    }
    const url = `${this.baseUrl}/apifront/`;
    diag(`[ApiClient] POST ${url}`);

    const axiosConfig = {
      headers: { 'Content-Type': 'application/json' },
      timeout: 300000
    };
    
    if (this.baseUrl.includes('localhost') || this.baseUrl.includes('127.0.0.1')) {
      const https = await import('https');
      axiosConfig.httpsAgent = new https.Agent({
        rejectUnauthorized: false
      });
    }

    // OAuth bearer rides the standard Authorization header (no-op without a cache).
    this._applyOAuthBearerIfAvailable(axiosConfig);

    try {
      const response = await axios.post(url, requestBody, axiosConfig);
      diag(`[ApiClient] Response status: ${response.status}`);
      const data = response.data;
      
      if (data.status !== 'OK') {
        const error = new Error(data.message || 'API request failed');
        error.status = data.status;
        error.response = data;
        // surface structured error fields (e.g. CREDITS_REQUIRED
        // code + purchasable-action data) to CLI/MCP consumers.
        if (data.code) error.code = data.code;
        if (data.data) error.data = data.data;
        throw error;
      }

      return data;
    } catch (error) {
      console.error(`[ApiClient] Error invoking ${command}:`, error.message);
      throw error;
    }
  }

  /**
   * fetch the PERMISSION-FILTERED MCP tool catalog for THIS caller.
   *
   * Calls the backend `list_mcp_tools` command over the standard /apifront session/wallet path
   * (the proven CLI auth: device-flow session token, with automatic reconnect-by-wallet refresh).
   * The backend returns the catalog already filtered by the SAME server-side checkCommandPermission
   * gate the HTTP /mcp tools/list uses — ONE describe-as-permission-gate, no parallel taxonomy in
   * the CLI. `--admin` is just the operator's wallet carrying admin entitlements (cred-gated, §9.1).
   *
   * NOTE we deliberately do NOT hit /mcp here: that endpoint's bearer path is OAuth-only and its
   * signature path needs a REGISTERED api-signature — neither is the CLI's session token. The
   * command path reuses invoke()'s working session auth.
   *
   * @returns {Promise<Array<{name, description, inputSchema}>>}
   */
  async mcpListTools(options = {}) {
    // The console.log monkey-patch that stood here is DELETED, not kept as insurance. It routed
    // stdout to stderr for the duration of THIS call only — a call-site workaround for a
    // write-site defect, which protected one path and left every other path through
    // invoke()/invokeRaw() corrupting the stdio protocol stream. Diagnostics now go to stderr at
    // the point of writing (lib/diagnostic-log.js), so there is nothing left to wrap.
    const resp = await this.invoke('list_mcp_tools', {}, options);
    const msg = resp?.message || resp;
    return msg?.tools || [];
  }

  /**
   * Invoke a command via HTTP with automatic session management
   * @param {string} command - Command name
   * @param {Object} params - Command parameters
   * @param {Object} options - Optional { credentials, allowGuest, skipSessionCheck, noAuthRecovery }
   *   noAuthRecovery: on an auth failure, throw instead of reconnecting or starting a device login
   * @returns {Promise<Object>} Response data
   */
  async invoke(command, params = {}, options = {}) {
    // Ensure baseUrl is loaded
    await this.ensureBaseUrl();
    
    // Load credentials if not provided
    let credentials = options.credentials || this.credentials;
    if (!credentials && !options.allowGuest) {
      credentials = await this.loadCredentials();
    }

    // Ensure we have a session (unless this is a guest command or session check is skipped)
    if (!options.allowGuest && !options.skipSessionCheck) {
      await this.ensureSession();
    }

    // Build request with potentially updated credentials (after ensureSession)
    const requestBody = this.buildRequestBody(command, params, options.asGuest ? {} : (this.credentials || credentials));
    
    // If we are triggering device login, we MUST NOT pass an expired session token
    // or the backend will reject it before we can even request a new code.
    if (command === 'device_request_login' || command === 'device_check_status') {
      requestBody.access_token = null;
    }
    
    const url = `${this.baseUrl}/apifront/`;

    try {
      // For local development with self-signed certs, disable SSL verification
      const axiosConfig = {
        headers: { 'Content-Type': 'application/json' },
        timeout: 300000 // 5 minute timeout for file uploads with vectorization
      };
      
      // Disable SSL verification for localhost (development only)
      if (this.baseUrl.includes('localhost') || this.baseUrl.includes('127.0.0.1')) {
        const https = await import('https');
        axiosConfig.httpsAgent = new https.Agent({
          rejectUnauthorized: false
        });
      }

      // OAuth bearer rides the standard Authorization header (no-op without a cache).
      this._applyOAuthBearerIfAvailable(axiosConfig);

      const response = await axios.post(url, requestBody, axiosConfig);

      const data = response.data;
      
      if (data.status !== 'OK') {
        const error = new Error(data.message || 'API request failed');
        error.status = data.status;
        error.response = data;
        // surface structured error fields (e.g. CREDITS_REQUIRED
        // code + purchasable-action data) to CLI/MCP consumers.
        if (data.code) error.code = data.code;
        if (data.data) error.data = data.data;
        throw error;
      }

      return data;
    } catch (error) {
      // Check if this is an auth failure that we can retry
      // The platform's OWN auth refusal: HTTP 401 carrying its AUTH_FAILED status (apiFront answers a missing,
      // invalid or expired session, a refused delegate key and an unreadable ceiling this way). Nothing else is an
      // auth failure: an app-level error that merely mentions a "session" must not mint a new one.
      const isAuthError = error.response?.status === 401 && error.response?.data?.auth_status === 'AUTH_FAILED';

      // A GUEST call carrying a dead stored session is refused at the route (401) before the guest path: send it
      // again as a guest, without the session, once.
      if (isAuthError && options.allowGuest && !options._guestRetried) {
        return this.invoke(command, params, { ...options, asGuest: true, _guestRetried: true });
      }

      // The platform refused the session: renew it (OAuth refresh if needed, then the exchange) and retry the
      // request ONCE — unless the caller turned recovery off (options.noAuthRecovery: a background refresh must
      // never renew). A renewal failure is thrown as it is: it names what to do (try later, or `descix login`;
      // the CLI never starts a login by itself).
      if (isAuthError &&
          !options.noAuthRecovery &&
          !options._retried &&
          command !== 'device_request_login' && command !== 'device_check_status' &&
          this._renewal.canRecover()) {
        // The token THIS request carried is the one the platform refused (a concurrent renewal may have replaced the client's since).
        await this._renewal.recover({ rejectedToken: requestBody.access_token ?? null });
        if (this.credentials?.accessToken) {
          return this.invoke(command, params, { ...options, _retried: true });
        }
      }

      if (error.response) {
        // Axios error with response
        const errorData = error.response.data || { message: 'HTTP request failed' };
        const apiError = new Error(errorData.message || `HTTP ${error.response.status}`);
        apiError.status = error.response.status;
        apiError.response = errorData;
        // ferry structured error fields (code + purchasable-action
        // data, e.g. CREDITS_REQUIRED/402) through the axios error path.
        if (errorData.code) apiError.code = errorData.code;
        if (errorData.data) apiError.data = errorData.data;
        throw apiError;
      } else if (error.code === 'ECONNREFUSED') {
        throw new Error(`Cannot connect to ${this.baseUrl}. Is the backend server running?`);
      } else if (error.code === 'ETIMEDOUT') {
        throw new Error(`Request to ${this.baseUrl} timed out. Please try again.`);
      } else {
        // Network or other error
        throw error;
      }
    }
  }

  /**
   * Load credentials from wallet file at workspace root
   * Wallet is ALWAYS at {workspaceRoot}/.descix/wallet.json
   * @returns {Promise<Object|null>} Credentials object or null
   */
  async loadCredentials() {
    if (this.credentials) {
      return this.credentials;
    }

    // Use WorkspaceConfig's workspace root if available
    if (!this.workspaceRoot && this._workspaceConfig) {
      this.workspaceRoot = this._workspaceConfig.getWorkspaceRoot();
    }

    // If still no workspace root, try: WorkspaceConfig → wallet.json walk
    if (!this.workspaceRoot) {
      const wsConfig = await WorkspaceConfig.tryLoad();
      if (wsConfig) {
        this.workspaceRoot = wsConfig.getWorkspaceRoot();
        this._workspaceConfig = wsConfig;
      } else {
        this.workspaceRoot = await WorkspaceConfig.findWorkspaceRoot();
      }
      // Final fallback: walk up from cwd looking for .descix/wallet.json
      if (!this.workspaceRoot) {
        const fs = await import('fs/promises');
        let dir = path.resolve(process.cwd());
        const root = path.parse(dir).root;
        while (dir !== root) {
          try {
            await fs.access(path.join(dir, '.descix', 'wallet.json'));
            this.workspaceRoot = dir;
            break;
          } catch { /* not here, keep walking */ }
          const parent = path.dirname(dir);
          if (parent === dir) break;
          dir = parent;
        }
        if (!this.workspaceRoot) return null;
      }
    }

    // The session in a wallet belongs to ONE origin: the one this command resolved.
    if (!this.baseUrl) await this.ensureBaseUrl();
    if (this.credentials) return this.credentials; // initialize() loaded them while settling the origin
    const walletPath = WalletFileManager.getWalletPath(this.workspaceRoot);
    // Load wallet from known location: {workspaceRoot}/.descix/wallet.json. A wallet an older CLI wrote holds no login
    // for this CLI (see wallet-environment.js). Nothing is swallowed: a corrupt file is named as itself, never read as
    // "not logged in". (No wallet file at all is a null.)
    const walletData = await WalletFileManager.loadWalletFileSettled(walletPath);
    if (!walletData) {
      return null;
    }

    this.credentials = WalletFileManager.toCredentials(walletData, this.baseUrl);
    this.walletPath = walletPath;

    return this.credentials;
  }

  /**
   * Set credentials manually
   * @param {Object} credentials - { userId, accessToken, walletAddress, signature, ... }
   */
  setCredentials(credentials) {
    this.credentials = credentials;
  }

  /**
   * Check if credentials are loaded and valid
   * @returns {boolean}
   */
  hasCredentials() {
    return !!(this.credentials?.userId || this.credentials?.walletAddress);
  }

  /**
   * Get the WorkspaceConfig instance (if loaded)
   * Useful for commands that need path resolution
   * @returns {WorkspaceConfig|null}
   */
  getWorkspaceConfig() {
    return this._workspaceConfig;
  }
}

/**
 * Create a default API client instance
 * @param {Object} options - Client options
 * @returns {DeSciXApiClient}
 */
export function createApiClient(options = {}) {
  return new DeSciXApiClient(options);
}

export default DeSciXApiClient;
