/**
 * Authentication Guard
 * 
 * Enforces authentication requirement for CLI/MCP commands.
 * Unlike the PWA which allows guest browsing, CLI and MCP require authentication.
 */

import chalk from 'chalk';
import { DeSciXApiClient } from './api-client.js';
import { loginCommandFor } from './wallet-environment.js';

/**
 * Require authentication before executing a command
 * @param {DeSciXApiClient} apiClient - API client instance
 * @returns {Promise<Object>} User information if authenticated
 */
export async function requireAuth(apiClient) {
  // Settle (and PRINT) the origin BEFORE the credential check, not after it.
  //
  // MEASURED 2026-08-30: this guard called loadCredentials() directly and exited 1 on a missing
  // credential, so initialize() never ran and the env line never printed. An unauthenticated
  // developer was told "Authentication required" with no statement of WHICH environment they
  // had failed to authenticate against — the exact confusion this contract exists to end, on
  // the path where it is most likely to bite. ensureInitialized() is idempotent, so the later
  // invoke() below re-uses this same initialisation.
  await apiClient.ensureInitialized();

  // Load credentials from wallet file
  await apiClient.loadCredentials();
  
  if (!apiClient.hasCredentials()) {
    console.error(chalk.red('\n  Authentication required.\n'));
    console.error(chalk.white('  Sign in to use this. On first use, signing in also creates your DeSciX account.\n'));
    // The exact command for the RESOLVED origin (the one the line above printed), from the one owner.
    console.error(chalk.cyan(`  Run: ${apiClient.credentials?.login?.command || loginCommandFor(apiClient.baseUrl)}\n`));
    process.exit(1);
  }
  
  // Validate session is still active by calling validate_session via HTTP
  try {
    const response = await apiClient.invoke('validate_session', {}, { allowGuest: false });
    if (response.status === 'OK' && response.message) {
      return response.message;
    }
    throw new Error('Invalid session');
  } catch (error) {
    // A session that could not be renewed already says what to do (try later, or `descix login`, and why):
    // its own words, not the generic "session expired" below.
    if (error.code === 'WALLET_LOCK_TIMEOUT') {
      console.error(chalk.red('\n  Another process running the DeSciX CLI has been renewing this workspace\'s login for too long.\n'));
      console.error(chalk.white('  Wait for it to finish and run the command again. If nothing else is running the DeSciX CLI, remove the stale lock file next to .descix/wallet.json.\n'));
      process.exit(1);
    }
    if (error.name === 'RenewalError') {
      console.error(chalk.red(`\n  ${error.message}\n`));
      process.exit(1);
    }
    if (error.message.includes('expired') || 
        error.message.includes('invalid') || 
        error.message.includes('Authentication required') ||
        error.message.includes('User session invalid')) {
      console.error(chalk.yellow('\n  Session expired or invalid.\n'));
      console.error(chalk.white('  Please sign in again.\n'));
      console.error(chalk.cyan('  Run: descix login\n'));
      process.exit(1);
    }
    // Other errors (network, etc.) - rethrow
    throw error;
  }
}

/**
 * Check if user is authenticated (non-blocking)
 * @param {DeSciXApiClient} apiClient - API client instance
 * @returns {Promise<boolean>} True if authenticated
 */
export async function isAuthenticated(apiClient) {
  try {
    await apiClient.loadCredentials();
    if (!apiClient.hasCredentials()) {
      return false;
    }
    // Try a lightweight check via HTTP
    const response = await apiClient.invoke('validate_session', {}, { allowGuest: false });
    return response.status === 'OK';
  } catch (error) {
    return false;
  }
}

