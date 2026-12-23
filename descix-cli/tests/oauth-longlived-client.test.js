/**
 * WS-HEADLESS-MVP-A1 — CLI-side unit tests for the OAuth long-lived token seams
 * (mcp-oauth-longlived-tokens-design-2026-06-30.md §2.2/§4.1/§4.5).
 *
 * Covers, WITHOUT a live backend (the live loop is proven by a live-DEV CLI run):
 *   - PKCE S256 pair correctness
 *   - the persisted `oauth` credential-block contract + freshness check
 *   - wallet.json: oauth block round-trip + API_KEY alias (read-normalize, write-mirror)
 *   - api-client: gcloud IAM seam REMOVED (anti-regression), OAuth bearer attach,
 *     the silent refresh and refresh failure (now tests/session-renewal.test.js)
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import http from 'http';
import * as fs from 'fs/promises';
import * as path from 'path';
import os from 'os';

import {
  generatePkcePair,
  buildOAuthCredentialBlock,
  isOAuthAccessTokenFresh,
  OOB_REDIRECT_URI,
  DEFAULT_OAUTH_SCOPE,
} from '../lib/oauth-client.js';
import { WalletFileManager } from '../lib/wallet-file.js';
import { DeSciXApiClient } from '../lib/api-client.js';

const WALLET_ADDR = '0x' + 'ab'.repeat(20);

function makeWalletData(extra = {}) {
  return {
    walletAddress: WALLET_ADDR,
    signature: 'sig-' + crypto.randomBytes(6).toString('hex'),
    userId: 'user-1',
    sessionToken: 'session-token-1',
    expiresAt: new Date(Date.now() + 86400000).toISOString(),
    ...extra,
  };
}

async function makeTempWorkspace(walletData) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'descix-oauth-test-'));
  await fs.mkdir(path.join(dir, '.descix'), { recursive: true });
  await WalletFileManager.saveWalletFile(path.join(dir, '.descix', 'wallet.json'), walletData);
  return dir;
}

// ---------------------------------------------------------------------------
test('PKCE: challenge is base64url S256 of verifier', () => {
  const { verifier, challenge } = generatePkcePair();
  const expected = crypto.createHash('sha256').update(verifier).digest('base64url');
  assert.equal(challenge, expected);
  assert.match(verifier, /^[A-Za-z0-9_-]{43}$/); // 32 bytes base64url
  const second = generatePkcePair();
  assert.notEqual(second.verifier, verifier);
});

test('credential block contract + freshness (skew-aware)', () => {
  const block = buildOAuthCredentialBlock({
    clientId: 'client-1',
    tokens: { access_token: 'at', expires_in: 3600, refresh_token: 'rt', scope: DEFAULT_OAUTH_SCOPE },
    tokenEndpointBase: 'https://localhost:4000',
  });
  assert.equal(block.client_id, 'client-1');
  assert.equal(block.token_endpoint, 'https://localhost:4000/oauth/token');
  assert.equal(block.scope, DEFAULT_OAUTH_SCOPE);
  assert.ok(isOAuthAccessTokenFresh(block));

  // Within the 60s skew window => NOT fresh (forces refresh before expiry).
  const nearExpiry = { ...block, access_token_expires_at: new Date(Date.now() + 30000).toISOString() };
  assert.equal(isOAuthAccessTokenFresh(nearExpiry), false);
  assert.equal(isOAuthAccessTokenFresh({}), false);
  assert.equal(isOAuthAccessTokenFresh(null), false);
  assert.equal(OOB_REDIRECT_URI, 'urn:ietf:wg:oauth:2.0:oob');
});

test('wallet.json: oauth block round-trips; API_KEY alias mirrored on save', async () => {
  const oauth = buildOAuthCredentialBlock({
    clientId: 'client-2',
    tokens: { access_token: 'at2', expires_in: 3600, refresh_token: 'rt2', scope: 'mcp:read mcp:tools' },
    tokenEndpointBase: 'https://localhost:4000',
  });
  const data = makeWalletData({ oauth });
  const dir = await makeTempWorkspace(data);
  const loaded = await WalletFileManager.loadFromWorkspace(dir);
  assert.deepEqual(loaded.oauth, oauth);
  // Alias-only rename (§2.5/§7 Q4): signature stays canonical, API_KEY mirrors it.
  assert.equal(loaded.API_KEY, data.signature);
  assert.equal(loaded.signature, data.signature);
});

test('wallet.json: a file authored with ONLY API_KEY normalizes to signature on read', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'descix-oauth-test-'));
  const walletPath = path.join(dir, '.descix', 'wallet.json');
  await fs.mkdir(path.dirname(walletPath), { recursive: true });
  await fs.writeFile(walletPath, JSON.stringify({ walletAddress: WALLET_ADDR, API_KEY: 'the-api-key' }));
  const loaded = await WalletFileManager.loadWalletFile(walletPath);
  assert.ok(loaded, 'API_KEY-only wallet file must validate');
  assert.equal(loaded.signature, 'the-api-key');
});

test('api-client: gcloud IAM seam is GONE (anti-regression, design §2.4 Option 4A)', () => {
  const client = new DeSciXApiClient();
  for (const removed of ['_mintIamBearer', '_isIamGatedOrigin', '_applyIamAuthIfNeeded']) {
    assert.equal(typeof client[removed], 'undefined', `${removed} must stay deleted`);
  }
  assert.equal(typeof client._applyOAuthBearerIfAvailable, 'function');
});

test('api-client: OAuth bearer attached only when a FRESH cached access token exists', () => {
  const client = new DeSciXApiClient();
  client.credentials = { oauth: null };
  const cfg1 = client._applyOAuthBearerIfAvailable({ headers: {} });
  assert.equal(cfg1.headers.Authorization, undefined);

  client.credentials = { oauth: { access_token: 'cached-at', access_token_expires_at: new Date(Date.now() + 600000).toISOString() } };
  const cfg2 = client._applyOAuthBearerIfAvailable({});
  assert.equal(cfg2.headers.Authorization, 'Bearer cached-at');
});

// The silent-refresh and refresh-failure behaviour moved to lib/session-renewal.js and is tested in
// tests/session-renewal.test.js (the refresh persists the rotated pair atomically under the wallet lock; a dead
// chain is a login, never a wallet-signature fallback).
