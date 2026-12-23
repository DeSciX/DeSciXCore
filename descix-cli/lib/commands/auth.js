/**
 * Authentication Commands - SDK Architecture V2
 *
 * login, logout, whoami, reconnect
 * All operations use HTTP API client - no service imports
 */

import chalk from 'chalk';
import ora from 'ora';
import { DeSciXApiClient } from '../api-client.js';
import { WalletFileManager } from '../wallet-file.js';
import { getCredentialBlock, removeCredentialBlock, credentialOrigins, hasOlderFields, shortAddress } from '../wallet-environment.js';
import { WorkspaceConfig } from '../workspace-config.js';
import { requireAuth } from '../auth-guard.js';
import { exec } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs/promises';
import { diag } from '../diagnostic-log.js';
import { refreshCommandSurfaceOrSay } from '../command-surface-cache.js';

const execAsync = promisify(exec);
const POLL_INTERVAL_MS = 3000; // 3 seconds
const MAX_POLL_TIME_MS = 15 * 60 * 1000; // 15 minutes

/**
 * Open browser to URL — INTERACTIVE SESSIONS ONLY.
 *
 * A non-interactive invocation (a spawned test harness, CI, any piped run) must NEVER reach
 * into the operator's live browser: measured 2026-10-10, the CLI test suite repeatedly seized
 * the CEO's active tab because every spawned `quickstart`/`login` walked straight into the
 * device flow's `open`. No TTY on stdout = print the URL, open nothing. DESCIX_NO_BROWSER=1
 * forces the same for interactive runs that want it.
 */
async function openBrowser(url) {
  if (!process.stdout.isTTY || process.env.DESCIX_NO_BROWSER === '1') {
    return false; // the caller already prints the URL on a false return
  }
  const platform = process.platform;
  let command;
  
  if (platform === 'darwin') {
    command = `open "${url}"`;
  } else if (platform === 'win32') {
    command = `start "" "${url}"`;
  } else {
    command = `xdg-open "${url}"`;
  }
  
  try {
    await execAsync(command);
    return true;
  } catch (error) {
    return false;
  }
}

/**
 * Request device login via HTTP.
 * optionally carries the device→OAuth bridge context so the server
 * issues an OAuth authorization code alongside the session on completion (design §2.1).
 * @param {DeSciXApiClient} apiClient - The API client
 * @param {Object|null} oauthCtx - { client_id, code_challenge, redirect_uri, scope }
 */
async function requestDeviceLogin(apiClient, oauthCtx = null) {
  const params = oauthCtx ? { oauth: oauthCtx } : {};
  const response = await apiClient.invoke('device_request_login', params, { allowGuest: true });
  return response.message;
}

/**
 * prepare the OAuth leg of `descix login`:
 * PKCE pair + a registered CLI public client (DCR, reusing a cached client_id when the
 * wallet file already has one). Returns null (with a loud warning) when the server does
 * not expose the OAuth AS — the wallet-sig login proceeds untouched (design §4.1:
 * "Behind a flag; wallet-sig path untouched").
 */
async function prepareOAuthLeg(apiClient, existingWallet, scope) {
  const oauthClient = await import('../oauth-client.js');
  const { verifier, challenge } = oauthClient.generatePkcePair();

  let clientId = (existingWallet ? getCredentialBlock(existingWallet, apiClient.baseUrl)?.oauth?.client_id : null) || null;
  if (!clientId) {
    clientId = await oauthClient.registerOAuthClient(apiClient.baseUrl, {});
  }

  return {
    oauthClient,
    verifier,
    clientId,
    ctx: {
      client_id: clientId,
      code_challenge: challenge,
      redirect_uri: oauthClient.OOB_REDIRECT_URI,
      scope: scope || oauthClient.DEFAULT_OAUTH_SCOPE,
    },
  };
}

/**
 * Refusals from device_check_status that end the poll: the platform delivers a completed login's
 * credential exactly once, so re-polling after either can never succeed.
 */
const TERMINAL_DEVICE_LOGIN_CODES = Object.freeze(['DEVICE_LOGIN_CONSUMED', 'DEVICE_LOGIN_INCOMPLETE', 'SIGNATURE_LOGIN_DISABLED']);

/**
 * Poll for device login completion via HTTP. The CLI is the requester and the only holder of the
 * device_code; the completed credential is delivered to it once.
 */
export async function pollDeviceLogin(apiClient, deviceCode, onStatus = null) {
  const startTime = Date.now();
  
  while (true) {
    if (Date.now() - startTime > MAX_POLL_TIME_MS) {
      throw new Error('Device login request expired. Please try again.');
    }
    
    try {
      const response = await apiClient.invoke('device_check_status', { device_code: deviceCode }, { allowGuest: true });
      const status = response.message.status;
      
      if (status === 'complete') {
        return {
          user_id: response.message.user_id,
          email: response.message.email || null,
          session_token: response.message.session_token,
          wallet_address: response.message.wallet_address,
          signature: response.message.signature,
          community_id: response.message.community_id,
          token_symbol: response.message.token_symbol,
          // device→OAuth bridge: single-use authorization code (present exactly once
          // when the request carried an oauth ctx) — redeemed at /oauth/token immediately.
          oauth_code: response.message.oauth_code || null,
          oauth_scope: response.message.oauth_scope || null
        };
      }
      
      if (status === 'expired') {
        throw new Error('Device login request expired. Please try again.');
      }
      
      if (onStatus) {
        onStatus(status);
      }
      
      await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL_MS));
    } catch (error) {
      if (TERMINAL_DEVICE_LOGIN_CODES.includes(error.code)) {
        throw error;
      }
      if (error.message.includes('expired') || error.message.includes('timeout')) {
        throw error;
      }
      // Continue polling on other errors
      await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL_MS));
    }
  }
}

/**
 * Device login command
 */
export async function loginDevice(options = {}) {
  // A login without the OAuth leg cannot renew its session: refused unless that is acknowledged by name.
  if (options.oauth === false && !options.acceptNoRenewal) {
    throw new Error(
      '--no-oauth makes a login whose session cannot renew itself: when it ends (24 hours), every command fails until you run "descix login" again. ' +
      'Run "descix login" without it, or add --accept-no-renewal to acknowledge that.'
    );
  }
  const apiClient = new DeSciXApiClient({ baseUrl: options.url });
  
  diag(chalk.cyan('\n🔐 DeSciX Device Login\n'));
  
  const spinner = ora('Requesting device login...').start();
  
  // Ensure we have the base URL resolved
  await apiClient.ensureBaseUrl();
  diag(chalk.gray(`   API: ${apiClient.baseUrl}\n`));
  
  try {
    // Detect workspace root
    let workspaceRoot;
    let foundRoot;

    if (options.workspaceRoot) {
      workspaceRoot = options.workspaceRoot;
      foundRoot = workspaceRoot;
    } else {
      const startDir = process.cwd();
      foundRoot = await WorkspaceConfig.findWorkspaceRoot(startDir);
      workspaceRoot = foundRoot || startDir;
    }

    // OAuth leg (default ON, `--no-oauth` disables). Additive: any
    // failure here warns loudly and the wallet-sig device login proceeds untouched.
    let oauthLeg = null;
    if (options.oauth !== false) {
      try {
        const existingWallet = await WalletFileManager.loadWalletFile(
          WalletFileManager.getProjectWalletPath(workspaceRoot)).catch((e) => { if (e.code === 'WALLET_CORRUPT') return null; throw e; });
        oauthLeg = await prepareOAuthLeg(apiClient, existingWallet, options.scope);
      } catch (e) {
        diag(chalk.yellow(`\n⚠️  OAuth token leg unavailable (${e.message}).`));
        diag(chalk.yellow('   Proceeding without an OAuth login: this session cannot renew itself, so run "descix login" again when it ends.\n'));
      }
    }

    // Request device login (retry ONCE on a stale cached OAuth client_id)
    let request;
    try {
      request = await requestDeviceLogin(apiClient, oauthLeg?.ctx || null);
    } catch (e) {
      if (oauthLeg && /invalid_client/.test(e.message || '')) {
        // Cached client_id no longer registered server-side — re-register and retry.
        oauthLeg.clientId = await oauthLeg.oauthClient.registerOAuthClient(apiClient.baseUrl, {});
        oauthLeg.ctx.client_id = oauthLeg.clientId;
        request = await requestDeviceLogin(apiClient, oauthLeg.ctx);
      } else {
        throw e;
      }
    }

    spinner.succeed('Device login request created');

    diag(chalk.yellow('\n📱 Browser will open automatically...\n'));
    diag(chalk.white('In the browser, you will need to:'));
    diag(chalk.gray('  1. Enter your email address'));
    diag(chalk.gray('  2. Verify your email with the code sent'));
    diag(chalk.gray('  3. Accept the Terms of Service'));
    diag(chalk.gray('  4. Connect your crypto wallet'));
    diag(chalk.gray('  5. Sign the message to prove wallet ownership'));
    diag('');

    spinner.start('Opening browser...');

    // Open browser
    const apiUrl = apiClient.baseUrl;
    const verificationUrl = request.verification_url || `${apiUrl}/wallet?code=${request.user_code}`;
    const opened = await openBrowser(verificationUrl);
    if (opened) {
      spinner.succeed('Browser opened');
      diag(chalk.yellow(`\nURL: ${verificationUrl}\n`));
    } else {
      spinner.warn('Could not open browser automatically');
      diag(chalk.yellow(`\nPlease open: ${verificationUrl}\n`));
    }

    // Poll for completion
    spinner.start('Waiting for authentication...');
    const credentials = await pollDeviceLogin(apiClient, request.device_code, (status) => {
      spinner.text = `Waiting for authentication... (${status})`;
    });

    // Save credentials
    spinner.start('Saving credentials...');
    // Identity (address, signature, community facts) and the login itself (session, user id, OAuth chain) are both
    // this origin's block, written next to any other origin's block (wallet-environment.js); nothing is top level.
    // `signature` is stored only when the platform delivers one (it no longer has to): a session renews from
    // the OAuth chain, not from a wallet signature. No `expiresAt`: a device login reports none, and a
    // session's end is whatever the SERVER says (a renewal stores the exchange's `expires_at`).
    const identity = {
      walletAddress: credentials.wallet_address,
      ...(credentials.signature ? { signature: credentials.signature } : {}),
      tokenSymbol: credentials.token_symbol,
      communityId: credentials.community_id,
      email: credentials.email,
    };
    const loginFields = { userId: credentials.user_id, sessionToken: credentials.session_token };

    // redeem the device-bridge authorization code for the long-lived
    // OAuth pair (design §3) and cache it gcloud-ADC-style in wallet.json. The AS's auth
    // codes are single-use with a ≤60s TTL — redeem BEFORE anything else.
    if (oauthLeg && credentials.oauth_code) {
      try {
        const tokens = await oauthLeg.oauthClient.redeemAuthorizationCode(apiClient.baseUrl, {
          code: credentials.oauth_code,
          clientId: oauthLeg.clientId,
          codeVerifier: oauthLeg.verifier,
        });
        loginFields.oauth = oauthLeg.oauthClient.buildOAuthCredentialBlock({
          clientId: oauthLeg.clientId,
          tokens,
          tokenEndpointBase: apiClient.baseUrl,
        });
      } catch (e) {
        diag(chalk.yellow(`\n⚠️  OAuth code redemption failed: ${e.message}`));
        diag(chalk.yellow('   The device session is valid, but it cannot renew without an OAuth login; re-run "descix login" for one.\n'));
      }
    } else if (oauthLeg && !credentials.oauth_code) {
      diag(chalk.yellow('\n⚠️  Server did not issue an OAuth code (device→OAuth bridge not available).'));
      diag(chalk.yellow('   The device session is valid, but it cannot renew without an OAuth login.\n'));
    }

    const walletPath = WalletFileManager.getProjectWalletPath(workspaceRoot);
    let keptOrigins = [];
    try {
      // Under the wallet lock, like every renewal: a renewal in another process must not overwrite this fresh login.
      const saved = await WalletFileManager.saveLogin(walletPath, { identity, origin: apiClient.baseUrl, login: loginFields });
      keptOrigins = saved.keptOrigins;
      if (saved.corruptBackup) diag(chalk.yellow(`\n   The existing wallet file was corrupt; it was kept as ${saved.corruptBackup} (mode 600).`));
      if (saved.replacedOlderWallet) {
        diag(chalk.yellow(
          `\n   The older CLI's login or identity fields in this wallet file were replaced; the older file is kept as ${saved.olderBackup} (mode 600). ` +
          `An older descix CLI still running against this wallet keeps its login in memory until it restarts, cannot save to this file, ` +
          `and then answers "Authentication required"; its login is not revoked by this command.`));
        if (saved.olderAddress) {
          diag(chalk.yellow(`   The older login belonged to wallet ${shortAddress(saved.olderAddress)}; this login is wallet ${shortAddress(identity.walletAddress)}.`));
        }
      }
    } catch (saveErr) {
      spinner.fail(chalk.red('Login did not complete'));
      if (saveErr.code === 'WALLET_FILE_INVALID') {
        // The browser ceremony succeeded, but the platform returned no usable CLI credential for this
        // account (e.g. an empty wallet address). Say so plainly: nothing was written, and this
        // workspace is NOT logged in on this environment.
        throw Object.assign(new Error(
          `The platform completed the browser sign-in but returned an unusable CLI credential (${saveErr.message}). ` +
          `Nothing was saved and you are NOT logged in on ${apiClient.baseUrl}. ` +
          `This is a platform defect, not something you can fix locally; report it with this message.`
        ), { code: 'UNUSABLE_CLI_CREDENTIAL' });
      }
      // A lock timeout, an unwritable directory, a full disk: the machine's problem, said as itself.
      throw Object.assign(new Error(
        `The browser sign-in succeeded, but this machine could not save it: ${saveErr.message}. ` +
        `You are NOT logged in on ${apiClient.baseUrl}; fix the cause and run "descix login" again.`
      ), { code: 'WALLET_SAVE_FAILED' });
    }

    spinner.succeed(chalk.green('Login successful!'));
    if (loginFields.oauth) {
      diag(chalk.green(`   OAuth login cached for ${apiClient.baseUrl}: your session renews itself without a browser (up to 30 days of inactivity).`));
      diag(chalk.gray(`   Scope: ${loginFields.oauth.scope}`));
    }
    if (keptOrigins.length) diag(chalk.gray(`   Logins for ${keptOrigins.join(', ')} are kept.`));
    diag(chalk.cyan(`\n✅ Credentials saved to:`));
    diag(chalk.gray(`   ${walletPath}\n`));
    
    // Sync auto-purchase apps
    let entitlementsSynced = true;
    spinner.start('Syncing app entitlements...');
    try {
      apiClient.setCredentials({
        userId: credentials.user_id,
        accessToken: credentials.session_token,
        sessionExpiresAt: null,
        walletAddress: credentials.wallet_address,
        signature: credentials.signature || null,
        oauth: loginFields.oauth || null,
        login: null,
      });
      apiClient.walletPath = walletPath;
      
      const syncResponse = await apiClient.invoke('sync_auto_purchases', {}, { allowGuest: false });
      const syncResult = syncResponse.message || syncResponse;
      
      if (syncResult.apps_purchased && syncResult.apps_purchased.length > 0) {
        spinner.succeed(chalk.green(`Synced ${syncResult.apps_purchased.length} app(s)`));
      } else {
        spinner.succeed(chalk.gray('App entitlements up to date'));
      }
    } catch (error) {
      entitlementsSynced = false;
      spinner.warn(chalk.yellow('Could not sync app entitlements'));
      diag(chalk.gray(`   ${error.message}\n`));
    }

    // The help listing's admin hiding reads this cache offline (lib/command-surface-cache.js).
    await refreshCommandSurfaceOrSay(apiClient, (line) => diag(chalk.yellow(`   ${line}`)));

    // DO NOT CLAIM SUCCESS ON A PARTIAL LOGIN, AND DO NOT EXIT 0.
    // Credentials are saved either way, so this is genuinely partial rather than a failed login —
    // but entitlements are what grant app access, so "you can now use all DeSciX CLI commands" is
    // false when the sync failed. A script branching on the exit code is the caller least able to
    // read the yellow warning above, which is why the code is the sharper half of this fix.
    if (!entitlementsSynced) {
      diag(chalk.yellow(
        'Logged in, but app entitlements did NOT sync. Credentials are saved; commands needing an ' +
        'entitlement may fail until you re-run `descix login`.\n'
      ));
      process.exitCode = 1;
      return;
    }

    diag(chalk.white('You can now use all DeSciX CLI commands!\n'));

  } catch (error) {
    spinner.fail(chalk.red('Login failed'));
    console.error(chalk.red(error.message));
    
    if (error.code === 'UNUSABLE_CLI_CREDENTIAL') {
      // The message above is the whole diagnosis; connectivity tips would misdirect.
    } else if (error.message.includes('expired')) {
      diag(chalk.yellow('💡 Tip: Device codes expire after 15 minutes.'));
      diag(chalk.yellow('   Run the login command again to get a new code.\n'));
    } else {
      diag(chalk.yellow('💡 Tip: Make sure you:'));
      diag(chalk.yellow('   - Have an internet connection'));
      diag(chalk.yellow('   - Can access the DeSciX platform'));
      diag(chalk.yellow('   - Complete all steps in the browser'));
      diag(chalk.yellow(`   - API URL is correct: ${apiClient.baseUrl || 'unknown'}`));
      if (apiClient.baseUrl?.includes('localhost')) {
        diag(chalk.yellow('   - Local backend server is running'));
      }
      diag('');
    }
    throw error;
  }
}

/**
 * Direct wallet login command (not yet implemented)
 */
export async function loginWallet() {
  diag(chalk.cyan('\n🔐 DeSciX Wallet Login\n'));
  diag(chalk.yellow('\n⚠️  Direct wallet login requires a Web3 provider.\n'));
  diag(chalk.white('For CLI/MCP, device login is recommended:\n'));
  diag(chalk.cyan('  descix login\n'));
  diag(chalk.gray('This opens your browser where you can connect your wallet.\n'));
  throw new Error('Direct wallet login not yet implemented for CLI. Use device login instead.');
}

/**
 * Renew the session now, from the OAuth login in wallet.json: refresh the access token if it is stale, then
 * exchange it for a session (lib/session-renewal.js, the one owner). No browser and no wallet signature. A
 * login that can no longer renew says why and to run `descix login`.
 */
export async function reconnect() {
  const apiClient = new DeSciXApiClient();
  const spinner = ora('Renewing the session from your OAuth login...').start();

  try {
    await apiClient.ensureInitialized();
    await apiClient.loadCredentials();
    if (!apiClient.credentials) {
      throw new Error('No wallet file found for this workspace. Run "descix login".');
    }
    // No login for THIS origin (or only a pre-per-origin one) is a LOGIN_REQUIRED naming the exact command.
    await apiClient.renewSession();

    spinner.succeed(chalk.green('Session renewed'));
    diag(chalk.gray(`   User:    ${apiClient.credentials.userId}`));
    diag(chalk.gray(`   Expires: ${apiClient.credentials.sessionExpiresAt}\n`));
  } catch (error) {
    spinner.fail(chalk.red('Session renewal failed'));
    console.error(chalk.red(error.message));
    throw error;
  }
}

/**
 * The signed-in account from a validate_session reply. The backend contract is
 * `{ reason, user_id, account: { id, email, username, wallet_address, base_folder_id } }`
 * (Cloud commandHandlers/userCommands.js validate_session, User#accountView). A reply without
 * `account` is a backend that predates that contract: refused by name, never guessed at.
 */
export function accountFromValidateSession(message) {
  const account = message?.account;
  if (!account || typeof account !== 'object' || !account.id) {
    throw new Error(
      'validate_session returned no account (message: ' + JSON.stringify(message ?? null) + '). ' +
      'The backend contract is { reason, user_id, account: { id, email, username, wallet_address, base_folder_id } }; ' +
      'this backend does not serve it.'
    );
  }
  return account;
}

/**
 * Show current authentication status via HTTP
 */
export async function whoami() {
  const apiClient = new DeSciXApiClient();
  
  const spinner = ora('Checking authentication status...').start();
  
  try {
    await requireAuth(apiClient);
    
    const response = await apiClient.invoke('validate_session', {}, { allowGuest: false });
    const account = accountFromValidateSession(response.message);
    
    const walletPath = await WalletFileManager.findWalletFile(process.cwd());
    const walletInfo = walletPath ? await WalletFileManager.loadWalletFile(walletPath) : null;
    const block = walletInfo ? getCredentialBlock(walletInfo, apiClient.baseUrl) : null;
    const isValid = walletInfo ? WalletFileManager.hasValidSession(walletInfo, apiClient.baseUrl) : false;
    
    spinner.succeed(chalk.green('Authentication status'));
    
    diag(chalk.cyan('\n📋 Current Session:\n'));
    diag(chalk.white(`   User ID:    ${account.id}`));
    diag(chalk.white(`   Email:      ${account.email || 'none on the account'}`));
    if (walletInfo) {
      const addr = block?.walletAddress;
      if (addr) diag(chalk.white(`   Wallet:     ${shortAddress(addr)}`));
      if (block?.communityId) {
        diag(chalk.white(`   Community:  ${block.communityId}`));
      }
      if (block?.tokenSymbol) {
        diag(chalk.white(`   Token:      ${block.tokenSymbol}`));
      }
      diag(chalk.white(`   Session:    ${isValid ? chalk.green('Valid') : chalk.red('Expired')}`));
      
      if (block?.expiresAt) {
        const expiresDate = new Date(block.expiresAt);
        const now = new Date();
        if (expiresDate > now) {
          const hoursLeft = Math.round((expiresDate - now) / (1000 * 60 * 60));
          diag(chalk.white(`   Expires:    ${hoursLeft}h remaining`));
        } else {
          diag(chalk.white(`   Expires:    ${chalk.red('Expired')}`));
        }
      }
    }
    
    // Account Details: feature access is entitlement-based (community membership / subscriptions),
    // NOT a custodial balance or a STAKED state — both removed per CEO-D-2026-06-14-DROP-CUSTODIAL-ELIMINATE-STAKED.
    diag(chalk.cyan('\n📊 Account Details:\n'));

    try {
      const purchasesResponse = await apiClient.invoke('fetch_my_purchases', { product_type: 'APP' }, { allowGuest: false });
      const purchases = purchasesResponse.message || {};
      const communities = purchases.communities || [];
      const apps = purchases.apps || purchases.products || [];

      diag(chalk.white(`   Communities: ${communities.length}`));
      diag(chalk.white(`   Apps:        ${apps.length}`));
      if (apps.length > 0) {
        apps.slice(0, 5).forEach(a => {
          const id = a.app_id || a.appId || a.id || a.product_id;
          if (id) diag(chalk.gray(`               - ${id}`));
        });
        if (apps.length > 5) diag(chalk.gray(`               ... and ${apps.length - 5} more`));
      }
    } catch (err) {
      // Ignore purchase fetch errors
    }

    // The help listing's admin hiding reads this cache offline (lib/command-surface-cache.js).
    const surface = await refreshCommandSurfaceOrSay(apiClient, (line) => diag(chalk.yellow(`\n   ${line}`)));
    if (surface) {
      diag(chalk.gray(`\n   Help listing: command surface refreshed for ${surface.apiBase} at ${surface.fetchedAt}`));
    }
    
    diag('');
    
    if (walletInfo && !isValid) {
      diag(chalk.yellow('   ⚠️  Session expired. Run "descix reconnect" to refresh.\n'));
    }
    
  } catch (error) {
    spinner.fail(chalk.red('Failed to check status'));
    console.error(chalk.red(error.message));
    throw error;
  }
}

/**
 * Logout of the CURRENT origin: revoke that origin's OAuth chain server-side (RFC 7009), then remove ITS block from
 * wallet.json. Another origin's login is never touched (there is no `--all`: log out of each origin by running
 * this against it). Revocation kills the whole refresh-token chain so a copied wallet.json cannot keep refreshing
 * after logout. A revocation that cannot be confirmed is reported (and exits 1) but never blocks the local removal.
 * The wallet file itself is deleted only when no origin's login remains.
 */
const OLDER_LOGIN_NOTICE = chalk.yellow(
  '   This wallet file still holds a login or identity fields written by an older descix CLI. This CLI does not use it and did not revoke it. ' +
  "To remove it, run the older CLI's own `descix logout` or delete the wallet file.\n");

export async function logout() {
  const spinner = ora('Logging out...').start();

  try {
    const walletPath = await WalletFileManager.findWalletFile(process.cwd());

    if (!walletPath) {
      spinner.info(chalk.yellow('Not logged in'));
      diag(chalk.gray('\n   No credentials to remove.\n'));
      return;
    }

    const apiClient = new DeSciXApiClient();
    await apiClient.ensureBaseUrl();
    const origin = apiClient.baseUrl;

    // EVERYTHING under the wallet lock: the refresh token is read, revoked and removed in one turn, so a renewal in
    // another process cannot rotate it between the read and the revoke (revoking a spent token revokes nothing useful),
    // and one that starts after finds no login (it must not resurrect a logged-out file). A wallet shared by symlink is
    // changed at its real path.
    const outcome = await WalletFileManager.withLock(walletPath, async () => {
      const current = await WalletFileManager.loadWalletFile(walletPath);
      const block = current ? getCredentialBlock(current, origin) : null;
      if (!block) return { notLoggedIn: true, others: current ? credentialOrigins(current) : [], older: !!current && hasOlderFields(current) };

      if (block.oauth?.refresh_token) {
        spinner.text = 'Revoking OAuth credentials...';
        try {
          const { revokeOAuthToken } = await import('../oauth-client.js');
          await revokeOAuthToken(origin, { token: block.oauth.refresh_token, clientId: block.oauth.client_id });
          diag(chalk.gray(`\n   OAuth refresh-token chain for ${origin} revoked server-side.`));
        } catch (e) {
          // The refresh token is deleted locally either way, so an unconfirmed revocation must be SEEN: until the
          // chain expires on its own (30 days) a copy of this file could still renew. Not a diagnostic line.
          console.error(chalk.yellow(
            `\n   WARNING: the platform did not confirm that your OAuth login was revoked (${e.message}). ` +
            `The credentials are removed from this machine, but a copy of wallet.json made earlier could keep renewing ` +
            `until the login expires (up to 30 days). The local token is gone, so this cannot be retried from here: ` +
            `revoke the login from your DeSciX account's connected apps.`));
          process.exitCode = 1;
        }
      }

      removeCredentialBlock(current, origin);
      const remaining = credentialOrigins(current);
      // An older login left beside the blocks is not this command's to delete (it is never used or revoked here).
      if (remaining.length || hasOlderFields(current)) {
        await WalletFileManager.saveWalletFile(walletPath, current);
        return { left: remaining, older: hasOlderFields(current) };
      }
      const real = await WalletFileManager.realWalletPath(walletPath);
      await fs.unlink(real).catch((e) => { if (e.code !== 'ENOENT') throw e; });
      if (real !== walletPath) await fs.unlink(walletPath).catch((e) => { if (e.code !== 'ENOENT') throw e; });
      return { left: [] };
    });

    if (outcome.notLoggedIn) {
      spinner.info(chalk.yellow(`Not logged in to ${origin}`));
      diag(chalk.gray(`\n   Nothing to remove for ${origin}.${outcome.others.length ? ` Logins for ${outcome.others.join(', ')} are untouched.` : ''}\n`));
      if (outcome.older) diag(OLDER_LOGIN_NOTICE);
      return;
    }
    const left = outcome.left;

    spinner.succeed(chalk.green(`Logged out of ${origin}`));
    diag(left.length
      ? chalk.cyan(`\n✅ Removed the login for ${origin}; logins for ${left.join(', ')} are kept.\n`)
      : outcome.older
        ? chalk.cyan(`\n✅ Removed the login for ${origin}; no 6.x login remains.\n`)
        : chalk.cyan(`\n✅ Removed the login for ${origin}; no login remains, so the wallet file was deleted.\n`));
    if (outcome.older) diag(OLDER_LOGIN_NOTICE);

  } catch (error) {
    spinner.fail(chalk.red('Logout failed'));
    console.error(chalk.red(error.message));
    throw error;
  }
}
