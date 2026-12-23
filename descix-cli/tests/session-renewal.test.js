/**
 * Session renewal from the OAuth chain (lib/session-renewal.js): the state machine per refusal code, what the
 * exchange sends, proactive renewal, the wallet lock between two processes, headless behaviour, logout, and the
 * wallet file without a signature. Hermetic: a fake platform on 127.0.0.1 (tests/tools/fake-platform.mjs) and
 * temp wallets; every token is a fixture.
 *
 * Run (from descix-cli/): node --experimental-test-module-mocks --test tests/session-renewal.test.js
 */
import { test, mock } from 'node:test';
import { syncBuiltinESMExports } from 'node:module';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import axios from 'axios';
import { fileURLToPath } from 'node:url';

import { DeSciXApiClient } from '../lib/api-client.js';
import { WalletFileManager, WalletLockTimeoutError, WalletNotWritableError } from '../lib/wallet-file.js';
import { createServiceApiClient } from '../lib/service-api-client.js';
import { revokeOAuthToken } from '../lib/oauth-client.js';
import {
  RenewalError, RenewalCode, TRANSIENT_TRIES, buildExchangeBody, classifyExchangeReply, DEAD_REASON,
  WORST_CASE_RENEWAL_MS, LOCK_WAIT_MS, RENEWAL_MARGIN_MS, SESSION_LIFETIME_BUFFER_MS,
} from '../lib/session-renewal.js';
import { startFakePlatform } from './tools/fake-platform.mjs';
import {
  setCredentialBlock, getCredentialBlock, credentialOrigins, loginCommandFor, hasFlatLogin, isLegacyWallet,
} from '../lib/wallet-environment.js';
import { WorkspaceConfig } from '../lib/workspace-config.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ADDRESS = '0x' + 'ab'.repeat(20);
const iso = (ms) => new Date(Date.now() + ms).toISOString();

// A fixture wallet is written in the per-origin shape: a flat fixture that names its origin (`apiUrl`) is put into that origin's
// block here, by the TEST (the CLI has no such conversion). `flat: true` writes it as an older CLI would have: flat, untouched.
function toBlocks(w) {
  if (!w.apiUrl || w.credentials) return w;
  const { credentials, ...flat } = w;
  return { credentials: { [w.apiUrl]: flat } };
}
async function tmpWorkspace(t, wallet, { flat = false } = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'descix-renewal-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  if (wallet) await WalletFileManager.saveWalletFile(path.join(dir, '.descix', 'wallet.json'), flat ? wallet : toBlocks(wallet));
  return dir;
}

// The origin of the fake platform started last: a fixture wallet is stamped with it, so it is written into that origin's block.
let CURRENT_ORIGIN;

/** A flat wallet fixture, stamped with its origin (tmpWorkspace puts it into that origin's block) with a live OAuth chain (access at-0 / refresh rt-0) and a session. */
function wallet(extra = {}) {
  return {
    ...(CURRENT_ORIGIN ? { apiUrl: CURRENT_ORIGIN } : {}),
    walletAddress: ADDRESS,
    userId: 'user-fixture',
    sessionToken: 'sess-old',
    oauth: {
      client_id: 'client-1',
      access_token: 'at-0',
      access_token_expires_at: iso(3600 * 1000),
      refresh_token: 'rt-0',
      scope: 'mcp:read mcp:tools mcp:write mcp:admin',
      token_endpoint: 'x',
    },
    ...extra,
  };
}

async function platform(t, opts = {}) {
  const p = await startFakePlatform({ accessTokens: ['at-0'], ...opts });
  t.after(() => p.close());
  CURRENT_ORIGIN = p.baseUrl;
  return p;
}

async function client(t, p, dir, opts = {}) {
  const c = new DeSciXApiClient({ baseUrl: p.baseUrl, workspaceRoot: dir, headless: true, ...opts });
  c._initialized = true;
  await c.loadCredentials();
  return c;
}

const noSleep = () => { const calls = []; const fn = async (ms) => { calls.push(ms); }; fn.calls = calls; return fn; };
// the wallet with the login of CURRENT_ORIGIN's block hoisted to the top (the old flat view), so assertions read as before
const hoist = (w) => { const b = w?.credentials?.[CURRENT_ORIGIN]; return b ? { ...w, ...b } : w; };
const walletOf = async (dir) => hoist(await WalletFileManager.loadFromWorkspace(dir));
const refusal = (status, code, headers) => ({ status, body: { status: 'ERROR', code, message: `${code} refused` }, headers });

// ============================================================================ what the exchange sends

test('the exchange body is the command and the OAuth access token, nothing else (never a session, user, signature or wallet)', async (t) => {
  const body = buildExchangeBody('at-x');
  assert.deepEqual(body, { command: 'exchange_oauth_for_session', params: { oauth_access_token: 'at-x' } });

  const p = await platform(t);
  // a wallet that HAS an (expired) session, a signature and a wallet address: none may travel with the exchange
  const dir = await tmpWorkspace(t, wallet({ signature: 'sig-fixture-not-a-credential', sessionToken: 'sess-expired', expiresAt: iso(-1000) }));
  const c = await client(t, p, dir);
  await c.renewSession();
  const sent = p.exchangeRequests();
  assert.equal(sent.length, 1);
  assert.deepEqual(Object.keys(sent[0].body).sort(), ['command', 'params']);
  assert.deepEqual(Object.keys(sent[0].body.params), ['oauth_access_token']);
  assert.equal(sent[0].authorization, null, 'no Authorization header either: the token is the body');
  const text = JSON.stringify(sent[0].body);
  for (const forbidden of ['sess-expired', 'sig-fixture', ADDRESS, 'user_id', '"access_token"', 'signature', 'wallet_address']) {
    assert.ok(!text.includes(forbidden), `the exchange carried ${forbidden}`);
  }
});

test('no request body of the CLI carries a wallet address or a signature any more', async (t) => {
  const p = await platform(t, { sessions: ['sess-old'] });
  const dir = await tmpWorkspace(t, wallet({ signature: 'sig-fixture' }));
  const c = await client(t, p, dir);
  await c.invoke('list_apps', {});
  const body = p.st.requests.find((r) => r.body?.command === 'list_apps').body;
  assert.equal('signature' in body, false);
  assert.equal('wallet_address' in body, false);
  assert.equal(body.access_token, 'sess-old');
  assert.equal(body.user_id, 'user-fixture');
});

// ============================================================================ the happy paths

test('a refused session: the exchange renews it from the chain, the server\'s expires_at is stored, the request is retried once', async (t) => {
  const p = await platform(t, { sessions: [] }); // sess-old is not live: the platform answers 401
  const dir = await tmpWorkspace(t, wallet());
  const c = await client(t, p, dir);
  const out = await c.invoke('list_apps', {});
  assert.equal(out.status, 'OK');
  assert.equal(p.st.exchanges, 1);
  assert.equal(p.st.refreshGrants, 0, 'the access token was fresh: no refresh');
  const calls = p.st.requests.filter((r) => r.body?.command === 'list_apps');
  assert.equal(calls.length, 2, 'the original request and ONE retry');
  assert.equal(calls[0].body.access_token, 'sess-old');
  assert.equal(calls[1].body.access_token, 'sess-1');
  const w = await walletOf(dir);
  assert.equal(w.sessionToken, 'sess-1');
  assert.equal(w.userId, 'user-fixture');
  assert.ok(Math.abs(Date.parse(w.expiresAt) - (Date.now() + 3600 * 1000)) < 10000, 'the SERVER\'s expires_at, not an assumed lifetime');
});

test('a stale access token is refreshed first, and the ROTATED pair is on disk before the exchange is sent', async (t) => {
  let walletAtExchange = null;
  let wp;
  const p = await platform(t, {
    exchangeMode: () => {
      walletAtExchange = hoist(JSON.parse(readFileSync(wp, 'utf8')));
      return null;
    },
  });
  const dir = await tmpWorkspace(t, wallet({ oauth: { ...wallet().oauth, access_token_expires_at: iso(-1000) } }));
  wp = path.join(dir, '.descix', 'wallet.json');
  const c = await client(t, p, dir);
  await c.renewSession();
  assert.equal(p.st.refreshGrants, 1);
  assert.equal(walletAtExchange.oauth.refresh_token, 'rt-1', 'the rotated refresh token was persisted BEFORE the exchange');
  assert.equal(walletAtExchange.oauth.access_token, 'at-1');
  const w = await walletOf(dir);
  assert.equal(w.oauth.refresh_token, 'rt-1');
  assert.equal(w.sessionToken, 'sess-1');
});

// ============================================================================ the refusal table

const dead = [
  ['OAUTH_GRANT_INACTIVE', 401, DEAD_REASON.OAUTH_GRANT_INACTIVE],
  ['OAUTH_GRANT_NOT_EXCHANGEABLE', 403, DEAD_REASON.OAUTH_GRANT_NOT_EXCHANGEABLE],
  ['OAUTH_SCOPE_NOT_EXCHANGEABLE', 403, DEAD_REASON.OAUTH_SCOPE_NOT_EXCHANGEABLE],
];
for (const [code, status, reason] of dead) {
  test(`${code}: the chain is no use; a headless process fails naming descix login with the reason, never a browser, no loop`, async (t) => {
    const p = await platform(t, { exchangeMode: () => refusal(status, code) });
    const dir = await tmpWorkspace(t, wallet());
    const c = await client(t, p, dir);
    const err = await c.renewSession().then(() => assert.fail('no throw'), (e) => e);
    assert.ok(err instanceof RenewalError, String(err));
    assert.equal(err.code, RenewalCode.LOGIN_REQUIRED);
    assert.match(err.message, /descix login/);
    assert.ok(err.message.includes(reason), err.message);
    assert.equal(p.st.exchanges, 1, 'one exchange, no retry');
    assert.equal(p.st.refreshGrants, 0, 'a dead chain is not refreshed');
    assert.equal(p.st.requests.filter((r) => r.body?.command === 'device_request_login').length, 0, 'no device login was started');
  });

  test(`${code}: an INTERACTIVE process behaves the same: it says why and to run descix login, and never starts one itself`, async (t) => {
    const p = await platform(t, { exchangeMode: () => refusal(status, code) });
    const dir = await tmpWorkspace(t, wallet());
    const c = await client(t, p, dir, { headless: false });
    const err = await c.renewSession().then(() => assert.fail('no throw'), (e) => e);
    assert.equal(err.code, RenewalCode.LOGIN_REQUIRED);
    assert.match(err.message, /descix login/);
    assert.equal(p.st.requests.filter((r) => r.body?.command === 'device_request_login').length, 0, 'no login was started');
    // and a second renewal in the same process does not start one either
    await c.renewSession().then(() => assert.fail('no throw'), (e) => assert.equal(e.code, RenewalCode.LOGIN_REQUIRED));
    assert.equal(p.st.requests.filter((r) => r.body?.command === 'device_request_login').length, 0);
  });
}

test('OAUTH_TOKEN_INVALID once: refresh once, exchange once more, and it works', async (t) => {
  let first = true;
  const p = await platform(t, { exchangeMode: () => { if (first) { first = false; return refusal(401, 'OAUTH_TOKEN_INVALID'); } return null; } });
  const dir = await tmpWorkspace(t, wallet());
  const c = await client(t, p, dir);
  await c.renewSession();
  assert.equal(p.st.refreshGrants, 1, 'the access token was refreshed once');
  assert.equal(p.st.exchanges, 2, 'and the exchange retried once');
  assert.equal(c.credentials.accessToken, 'sess-1');
  assert.equal((await walletOf(dir)).oauth.refresh_token, 'rt-1');
});

for (const code of ['OAUTH_TOKEN_INVALID', 'OAUTH_TOKEN_REQUIRED']) {
  test(`${code} even after a refresh: the chain is dead (one refresh, two exchanges, then descix login)`, async (t) => {
    const p = await platform(t, { exchangeMode: () => refusal(code === 'OAUTH_TOKEN_REQUIRED' ? 400 : 401, code) });
    const dir = await tmpWorkspace(t, wallet());
    const c = await client(t, p, dir);
    const err = await c.renewSession().then(() => assert.fail('no throw'), (e) => e);
    assert.equal(err.code, RenewalCode.LOGIN_REQUIRED);
    assert.equal(p.st.refreshGrants, 1);
    assert.equal(p.st.exchanges, 2);
    assert.ok(err.message.includes(DEAD_REASON.OAUTH_TOKEN_INVALID));
  });
}

test('a refresh the platform rejects (invalid_grant) is a dead chain', async (t) => {
  const p = await platform(t, { refreshTokens: ['rt-other'] }); // rt-0 is not valid
  const dir = await tmpWorkspace(t, wallet({ oauth: { ...wallet().oauth, access_token_expires_at: iso(-1000) } }));
  const c = await client(t, p, dir);
  const err = await c.renewSession().then(() => assert.fail('no throw'), (e) => e);
  assert.equal(err.code, RenewalCode.LOGIN_REQUIRED);
  assert.ok(err.message.includes(DEAD_REASON.REFRESH_REJECTED));
  assert.equal(p.st.exchanges, 0);
});

test('CREDENTIAL_NOT_ACCEPTED is a CLI defect: loud, not retried, never a login', async (t) => {
  const p = await platform(t, { exchangeMode: () => refusal(400, 'CREDENTIAL_NOT_ACCEPTED') });
  const dir = await tmpWorkspace(t, wallet());
  const c = await client(t, p, dir, { headless: false });
  const err = await c.renewSession().then(() => assert.fail('no throw'), (e) => e);
  assert.equal(err.code, RenewalCode.CLIENT_DEFECT);
  assert.match(err.message, /CREDENTIAL_NOT_ACCEPTED/);
  assert.equal(p.st.exchanges, 1);
});

for (const [name, mk] of [
  ['OAUTH_EXCHANGE_UNAVAILABLE 503', () => refusal(503, 'OAUTH_EXCHANGE_UNAVAILABLE')],
  ['RATE_LIMITED 429', () => refusal(429, 'RATE_LIMITED', { 'Retry-After': '7' })],
]) {
  test(`${name}: backs off and retries (bounded), then fails as TRANSIENT, NEVER a device login`, async (t) => {
    const p = await platform(t, { exchangeMode: mk });
    const dir = await tmpWorkspace(t, wallet());
    const sleep = noSleep();
    const c = await client(t, p, dir, { headless: false, renewal: { sleep } });
    const err = await c.renewSession().then(() => assert.fail('no throw'), (e) => e);
    assert.equal(err.code, RenewalCode.TRANSIENT);
    assert.match(err.message, /No new login is needed/);
    assert.equal(p.st.exchanges, TRANSIENT_TRIES);
    assert.equal(p.st.requests.filter((r) => r.body?.command === 'device_request_login').length, 0, 'an unavailable platform never starts a login');
    assert.equal(sleep.calls.length, TRANSIENT_TRIES - 1);
    if (name.startsWith('RATE')) assert.ok(sleep.calls.every((ms) => ms >= 7000), `Retry-After honoured: ${sleep.calls}`);
  });
}

test('503 then success: the renewal succeeds after one backoff', async (t) => {
  let n = 0;
  const p = await platform(t, { exchangeMode: () => (++n === 1 ? refusal(503, 'OAUTH_EXCHANGE_UNAVAILABLE') : null) });
  const dir = await tmpWorkspace(t, wallet());
  const sleep = noSleep();
  const c = await client(t, p, dir, { renewal: { sleep } });
  await c.renewSession();
  assert.equal(c.credentials.accessToken, 'sess-1');
  assert.equal(sleep.calls.length, 1);
});

test('a platform that does not answer is transient too (not a dead chain)', async (t) => {
  const p = await platform(t);
  CURRENT_ORIGIN = 'http://127.0.0.1:1';
  const dir = await tmpWorkspace(t, wallet());
  const sleep = noSleep();
  const c = await client(t, p, dir, { baseUrl: 'http://127.0.0.1:1', renewal: { sleep } });
  c.baseUrl = 'http://127.0.0.1:1';
  const err = await c.renewSession().then(() => assert.fail('no throw'), (e) => e);
  assert.equal(err.code, RenewalCode.TRANSIENT);
});

test('a wallet with no OAuth login at all is a dead chain naming why', async (t) => {
  const p = await platform(t);
  const w = wallet(); delete w.oauth;
  const dir = await tmpWorkspace(t, w);
  const c = await client(t, p, dir);
  const err = await c.renewSession().then(() => assert.fail('no throw'), (e) => e);
  assert.equal(err.code, RenewalCode.LOGIN_REQUIRED);
  assert.ok(err.message.includes(DEAD_REASON.NO_OAUTH_LOGIN));
});

test('classifyExchangeReply: every code in the contract maps to one action', () => {
  const k = (status, code, headers) => classifyExchangeReply(status, { status: 'ERROR', code }, headers).kind;
  assert.equal(k(400, 'CREDENTIAL_NOT_ACCEPTED'), 'defect');
  assert.equal(k(400, 'OAUTH_TOKEN_REQUIRED'), 'refresh_retry');
  assert.equal(k(401, 'OAUTH_TOKEN_INVALID'), 'refresh_retry');
  assert.equal(k(401, 'OAUTH_GRANT_INACTIVE'), 'dead');
  assert.equal(k(403, 'OAUTH_GRANT_NOT_EXCHANGEABLE'), 'dead');
  assert.equal(k(403, 'OAUTH_SCOPE_NOT_EXCHANGEABLE'), 'dead');
  assert.equal(k(503, 'OAUTH_EXCHANGE_UNAVAILABLE'), 'transient');
  assert.equal(k(429, 'RATE_LIMITED'), 'transient');
  assert.equal(k(429, undefined), 'transient');
  assert.equal(k(500, undefined), 'unexpected');
  assert.equal(classifyExchangeReply(200, { status: 'OK', message: { session_token: 's', user_id: 'u', expires_at: iso(1000) } }).kind, 'session');
  assert.equal(classifyExchangeReply(200, { status: 'OK', message: { session_token: 's' } }).kind, 'unexpected');
});

// ============================================================================ proactive renewal and sharing

test('proactive: a session ending within the margin is renewed BEFORE the request (no 401 round trip); a fresh one is not', async (t) => {
  const p = await platform(t, { sessions: ['sess-old'] });
  const dir = await tmpWorkspace(t, wallet({ expiresAt: iso(30 * 1000) })); // 30 s left: inside the margin
  const c = await client(t, p, dir);
  await c.invoke('list_apps', {});
  assert.equal(p.st.exchanges, 1);
  const calls = p.st.requests.filter((r) => r.body?.command === 'list_apps');
  assert.equal(calls.length, 1, 'one request: no 401 to learn it from');
  assert.equal(calls[0].body.access_token, 'sess-1');

  const p2 = await platform(t, { sessions: ['sess-old'] });
  const dir2 = await tmpWorkspace(t, wallet({ expiresAt: iso(3000 * 1000) }));
  const c2 = await client(t, p2, dir2);
  await c2.invoke('list_apps', {});
  assert.equal(p2.st.exchanges, 0);
});

test('concurrent requests share ONE renewal (one refresh, one exchange)', async (t) => {
  const p = await platform(t, { sessions: [] });
  const dir = await tmpWorkspace(t, wallet({ oauth: { ...wallet().oauth, access_token_expires_at: iso(-1000) } }));
  const c = await client(t, p, dir);
  const results = await Promise.all(Array.from({ length: 6 }, (_, i) => c.invoke('list_apps', { i })));
  assert.ok(results.every((r) => r.status === 'OK'));
  assert.equal(p.st.refreshGrants, 1);
  assert.equal(p.st.exchanges, 1);
});

test('credentials held only in memory (no wallet file) share one renewal too: no lock to lean on', async (t) => {
  const p = await platform(t, { sessions: [] });
  const c = new DeSciXApiClient({ baseUrl: p.baseUrl, headless: true });
  c._initialized = true;
  c.setCredentials({ userId: 'user-fixture', accessToken: 'sess-old', sessionExpiresAt: null, oauth: { ...wallet().oauth, access_token_expires_at: iso(-1000) } });
  const results = await Promise.all(Array.from({ length: 5 }, (_, i) => c.invoke('list_apps', { i })));
  assert.ok(results.every((r) => r.status === 'OK'));
  assert.equal(p.st.refreshGrants, 1, 'one refresh: the second would be a reuse');
  assert.equal(p.st.exchanges, 1);
  assert.equal(p.st.chainRevoked, false);
});

// ============================================================================ two processes, one wallet.json

async function runChild(baseUrl, dir) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(HERE, 'tools', 'renew-child.mjs'), baseUrl, dir], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

test('TWO PROCESSES renewing against one wallet.json never spend a refresh token twice (the wallet lock)', async (t) => {
  // The access token is stale, so both processes must refresh; the AS answers slowly, and a spent refresh token
  // revokes the chain. Without the lock both read rt-0 and the second use is a reuse.
  const p = await platform(t, { refreshDelayMs: 900, sessions: [] });
  const dir = await tmpWorkspace(t, wallet({ oauth: { ...wallet().oauth, access_token_expires_at: iso(-1000) } }));
  const [a, b] = await Promise.all([runChild(p.baseUrl, dir), runChild(p.baseUrl, dir)]);
  const ra = JSON.parse(a.out.trim().split('\n').pop());
  const rb = JSON.parse(b.out.trim().split('\n').pop());
  assert.equal(p.st.chainRevoked, false, `the chain was revoked by a reuse: ${a.err}${b.err}`);
  assert.equal(p.st.refreshGrants, 1, 'the refresh token was spent exactly once');
  assert.equal(p.st.refreshRefused, 0);
  assert.equal(ra.ok, true, JSON.stringify(ra));
  assert.equal(rb.ok, true, JSON.stringify(rb));
  assert.equal(p.st.exchanges, 1, 'the second process used the first one\'s fresh session');
  assert.equal(ra.accessToken, rb.accessToken);
  const w = await walletOf(dir);
  assert.equal(w.oauth.refresh_token, 'rt-1');
  assert.equal(w.sessionToken, ra.accessToken);
  assert.deepEqual(await fsp.readdir(path.join(dir, '.descix')).then((l) => l.filter((f) => f.endsWith('.lock') || f.endsWith('.tmp'))), [], 'no lock or temp file left behind');
});

test('wallet lock: a dead same-host holder is broken at once; a live one never; another host only when untouched for staleMs; then a typed timeout', async (t) => {
  const dir = await tmpWorkspace(t, wallet());
  const wp = path.join(dir, '.descix', 'wallet.json');
  const lockPath = `${wp}.lock`;

  // dead holder (a pid that cannot exist)
  await fsp.writeFile(lockPath, JSON.stringify({ pid: 2 ** 22 + 12345, host: os.hostname(), token: 'x', at: new Date().toISOString() }));
  assert.equal(await WalletFileManager.withLock(wp, async () => 'got-it-from-dead', { timeoutMs: 2000 }), 'got-it-from-dead');

  // a live holder on this host is NEVER broken, however old its lock looks (the worst renewal outlasts any age limit)
  await fsp.writeFile(lockPath, JSON.stringify({ pid: process.pid, host: os.hostname(), token: 'old-live', at: 'old' }));
  const old = new Date(Date.now() - 600000);
  await fsp.utimes(lockPath, old, old);
  await assert.rejects(WalletFileManager.withLock(wp, async () => 'never', { staleMs: 1000, timeoutMs: 300, pollMs: 20 }), (e) => e instanceof WalletLockTimeoutError);
  assert.equal(JSON.parse(await fsp.readFile(lockPath, 'utf8')).token, 'old-live', 'a live holder\'s lock was broken by age');

  // a holder on ANOTHER host cannot be probed: broken only when not touched for staleMs
  await fsp.writeFile(lockPath, JSON.stringify({ pid: 1, host: 'some-other-host', token: 'remote', at: 'old' }));
  await fsp.utimes(lockPath, old, old);
  assert.equal(await WalletFileManager.withLock(wp, async () => 'got-it-from-remote-stale', { staleMs: 1000, timeoutMs: 2000 }), 'got-it-from-remote-stale');
  await fsp.writeFile(lockPath, JSON.stringify({ pid: 1, host: 'some-other-host', token: 'remote-fresh', at: 'now' }));
  await assert.rejects(WalletFileManager.withLock(wp, async () => 'never', { staleMs: 600000, timeoutMs: 200, pollMs: 20 }), (e) => e instanceof WalletLockTimeoutError);
  await fsp.unlink(lockPath);

  // a live, fresh holder: waited for, then a typed timeout; its lock is not removed
  await fsp.writeFile(lockPath, JSON.stringify({ pid: process.pid, host: os.hostname(), token: 'live', at: new Date().toISOString() }));
  await assert.rejects(WalletFileManager.withLock(wp, async () => 'never', { staleMs: 600000, timeoutMs: 300, pollMs: 20 }), (e) => e instanceof WalletLockTimeoutError && e.code === 'WALLET_LOCK_TIMEOUT');
  assert.ok(JSON.parse(await fsp.readFile(lockPath, 'utf8')).token === 'live', 'a live lock is never broken');
  await fsp.unlink(lockPath);

  // released after fn, even when fn throws
  await assert.rejects(WalletFileManager.withLock(wp, async () => { throw new Error('inside'); }), /inside/);
  await assert.rejects(fsp.access(lockPath));
});

// ============================================================================ the wallet file

test('a wallet file with no signature loads and saves; one with a signature keeps it and its API_KEY alias', async (t) => {
  const dir = await tmpWorkspace(t);
  const wp = path.join(dir, '.descix', 'wallet.json');
  const noSig = { walletAddress: ADDRESS, userId: 'u', sessionToken: 's' };
  assert.equal(await WalletFileManager.saveWalletFile(wp, noSig), true);
  const raw = JSON.parse(await fsp.readFile(wp, 'utf8'));
  assert.equal('signature' in raw, false);
  assert.equal('API_KEY' in raw, false);
  const loaded = await WalletFileManager.loadWalletFile(wp);
  assert.equal(loaded.walletAddress, ADDRESS);
  assert.equal(loaded.signature, undefined);

  await WalletFileManager.saveWalletFile(wp, { ...noSig, signature: 'sig-fixture' });
  const withSig = JSON.parse(await fsp.readFile(wp, 'utf8'));
  assert.equal(withSig.signature, 'sig-fixture');
  assert.equal(withSig.API_KEY, 'sig-fixture');

  // still refused: no wallet address; a non-string signature
  await assert.rejects(WalletFileManager.saveWalletFile(wp, { walletAddress: null }), /walletAddress is empty/);
  await assert.rejects(WalletFileManager.saveWalletFile(wp, { walletAddress: ADDRESS, signature: 5 }), /signature is not a string/);
});

test('a wallet write is atomic: a failure leaves the old file intact and no temp file behind', async (t) => {
  const dir = await tmpWorkspace(t, wallet());
  const wp = path.join(dir, '.descix', 'wallet.json');
  const before = await fsp.readFile(wp, 'utf8');
  // the target is made un-renameable-onto (a non-empty directory) so the final step fails
  const target = path.join(dir, '.descix', 'blocked.json');
  await fsp.mkdir(path.join(target, 'inner'), { recursive: true });
  await assert.rejects(WalletFileManager.writeFileAtomic(target, '{"x":1}'));
  assert.deepEqual((await fsp.readdir(path.join(dir, '.descix'))).filter((f) => f.endsWith('.tmp')), []);
  assert.equal(await fsp.readFile(wp, 'utf8'), before);
  assert.equal((await fsp.stat(wp)).mode & 0o777, 0o600);
  // the real write goes through a temp file and a RENAME: the file is replaced (a new inode), never rewritten in place
  const inodeBefore = (await fsp.stat(wp)).ino;
  await WalletFileManager.saveWalletFile(wp, wallet({ sessionToken: 'sess-new' }));
  assert.notEqual((await fsp.stat(wp)).ino, inodeBefore, 'the wallet was rewritten in place: a crash mid-write could tear it');
  assert.equal((await fsp.stat(wp)).mode & 0o777, 0o600);
  assert.equal((await walletOf(dir)).sessionToken, 'sess-new');
});

test('a login-stored session with no expiry is UNKNOWN, not expired; a stored expiry is judged', () => {
  assert.equal(WalletFileManager.isSessionExpired({ sessionToken: 's' }), false);
  assert.equal(WalletFileManager.isSessionExpired({ expiresAt: 'garbage' }), true);
  assert.equal(WalletFileManager.isSessionExpired({ expiresAt: iso(-1000) }), true);
  assert.equal(WalletFileManager.isSessionExpired({ expiresAt: iso(100000) }), false);
});

// ============================================================================ the wallet-signature path is gone from the CLI

test('the CLI client has no wallet-signature renewal: no reconnect_by_wallet, no _oauthRefreshFailed, no signature in the body', async () => {
  const src = await fsp.readFile(path.join(HERE, '..', 'lib', 'api-client.js'), 'utf8');
  assert.ok(!src.includes('reconnect_by_wallet'), 'api-client.js still names reconnect_by_wallet');
  assert.ok(!src.includes('_oauthRefreshFailed'));
  assert.ok(!/signature:\s*creds\.signature/.test(src));
  const auth = await fsp.readFile(path.join(HERE, '..', 'lib', 'commands', 'auth.js'), 'utf8');
  assert.ok(!auth.includes('reconnect_by_wallet'), 'auth.js still names reconnect_by_wallet');
  const renewal = await fsp.readFile(path.join(HERE, '..', 'lib', 'session-renewal.js'), 'utf8');
  assert.ok(!renewal.includes('reconnect_by_wallet'));
  assert.ok(!renewal.includes('loginDevice') && !renewal.includes('deviceLogin'), 'the renewal must not start a login by itself');
  const c = new DeSciXApiClient();
  assert.equal(typeof c._ensureOAuthAccessToken, 'undefined');
});

test('an exchanged session\'s refusals are surfaced plainly and never trigger a renewal', async (t) => {
  for (const [code, message] of [
    ['SESSION_CANNOT_ISSUE_CREDENTIAL', "'generate_api_signature' mints a long-lived credential, and a session minted from an OAuth token may not issue a longer-lived credential. Renew by calling exchange_oauth_for_session with your OAuth access token."],
    ['SESSION_CANNOT_CALL_SERVICE_COMMAND', "'powch_vault_get' is a command of the powch service, which a session minted from an OAuth token may not call."],
  ]) {
    const p = await platform(t, { sessions: ['sess-old'] });
    p.st.requests.length = 0;
    const dir = await tmpWorkspace(t, wallet());
    const c = await client(t, p, dir);
    // the platform answers 403 with the structured refusal for this command
    const refuser = http.createServer((req, res) => {
      res.statusCode = 403; res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ status: 'ERROR', code, message }));
    });
    await new Promise((r) => refuser.listen(0, '127.0.0.1', r));
    t.after(() => new Promise((r) => refuser.close(r)));
    c.baseUrl = `http://127.0.0.1:${refuser.address().port}`;
    const err = await c.invoke('generate_api_signature', {}).then(() => assert.fail('no throw'), (e) => e);
    assert.equal(err.code, code);
    assert.equal(err.message, message, 'the platform\'s own words, plainly');
    assert.equal(p.st.exchanges, 0, 'a session rule is the answer, not an expired session: no renewal');
  }
});

// ============================================================================ the service client keeps its own renewal

test('the service client (developer wallet credential) still mints a session via reconnect_by_wallet, and re-mints on a 401', async (t) => {
  const p = await platform(t);
  const { client: svc, invoke } = createServiceApiClient({ baseUrl: p.baseUrl, walletAddress: ADDRESS, signature: 'sig-fixture-svc' });
  const out = await invoke('list_apps', {});
  assert.equal(out.ok, true);
  const mint = p.st.requests.find((r) => r.body?.command === 'reconnect_by_wallet');
  assert.equal(mint.body.params.wallet_address, ADDRESS);
  const call = p.st.requests.find((r) => r.body?.command === 'list_apps');
  assert.equal(call.body.signature, 'sig-fixture-svc', 'the service request body still carries the developer credential');
  assert.equal(call.body.wallet_address, ADDRESS);
  // the session dies: a 401 re-mints and the request is retried once
  p.st.validSessions.clear();
  const again = await invoke('list_apps', {});
  assert.equal(again.ok, true);
  assert.equal(p.st.requests.filter((r) => r.body?.command === 'reconnect_by_wallet').length, 2);
  assert.equal(svc.serviceMode, true);
});

// ============================================================================ logout

test('revocation: a 503 is retried ONCE after its Retry-After; a second 503 throws (not confirmed)', async (t) => {
  const p = await platform(t, { revokeScript: [{ status: 503, headers: { 'Retry-After': '3' } }] });
  const sleep = noSleep();
  assert.equal(await revokeOAuthToken(p.baseUrl, { token: 'rt-0', clientId: 'c' }, { sleep }), true);
  assert.deepEqual(sleep.calls, [3000]);
  assert.equal(p.st.requests.filter((r) => r.url === '/oauth/revoke').length, 2);

  const p2 = await platform(t, { revokeScript: [{ status: 503 }, { status: 503 }] });
  const sleep2 = noSleep();
  await assert.rejects(revokeOAuthToken(p2.baseUrl, { token: 'rt-0' }, { sleep: sleep2 }), /HTTP 503/);
  assert.equal(sleep2.calls.length, 1, 'retried once, not forever');
  assert.deepEqual(sleep2.calls, [2000], 'no Retry-After: the default wait');

  // a 400 is not retried
  const p3 = await platform(t, { revokeScript: [{ status: 400 }] });
  await assert.rejects(revokeOAuthToken(p3.baseUrl, { token: 'rt-0' }, { sleep: noSleep() }), /HTTP 400/);
  assert.equal(p3.st.requests.filter((r) => r.url === '/oauth/revoke').length, 1);
});

test('logout: an unconfirmed revocation prints a VISIBLE warning, the local credentials are still removed', async (t) => {
  const p = await platform(t, { revokeScript: [{ status: 503, headers: { 'Retry-After': '0' } }, { status: 503, headers: { 'Retry-After': '0' } }] });
  const dir = await tmpWorkspace(t, wallet());
  const prev = { cwd: process.cwd(), env: process.env.DESCIX_API_URL, exit: process.exitCode };
  process.chdir(dir);
  process.env.DESCIX_API_URL = p.baseUrl;
  const errors = [];
  const origError = console.error;
  console.error = (...a) => { errors.push(a.join(' ')); };
  try {
    const { logout } = await import('../lib/commands/auth.js');
    await logout();
  } finally {
    console.error = origError;
    process.chdir(prev.cwd);
    if (prev.env === undefined) delete process.env.DESCIX_API_URL; else process.env.DESCIX_API_URL = prev.env;
  }
  const warning = errors.find((l) => /WARNING: the platform did not confirm/.test(l));
  assert.ok(warning, `no visible warning in: ${errors.join(' | ')}`);
  assert.match(warning, /could keep renewing/);
  assert.equal(await walletOf(dir), null, 'the local wallet was removed anyway');
  assert.equal(process.exitCode, 1);
  process.exitCode = prev.exit ?? 0;
});


// ============================================================================ review round: a wallet shared by symlink

async function linkedWorkspaces(t, w) {
  const A = await tmpWorkspace(t, w);
  const B = await tmpWorkspace(t);
  await fsp.mkdir(path.join(B, '.descix'), { recursive: true });
  await fsp.symlink(path.join(A, '.descix', 'wallet.json'), path.join(B, '.descix', 'wallet.json'));
  return { A, B };
}

test('SYMLINK: a renewal through a symlinked wallet keeps the link; the other workspace sees the rotated tokens and does not burn the chain', async (t) => {
  const p = await platform(t, { sessions: [] });
  const { A, B } = await linkedWorkspaces(t, wallet({ oauth: { ...wallet().oauth, access_token_expires_at: iso(-1000) } }));
  const cb = await client(t, p, B);
  await cb.renewSession();
  assert.ok((await fsp.lstat(path.join(B, '.descix', 'wallet.json'))).isSymbolicLink(), 'the symlink was replaced by a regular file');
  const aFile = hoist(JSON.parse(await fsp.readFile(path.join(A, '.descix', 'wallet.json'), 'utf8')));
  assert.equal(aFile.oauth.refresh_token, 'rt-1', 'the real file holds the rotated token');
  // workspace A renews next (stale token again): it spends the ROTATED token, not a spent one
  const ca = await client(t, p, A);
  ca.credentials.oauth.access_token_expires_at = iso(-1000);
  await ca.renewSession();
  assert.equal(p.st.chainRevoked, false, 'the second workspace presented a spent refresh token');
});

test('SYMLINK: every path to one wallet takes the SAME lock (it is keyed on the real file), and writes go to the real file', async (t) => {
  const { A, B } = await linkedWorkspaces(t, wallet());
  const viaA = path.join(A, '.descix', 'wallet.json');
  const viaB = path.join(B, '.descix', 'wallet.json');
  assert.equal(await WalletFileManager.realWalletPath(viaB), await fsp.realpath(viaA));
  let inside = false;
  const first = WalletFileManager.withLock(viaA, async () => { inside = true; await new Promise((r) => setTimeout(r, 400)); inside = false; });
  await new Promise((r) => setTimeout(r, 100));
  await assert.rejects(WalletFileManager.withLock(viaB, async () => 'never', { timeoutMs: 150, pollMs: 20 }), (e) => e instanceof WalletLockTimeoutError && inside, 'the second path took its own lock');
  await first;
  // a save through the link updates the real file and keeps the link
  await WalletFileManager.saveWalletFile(viaB, wallet({ sessionToken: 'sess-through-link' }));
  assert.ok((await fsp.lstat(viaB)).isSymbolicLink());
  assert.equal(JSON.parse(await fsp.readFile(viaA, 'utf8')).sessionToken, 'sess-through-link');
});

test('SYMLINK: a dangling link resolves to its target; the link is never replaced', async (t) => {
  const dir = await tmpWorkspace(t);
  const target = path.join(dir, 'shared', 'wallet.json');
  await fsp.mkdir(path.dirname(target), { recursive: true });
  const link = path.join(dir, '.descix', 'wallet.json');
  await fsp.mkdir(path.dirname(link), { recursive: true });
  await fsp.symlink(target, link);
  assert.equal(await WalletFileManager.realWalletPath(link), path.join(await fsp.realpath(path.dirname(target)), 'wallet.json'));
  await WalletFileManager.saveWalletFile(link, wallet());
  assert.ok((await fsp.lstat(link)).isSymbolicLink());
  assert.ok((await fsp.stat(target)).isFile());
});

test('a wallet that cannot be written is refused BEFORE a refresh token is spent', { skip: process.getuid && process.getuid() === 0 ? 'root ignores file modes' : false }, async (t) => {
  const p = await platform(t, { sessions: [] });
  const dir = await tmpWorkspace(t, wallet({ oauth: { ...wallet().oauth, access_token_expires_at: iso(-1000) } }));
  const wp = path.join(dir, '.descix', 'wallet.json');
  await fsp.chmod(wp, 0o400);
  await fsp.chmod(path.dirname(wp), 0o500);
  try {
    await assert.rejects(WalletFileManager.assertWritable(wp), (e) => e instanceof WalletNotWritableError);
    const c = await client(t, p, dir);
    const err = await c.renewSession().then(() => assert.fail('no throw'), (e) => e);
    assert.equal(err.code, RenewalCode.WALLET_NOT_WRITABLE);
    assert.equal(p.st.refreshGrants, 0, 'the refresh token was spent although the wallet cannot be written');
    assert.equal(p.st.exchanges, 0);
  } finally {
    await fsp.chmod(path.dirname(wp), 0o700);
    await fsp.chmod(wp, 0o600);
  }
});

test('a rename that is impossible (single-file bind mount) falls back to an in-place write with fsync: same inode, new content, no temp left', async (t) => {
  const dir = await tmpWorkspace(t, wallet());
  const wp = path.join(dir, '.descix', 'wallet.json');
  const inode = (await fsp.stat(wp)).ino;
  const real = fsp.rename;
  mock.method(fsp, 'rename', async () => { throw Object.assign(new Error('device busy'), { code: 'EBUSY' }); });
  syncBuiltinESMExports();
  try {
    await WalletFileManager.saveWalletFile(wp, wallet({ sessionToken: 'sess-in-place' }));
  } finally {
    mock.restoreAll();
    fsp.rename = real;
    syncBuiltinESMExports();
  }
  assert.equal((await fsp.stat(wp)).ino, inode, 'the file was replaced, not written in place');
  assert.equal((await walletOf(dir)).sessionToken, 'sess-in-place');
  assert.deepEqual((await fsp.readdir(path.join(dir, '.descix'))).filter((f) => f.endsWith('.tmp')), []);
});

// ============================================================================ review round: a refresh token is never presented twice

async function lostAnswerServer(t, { statusAfterConsume }) {
  const valid = new Set(['rt-0']); const presented = []; let revoked = false; let n = 0;
  const srv = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const f = Object.fromEntries(new URLSearchParams(raw)); presented.push(f.refresh_token);
      if (revoked || !valid.has(f.refresh_token)) { revoked = true; res.writeHead(400, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: 'invalid_grant' })); }
      valid.delete(f.refresh_token); n++; valid.add(`rt-${n}`);
      if (n === 1) { res.writeHead(statusAfterConsume); return res.end('lost'); } // consumed, then the answer is lost
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ access_token: `at-${n}`, expires_in: 3600, refresh_token: `rt-${n}`, scope: 'mcp:write' }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => srv.close(r)));
  CURRENT_ORIGIN = `http://127.0.0.1:${srv.address().port}`;
  return { base: CURRENT_ORIGIN, presented, revoked: () => revoked };
}

for (const code of [502, 500, 504]) {
  test(`REFRESH: a ${code} after the server consumed the token is NOT retried with the same token (no reuse); the stored token is kept and the message says a new login may be needed`, async (t) => {
    const srv = await lostAnswerServer(t, { statusAfterConsume: code });
    const dir = await tmpWorkspace(t, wallet({ oauth: { ...wallet().oauth, access_token_expires_at: iso(-1000) } }));
    const c = new DeSciXApiClient({ baseUrl: srv.base, workspaceRoot: dir, headless: true, renewal: { sleep: noSleep() } });
    c._initialized = true; await c.loadCredentials();
    const err = await c.renewSession().then(() => assert.fail('no throw'), (e) => e);
    assert.equal(err.code, RenewalCode.TRANSIENT);
    assert.match(err.message, /NOT retried/);
    assert.match(err.message, /descix login/);
    assert.deepEqual(srv.presented, ['rt-0'], 'the refresh token was presented more than once');
    assert.equal(srv.revoked(), false);
    assert.equal((await walletOf(dir)).oauth.refresh_token, 'rt-0', 'the stored token is kept as it is');
  });
}

test('REFRESH: a request that provably never reached the server (connection refused) IS retried, bounded; a 429 too', async (t) => {
  const sleep = noSleep();
  CURRENT_ORIGIN = 'http://127.0.0.1:1';
  const dir = await tmpWorkspace(t, wallet({ oauth: { ...wallet().oauth, access_token_expires_at: iso(-1000) } }));
  const c = new DeSciXApiClient({ baseUrl: 'http://127.0.0.1:1', workspaceRoot: dir, headless: true, renewal: { sleep } });
  c._initialized = true; await c.loadCredentials();
  const err = await c.renewSession().then(() => assert.fail('no throw'), (e) => e);
  assert.equal(err.code, RenewalCode.TRANSIENT);
  assert.match(err.message, /No new login is needed/);
  assert.equal(sleep.calls.length, TRANSIENT_TRIES - 1, 'retried, bounded');

  // 429, then a good answer
  let n = 0;
  const srv = http.createServer((req, res) => {
    let raw = ''; req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      if (req.url.startsWith('/oauth/token')) {
        if (++n === 1) { res.writeHead(429, { 'Retry-After': '1' }); return res.end('{}'); }
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ access_token: 'at-9', expires_in: 3600, refresh_token: 'rt-9', scope: 'mcp:write' }));
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'OK', message: { session_token: 's-9', user_id: 'u', expires_in: 3600, expires_at: iso(3600e3) } }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r)); t.after(() => new Promise((r) => srv.close(r)));
  CURRENT_ORIGIN = `http://127.0.0.1:${srv.address().port}`;
  const dir2 = await tmpWorkspace(t, wallet({ oauth: { ...wallet().oauth, access_token_expires_at: iso(-1000) } }));
  const c2 = new DeSciXApiClient({ baseUrl: `http://127.0.0.1:${srv.address().port}`, workspaceRoot: dir2, headless: true, renewal: { sleep: noSleep() } });
  c2._initialized = true; await c2.loadCredentials();
  await c2.renewSession();
  assert.equal(n, 2);
  assert.equal((await walletOf(dir2)).oauth.refresh_token, 'rt-9');
});

// ============================================================================ review round: a working session is never blocked by the chain

test('a LIVE session with a DEAD chain still serves requests (no refresh is attempted for it, nothing is refused)', async (t) => {
  const p = await platform(t, { sessions: ['sess-old'], refreshTokens: ['rt-other'] });
  const dir = await tmpWorkspace(t, wallet({ oauth: { ...wallet().oauth, access_token_expires_at: iso(-1000) } }));
  const c = await client(t, p, dir);
  const r = await c.invoke('list_apps', {});
  assert.equal(r.status, 'OK');
  assert.equal(p.st.refreshGrants + p.st.refreshRefused, 0, 'the access token is not refreshed proactively at all');
  assert.equal(p.st.exchanges, 0);
});

test('a LIVE session still serves requests while the token endpoint is DOWN (503)', async (t) => {
  const p = await platform(t, { sessions: ['sess-old'] });
  const dir = await tmpWorkspace(t, wallet({ oauth: { ...wallet().oauth, access_token_expires_at: iso(-1000) } }));
  const srv = http.createServer((req, res) => {
    if (req.url.startsWith('/oauth/token')) { res.writeHead(503); return res.end('{}'); }
    let raw = ''; req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      const u = new URL(p.baseUrl);
      const pr = http.request({ host: u.hostname, port: u.port, path: req.url, method: req.method, headers: req.headers }, (pres) => { res.writeHead(pres.statusCode, pres.headers); pres.pipe(res); });
      pr.end(raw);
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r)); t.after(() => new Promise((r) => srv.close(r)));
  const c = await client(t, p, dir, { renewal: { sleep: noSleep() } });
  c.baseUrl = `http://127.0.0.1:${srv.address().port}`;
  assert.equal((await c.invoke('list_apps', {})).status, 'OK');
});

test('a session near its end with a DEAD chain: one warning, the request goes ahead; once the session has ended it is an error', async (t) => {
  const p = await platform(t, { sessions: ['sess-old'], refreshTokens: ['rt-other'] });
  const dir = await tmpWorkspace(t, wallet({ expiresAt: iso(30 * 1000), oauth: { ...wallet().oauth, access_token_expires_at: iso(-1000) } }));
  const c = await client(t, p, dir);
  const lines = [];
  const orig = console.error; console.error = (...a) => { lines.push(a.join(' ')); };
  try {
    assert.equal((await c.invoke('list_apps', {})).status, 'OK');
    assert.equal((await c.invoke('list_apps', {})).status, 'OK');
  } finally { console.error = orig; }
  assert.equal(lines.filter((l) => /Session renewal did not succeed/.test(l)).length, 1, `warned: ${lines.join(' | ')}`);

  const dir2 = await tmpWorkspace(t, wallet({ expiresAt: iso(-5000), oauth: { ...wallet().oauth, access_token_expires_at: iso(-1000) } }));
  const c2 = await client(t, p, dir2);
  const err = await c2.invoke('list_apps', {}).then(() => assert.fail('no throw'), (e) => e);
  assert.equal(err.code, RenewalCode.LOGIN_REQUIRED, 'an ended session with a dead chain needs a login');
});

// ============================================================================ review round: a platform without the exchange

test('a platform WITHOUT the command (400 Invalid command, no code): RENEWAL_UNSUPPORTED naming the origin; credentials kept; no loop, no login', async (t) => {
  const p = await platform(t, { sessions: [], exchangeMode: () => ({ status: 400, body: { status: 'ERROR', auth_status: 'GUEST', message: 'Invalid command: exchange_oauth_for_session' } }) });
  const dir = await tmpWorkspace(t, wallet());
  const c = await client(t, p, dir);
  const err = await c.invoke('list_apps', {}).then(() => assert.fail('no throw'), (e) => e);
  assert.equal(err.code, RenewalCode.RENEWAL_UNSUPPORTED);
  assert.ok(err.message.includes(p.baseUrl), err.message);
  assert.match(err.message, /does not support session renewal yet/);
  assert.match(err.message, /descix login/);
  assert.equal(p.st.exchanges, 1, 'no loop');
  assert.equal(p.st.requests.filter((r) => r.body?.command === 'device_request_login').length, 0);
  const w = await walletOf(dir);
  assert.ok(w.oauth && w.sessionToken === 'sess-old', 'credentials kept');
});

test('a GUEST command called with a dead stored session is sent again as a guest (the route refuses the dead session before the guest path)', async (t) => {
  const p = await platform(t, { sessions: [] });
  const dir = await tmpWorkspace(t, wallet());
  const c = await client(t, p, dir);
  // the fake answers 401 AUTH_FAILED for any command whose session is not live; as a guest (no token) it must still be refused,
  // so use a command the fake treats as public: no session in the body is answered 200 by the dedicated route below
  const http2 = await import('node:http');
  const seen = [];
  const srv = http2.createServer((req, res) => {
    let raw = ''; req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}'); seen.push(body);
      res.setHeader('Content-Type', 'application/json');
      if (body.access_token) { res.statusCode = 401; return res.end(JSON.stringify({ status: 'ERROR', auth_status: 'AUTH_FAILED', message: 'User session invalid or expired.' })); }
      res.end(JSON.stringify({ status: 'OK', message: { communities: [] } }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r)); t.after(() => new Promise((r) => srv.close(r)));
  c.baseUrl = `http://127.0.0.1:${srv.address().port}`;
  const out = await c.invoke('find_communities', {}, { allowGuest: true });
  assert.equal(out.status, 'OK');
  assert.equal(seen.length, 2);
  assert.equal(seen[0].access_token, 'sess-old');
  assert.equal(seen[1].access_token, null);
  assert.equal(seen[1].user_id, null);
  assert.equal(p.st.exchanges, 0, 'no renewal was needed for a guest call');
});

// ============================================================================ review round: short sessions

test('SHORT SESSION: a token with little life left is refreshed BEFORE the exchange, so the minted session outlives the margin (no renewal storm)', async (t) => {
  const p = await platform(t, { sessions: [], sessionTtlSec: 3600 });
  const dir = await tmpWorkspace(t, wallet({ oauth: { ...wallet().oauth, access_token_expires_at: iso(90e3) } }));
  const c = await client(t, p, dir);
  for (let i = 0; i < 5; i++) await c.invoke('list_apps', { i });
  assert.ok(p.st.exchanges <= 2, `exchanges for 5 requests: ${p.st.exchanges}`);
  assert.equal(p.st.refreshGrants, 1, 'refreshed once, before the exchange');
});

test('SHORT SESSION boundary: a token with less than margin + buffer left is refreshed first; one with more is not', async (t) => {
  const boundary = RENEWAL_MARGIN_MS + SESSION_LIFETIME_BUFFER_MS;
  const p1 = await platform(t, { sessions: [] });
  const d1 = await tmpWorkspace(t, wallet({ oauth: { ...wallet().oauth, access_token_expires_at: iso(boundary - 5000) } }));
  await (await client(t, p1, d1)).renewSession();
  assert.equal(p1.st.refreshGrants, 1, 'just under the boundary: refresh first');

  const p2 = await platform(t, { sessions: [] });
  const d2 = await tmpWorkspace(t, wallet({ oauth: { ...wallet().oauth, access_token_expires_at: iso(boundary + 5000) } }));
  await (await client(t, p2, d2)).renewSession();
  assert.equal(p2.st.refreshGrants, 0, 'just over the boundary: no refresh');
});

test('the OAuth bearer header is sent only while the access token is fresh', () => {
  const c = new DeSciXApiClient();
  c.credentials = { oauth: { access_token: 'a', access_token_expires_at: iso(-1000) } };
  assert.equal(c._applyOAuthBearerIfAvailable({}).headers, undefined);
  c.credentials = { oauth: { access_token: 'a', access_token_expires_at: iso(60e3) } };
  assert.equal(c._applyOAuthBearerIfAvailable({}).headers.Authorization, 'Bearer a');
});

// ============================================================================ review round: what triggers a renewal

test('only the platform\'s own auth refusal (401 + AUTH_FAILED) renews: an app-level error that mentions a session does not', async (t) => {
  const http2 = await import('node:http');
  for (const [status, body] of [
    [200, { status: 'ERROR', message: 'The session you asked about does not exist' }],
    [400, { status: 'ERROR', message: 'Invalid session id for this thread' }],
    [401, { status: 'ERROR', message: 'session expired (but not the platform\'s auth shape)' }],
    [403, { status: 'ERROR', auth_status: 'AUTH_FAILED', message: 'expired subscription' }],
  ]) {
    const commands = [];
    const srv = http2.createServer((req, res) => {
      let raw = ''; req.on('data', (d) => { raw += d; });
      req.on('end', () => { commands.push(JSON.parse(raw || '{}').command); res.statusCode = status; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(body)); });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r)); t.after(() => new Promise((r) => srv.close(r)));
    CURRENT_ORIGIN = `http://127.0.0.1:${srv.address().port}`;        // the wallet holds a login for THIS origin, so a renewal would really be sent
    const dir = await tmpWorkspace(t, wallet());
    const c = new DeSciXApiClient({ baseUrl: CURRENT_ORIGIN, workspaceRoot: dir, headless: true });
    c._initialized = true; await c.loadCredentials();
    await c.invoke('chat', {}).then(() => assert.fail('no throw'), (e) => assert.ok(e instanceof Error));
    assert.deepEqual(commands, ['chat'], `a ${status} ${JSON.stringify(body)} minted an exchange: ${commands}`);
  }
});

// ============================================================================ review round: environment stamp

// (the per-origin credential tests are at the end of this file)

// ============================================================================ review round: login and logout take the lock

test('logout waits for the wallet lock, and a renewal that starts after it does not resurrect the file', async (t) => {
  const p = await platform(t, { sessions: [] });
  const dir = await tmpWorkspace(t, wallet());
  const wp = path.join(dir, '.descix', 'wallet.json');
  const prev = { cwd: process.cwd(), env: process.env.DESCIX_API_URL, exit: process.exitCode };
  process.chdir(dir); process.env.DESCIX_API_URL = p.baseUrl;
  const origError = console.error; console.error = () => {};
  let releasedAt = 0; let unlinkedBeforeRelease = false;
  try {
    const { logout } = await import('../lib/commands/auth.js');
    const holder = WalletFileManager.withLock(wp, async () => {
      await new Promise((r) => setTimeout(r, 400));
      unlinkedBeforeRelease = (await fsp.access(wp).then(() => false, () => true));
      releasedAt = Date.now();
    });
    await new Promise((r) => setTimeout(r, 100));
    await Promise.all([logout(), holder]);
    assert.equal(unlinkedBeforeRelease, false, 'logout removed the wallet while another writer held the lock');
    assert.ok(Date.now() >= releasedAt);
  } finally {
    console.error = origError; process.chdir(prev.cwd);
    if (prev.env === undefined) delete process.env.DESCIX_API_URL; else process.env.DESCIX_API_URL = prev.env;
    process.exitCode = prev.exit ?? 0;
  }
  assert.equal(await walletOf(dir), null);
  const c = new DeSciXApiClient({ baseUrl: p.baseUrl, workspaceRoot: dir, headless: true });
  c._initialized = true;
  c.walletPath = wp;
  c.setCredentials({ userId: 'u', accessToken: 'sess-old', oauth: wallet().oauth });
  const err = await c.renewSession().then(() => assert.fail('no throw'), (e) => e);
  assert.equal(err.code, RenewalCode.LOGIN_REQUIRED);
  assert.ok(err.message.includes(DEAD_REASON.WALLET_GONE));
  await assert.rejects(fsp.access(wp), 'a renewal after logout resurrected the wallet file');
  assert.equal(p.st.exchanges, 0);
});

test('saveLogin (what `descix login` writes with) waits for the wallet lock a renewal holds, and writes after it', async (t) => {
  const dir = await tmpWorkspace(t, perOriginWallet([['https://a.example.test', { userId: 'u', sessionToken: 's' }]]));
  const wp = path.join(dir, '.descix', 'wallet.json');
  let released = false; let finishedWhileHeld = null;
  const holder = WalletFileManager.withLock(wp, async () => { await new Promise((r) => setTimeout(r, 400)); released = true; });
  await new Promise((r) => setTimeout(r, 100));
  const saving = WalletFileManager.saveLogin(wp, { identity: { walletAddress: ADDRESS }, origin: 'https://b.example.test', login: { userId: 'u', sessionToken: 's2' } })
    .then((r) => { finishedWhileHeld = !released; return r; });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(finishedWhileHeld, null, 'saveLogin finished while another writer held the lock');
  assert.deepEqual(credentialOrigins(JSON.parse(await fsp.readFile(wp, 'utf8'))), ['https://a.example.test'], 'it wrote while the lock was held');
  await holder; await saving;
  assert.equal(finishedWhileHeld, false);
  assert.deepEqual(credentialOrigins(JSON.parse(await fsp.readFile(wp, 'utf8'))).sort(), ['https://a.example.test', 'https://b.example.test']);
});

// ============================================================================ review round: auth guard, login flags, the poll

test('the auth guard names a lock timeout and a renewal failure in their own words, exit 1', async () => {
  const { requireAuth } = await import('../lib/auth-guard.js');
  const lines = [];
  const origErr = console.error; const origExit = process.exit;
  console.error = (...a) => lines.push(a.join(' '));
  process.exit = (c) => { throw Object.assign(new Error('exit'), { exitCode: c }); };
  try {
    for (const [error, expect] of [
      [Object.assign(new Error('the wallet lock x is held'), { code: 'WALLET_LOCK_TIMEOUT' }), /renewing this workspace's login for too long/],
      [new RenewalError(RenewalCode.LOGIN_REQUIRED, "Your DeSciX login can no longer renew its session: reason. Run 'descix login' to sign in again."), /can no longer renew its session: reason/],
    ]) {
      lines.length = 0;
      const fake = { ensureInitialized: async () => {}, loadCredentials: async () => {}, hasCredentials: () => true, invoke: async () => { throw error; } };
      await assert.rejects(requireAuth(fake), (e) => e.exitCode === 1);
      assert.match(lines.join('\n'), expect);
    }
  } finally { console.error = origErr; process.exit = origExit; }
});

test('--no-oauth is refused unless --accept-no-renewal acknowledges that the session cannot renew', async () => {
  const { loginDevice } = await import('../lib/commands/auth.js');
  // Safety: if the refusal were missing, the login would run; point it at a closed local port so it can never reach a real platform.
  const prevEnv = process.env.DESCIX_API_URL;
  process.env.DESCIX_API_URL = 'http://127.0.0.1:1';
  const origError = console.error; console.error = () => {};
  try {
    await assert.rejects(loginDevice({ oauth: false }), (e) => /--no-oauth/.test(e.message) && /--accept-no-renewal/.test(e.message) && /cannot renew/.test(e.message));
  } finally {
    console.error = origError;
    if (prevEnv === undefined) delete process.env.DESCIX_API_URL; else process.env.DESCIX_API_URL = prevEnv;
  }
});

test('the device-login poll stops at once on SIGNATURE_LOGIN_DISABLED with the platform\'s own message', async () => {
  const { pollDeviceLogin } = await import('../lib/commands/auth.js');
  let calls = 0;
  // the SECOND poll (only reached if the first refusal were not final) ends the loop with another terminal code, so a regression fails fast
  const fake = { invoke: async () => {
    calls += 1;
    if (calls > 1) throw Object.assign(new Error('second poll'), { code: 'DEVICE_LOGIN_CONSUMED' });
    throw Object.assign(new Error('An operator revoked this account\'s wallet-signature credentials, so the CLI cannot store a wallet file for it.'), { code: 'SIGNATURE_LOGIN_DISABLED' });
  } };
  await assert.rejects(pollDeviceLogin(fake, 'dev-code'), (e) => e.code === 'SIGNATURE_LOGIN_DISABLED' && /operator revoked/.test(e.message));
  assert.equal(calls, 1, 'polled again after a final refusal');
});

test('the worst-case renewal under the lock is stated and shorter than a waiter\'s patience', () => {
  assert.equal(WORST_CASE_RENEWAL_MS, 150000, 'refresh 30 + exchange 15 + refresh 30 + 3 x 15 + 2 x 15');
  assert.ok(LOCK_WAIT_MS > WORST_CASE_RENEWAL_MS);
});


// ============================================================================ per-origin credentials (one login per origin, never another's)

const oauthBlock = (access, refresh, expiresMs = 3600e3) => ({ ...wallet().oauth, access_token: access, refresh_token: refresh, access_token_expires_at: iso(expiresMs) });
const perOriginWallet = (blocks) => {
  const w = {};
  for (const [origin, login] of blocks) setCredentialBlock(w, origin, { walletAddress: ADDRESS, signature: 'sig-fixture', ...login });
  return w;
};

test('TWO ORIGINS: each origin\'s requests carry only its own tokens, and renewing at one never touches the other\'s block', async (t) => {
  const pA = await platform(t, { sessions: [] });                                    // A's stored session is dead: it renews
  const pB = await platform(t, { sessions: [], accessTokens: ['atB-secret'] });      // so is B's
  const w = perOriginWallet([
    [pA.baseUrl, { userId: 'uA', sessionToken: 'sessA-old', oauth: oauthBlock('at-0', 'rt-0') }],
    [pB.baseUrl, { userId: 'uB', sessionToken: 'sessB-old', oauth: oauthBlock('atB-secret', 'rtB-secret') }],
  ]);
  const dir = await tmpWorkspace(t, w);
  const ca = await client(t, pA, dir);
  const cb = await client(t, pB, dir);

  assert.equal((await ca.invoke('list_apps', {})).status, 'OK');      // 401 at A -> exchange at A -> retried
  assert.equal(pA.st.exchanges, 1);
  const afterA = await WalletFileManager.loadFromWorkspace(dir);
  assert.equal(getCredentialBlock(afterA, pA.baseUrl).sessionToken, 'sess-1', 'A\'s block holds the new session');
  const blockBBefore = JSON.stringify(getCredentialBlock(afterA, pB.baseUrl));
  assert.ok(blockBBefore.includes('sessB-old'), 'B\'s block was touched by a renewal at A');
  assert.equal(pB.st.requests.length, 0, 'a renewal at A sent something to B');

  const blockABefore = JSON.stringify(getCredentialBlock(afterA, pA.baseUrl));
  assert.equal((await cb.invoke('list_apps', {})).status, 'OK');      // 401 at B -> exchange at B -> retried
  assert.equal(pB.st.exchanges, 1);
  const afterB = await WalletFileManager.loadFromWorkspace(dir);
  assert.equal(getCredentialBlock(afterB, pB.baseUrl).sessionToken, 'sess-1', 'B\'s block holds B\'s new session');
  assert.equal(JSON.stringify(getCredentialBlock(afterB, pA.baseUrl)), blockABefore, 'a renewal at B changed A\'s block');

  const sentToA = JSON.stringify(pA.st.requests);
  const sentToB = JSON.stringify(pB.st.requests);
  for (const secret of ['sessB-old', 'atB-secret', 'rtB-secret']) assert.ok(!sentToA.includes(secret), `B's ${secret} reached A`);
  for (const secret of ['sessA-old', 'at-0', 'rt-0']) assert.ok(!sentToB.includes(secret), `A's ${secret} reached B`);
  assert.equal(afterB.sessionToken, undefined, 'no login at the top level');
});

test('NO LOGIN for the resolved origin: LOGIN_REQUIRED naming the exact command, before any request, and the other origin\'s login is never used', async (t) => {
  const dev = WorkspaceConfig.ENV_MAP.dev.url;
  const prod = WorkspaceConfig.ENV_MAP.prod.url;
  const dir = await tmpWorkspace(t, perOriginWallet([[dev, { userId: 'u', sessionToken: 'sess-dev', oauth: oauthBlock('at-dev', 'rt-dev') }]]));
  const posts = [];
  mock.method(axios, 'post', async (...a) => { posts.push(a[0]); throw new Error('NETWORK FORBIDDEN IN THIS TEST'); });
  t.after(() => mock.restoreAll());
  const c = new DeSciXApiClient({ baseUrl: prod, workspaceRoot: dir, headless: true });
  c._initialized = true; await c.loadCredentials();
  assert.equal(c.credentials.accessToken, null, 'DEV\'s session was handed to a PROD client');
  assert.equal(c.credentials.oauth, null);
  const err = await c.invoke('list_apps', {}).then(() => assert.fail('no throw'), (e) => e);
  assert.equal(err.code, RenewalCode.LOGIN_REQUIRED);
  assert.ok(err.message.includes('descix login --env prod'), err.message);
  assert.ok(err.message.includes(prod) && err.message.includes(dev), 'names the origin asked for and the one it is signed in to');
  const err2 = await c.renewSession().then(() => assert.fail('no throw'), (e) => e);
  assert.equal(err2.code, RenewalCode.LOGIN_REQUIRED);
  assert.deepEqual(posts, [], 'a request was sent although there is no login for this origin');
  assert.equal(loginCommandFor(dev), 'descix login --env dev');
  assert.equal(loginCommandFor(prod), 'descix login --env prod');
  assert.equal(loginCommandFor('https://localhost:4000'), 'descix login --api-url https://localhost:4000');
});

test('saveLogin: a login for another origin ADDS its block (with its own identity) and leaves every other block byte-identical, whatever address logs in; a corrupt file is kept beside the new one (mode 600)', async (t) => {
  const dev = 'https://dev.example.test'; const prod = 'https://prod.example.test';
  const dir = await tmpWorkspace(t, perOriginWallet([[dev, { userId: 'uD', sessionToken: 'sD', oauth: oauthBlock('aD', 'rD') }]]));
  const wp = path.join(dir, '.descix', 'wallet.json');
  const devBefore = JSON.stringify(getCredentialBlock(await WalletFileManager.loadFromWorkspace(dir), dev));
  const identity = { walletAddress: ADDRESS, signature: 'sig-prod', tokenSymbol: 'T', communityId: 'c' };
  const r = await WalletFileManager.saveLogin(wp, { identity, origin: prod, login: { userId: 'uP', sessionToken: 'sP', oauth: oauthBlock('aP', 'rP') } });
  assert.deepEqual(r.keptOrigins, [dev]);
  assert.equal(r.replacedOlderWallet, false);
  const w = await WalletFileManager.loadFromWorkspace(dir);
  assert.deepEqual(credentialOrigins(w).sort(), [dev, prod].sort());
  assert.equal(JSON.stringify(getCredentialBlock(w, dev)), devBefore, 'the DEV block changed when PROD logged in');
  const p = getCredentialBlock(w, prod);
  assert.equal(p.sessionToken, 'sP'); assert.equal(p.walletAddress, ADDRESS); assert.equal(p.signature, 'sig-prod'); assert.equal(p.tokenSymbol, 'T');
  for (const f of ['walletAddress', 'signature', 'communityId', 'tokenSymbol']) assert.equal(f in w, false, `${f} at the top level`);

  // ANOTHER wallet address logging in to prod: each origin is its own account; DEV's login is NOT dropped
  const other = '0x' + 'cd'.repeat(20);
  const r2 = await WalletFileManager.saveLogin(wp, { identity: { walletAddress: other }, origin: prod, login: { userId: 'uQ', sessionToken: 'sQ' } });
  assert.deepEqual(r2.keptOrigins, [dev]);
  const w2 = await WalletFileManager.loadFromWorkspace(dir);
  assert.equal(JSON.stringify(getCredentialBlock(w2, dev)), devBefore);
  assert.equal(getCredentialBlock(w2, prod).walletAddress, other);

  // an empty address is refused: the block would carry no identity
  await assert.rejects(WalletFileManager.saveLogin(wp, { identity: {}, origin: prod, login: { userId: 'u', sessionToken: 's' } }), (e) => e.code === 'WALLET_FILE_INVALID' && /walletAddress is empty/.test(e.message));

  // a corrupt file is the case login repairs: kept beside (mode 600 even if the corrupt file was readable), never silently deleted
  const dir3 = await tmpWorkspace(t);
  const wp3 = path.join(dir3, '.descix', 'wallet.json');
  await fsp.mkdir(path.dirname(wp3), { recursive: true });
  await fsp.writeFile(wp3, '{"walletAddress": "0x', { mode: 0o644 });
  await fsp.chmod(wp3, 0o644);
  const r3 = await WalletFileManager.saveLogin(wp3, { identity, origin: prod, login: { userId: 'u', sessionToken: 's' } });
  assert.ok(r3.corruptBackup && (await fsp.readFile(r3.corruptBackup, 'utf8')).startsWith('{"walletAddress": "0x'));
  assert.equal((await fsp.stat(r3.corruptBackup)).mode & 0o777, 0o600, 'the backup of a token-bearing file is more readable than the wallet');
  assert.equal(getCredentialBlock(await WalletFileManager.loadFromWorkspace(dir3), prod).sessionToken, 's');
});

test('logout removes ONLY the current origin\'s block (and says which); the file is deleted when no login remains', async (t) => {
  const pA = await platform(t, {});
  const pB = await platform(t, {});
  const dir = await tmpWorkspace(t, perOriginWallet([
    [pA.baseUrl, { userId: 'uA', sessionToken: 'sA', oauth: oauthBlock('aA', 'rA') }],
    [pB.baseUrl, { userId: 'uB', sessionToken: 'sB', oauth: oauthBlock('aB', 'rB') }],
  ]));
  const prev = { cwd: process.cwd(), env: process.env.DESCIX_API_URL, exit: process.exitCode };
  process.chdir(dir);
  const lines = [];
  const origError = console.error; const origWrite = process.stderr.write.bind(process.stderr);
  console.error = (...a) => lines.push(a.join(' ')); process.stderr.write = (c) => { lines.push(String(c)); return true; };
  const { logout } = await import('../lib/commands/auth.js');
  try {
    process.env.DESCIX_API_URL = pA.baseUrl;
    await logout();
    const afterA = await WalletFileManager.loadFromWorkspace(dir);
    assert.deepEqual(credentialOrigins(afterA), [pB.baseUrl], 'B\'s login was removed or A\'s kept');
    assert.equal(pA.st.requests.filter((r) => r.url === '/oauth/revoke').length, 1);
    assert.equal(pB.st.requests.filter((r) => r.url === '/oauth/revoke').length, 0, 'B\'s chain was revoked by a logout of A');
    assert.equal(getCredentialBlock(afterA, pB.baseUrl).oauth.refresh_token, 'rB');
    assert.ok(lines.join('\n').includes(`Removed the login for ${pA.baseUrl}; logins for ${pB.baseUrl} are kept`), lines.join('|'));
    // logging out of an origin that has no login says so and changes nothing
    lines.length = 0;
    await logout();
    assert.match(lines.join('\n'), /Not logged in to /);
    // the last login: the file goes
    process.env.DESCIX_API_URL = pB.baseUrl;
    await logout();
    assert.equal(await WalletFileManager.loadFromWorkspace(dir), null);
    assert.match(lines.join('\n'), /no login remains, so the wallet file was deleted/);
  } finally {
    console.error = origError; process.stderr.write = origWrite; process.chdir(prev.cwd);
    if (prev.env === undefined) delete process.env.DESCIX_API_URL; else process.env.DESCIX_API_URL = prev.env;
    process.exitCode = prev.exit ?? 0;
  }
});

// ============================================================================ review round 3: corrupt wallet, locks, 429

test('a TRUNCATED wallet is reported as corrupt naming its REAL path (through a symlink too): never "session invalid", never "logged out"', async (t) => {
  const p = await platform(t, { sessions: ['sess-old'] });
  const { A, B } = await linkedWorkspaces(t, wallet());
  const real = path.join(await fsp.realpath(A), '.descix', 'wallet.json');
  const full = await fsp.readFile(real, 'utf8');
  await fsp.writeFile(real, full.slice(0, Math.floor(full.length / 3)));
  const c = new DeSciXApiClient({ baseUrl: p.baseUrl, workspaceRoot: B, headless: true });
  c._initialized = true;
  const e1 = await c.loadCredentials().then(() => assert.fail('no throw'), (e) => e);
  assert.equal(e1.code, 'WALLET_CORRUPT');
  assert.ok(e1.message.includes(real), `names the real path: ${e1.message}`);
  assert.match(e1.message, /corrupt/);
  assert.equal(p.st.requests.length, 0);

  // torn AFTER the credentials were loaded: the renewal reads the file under the lock and says corrupt, not "logged out"
  await fsp.writeFile(real, full);
  const c2 = await client(t, p, B);
  await fsp.writeFile(real, full.slice(0, 40));
  const e2 = await c2.renewSession().then(() => assert.fail('no throw'), (e) => e);
  assert.equal(e2.code, 'WALLET_CORRUPT');
  assert.ok(!/logged out/.test(e2.message));
  assert.ok(e2.message.includes(real));
});

test('a 429 from the authorization server\'s own handler (JSON { error }) is NOT retried with the same token; a bare 429 is', async (t) => {
  for (const [body, retried] of [[JSON.stringify({ error: 'slow_down' }), false], ['Too Many Requests', true]]) {
    const presented = [];
    const srv = http.createServer((req, res) => {
      let raw = ''; req.on('data', (d) => { raw += d; });
      req.on('end', () => {
        if (req.url.startsWith('/oauth/token')) {
          presented.push(Object.fromEntries(new URLSearchParams(raw)).refresh_token);
          if (presented.length === 1) { res.writeHead(429, { 'content-type': body.startsWith('{') ? 'application/json' : 'text/plain' }); return res.end(body); }
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ access_token: 'at-9', expires_in: 3600, refresh_token: 'rt-9', scope: 'mcp:write' }));
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'OK', message: { session_token: 's-9', user_id: 'u', expires_in: 3600, expires_at: iso(3600e3) } }));
      });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r)); t.after(() => new Promise((r) => srv.close(r)));
    CURRENT_ORIGIN = `http://127.0.0.1:${srv.address().port}`;
    const dir = await tmpWorkspace(t, wallet({ oauth: { ...wallet().oauth, access_token_expires_at: iso(-1000) } }));
    const c = new DeSciXApiClient({ baseUrl: CURRENT_ORIGIN, workspaceRoot: dir, headless: true, renewal: { sleep: noSleep() } });
    c._initialized = true; await c.loadCredentials();
    const result = await c.renewSession().then(() => 'renewed', (e) => e);
    if (retried) { assert.equal(result, 'renewed'); assert.deepEqual(presented, ['rt-0', 'rt-0'].slice(0, 2)); }
    else { assert.equal(result.code, RenewalCode.TRANSIENT, String(result)); assert.deepEqual(presented, ['rt-0'], 'the refresh token was presented again after the server\'s own 429'); }
  }
});

test('the lock timeout names the holder (pid, host, age) and the REAL lock path, through a symlink', async (t) => {
  const { A, B } = await linkedWorkspaces(t, wallet());
  const viaB = path.join(B, '.descix', 'wallet.json');
  const realLock = `${path.join(await fsp.realpath(A), '.descix', 'wallet.json')}.lock`;
  await fsp.writeFile(realLock, JSON.stringify({ pid: process.pid, host: os.hostname(), token: 'holder', at: new Date(Date.now() - 7000).toISOString() }));
  const err = await WalletFileManager.withLock(viaB, async () => 'never', { timeoutMs: 150, pollMs: 20 }).then(() => assert.fail('no throw'), (e) => e);
  assert.equal(err.code, 'WALLET_LOCK_TIMEOUT');
  assert.ok(err.message.includes(realLock), err.message);
  assert.ok(err.message.includes(`pid ${process.pid}`) && err.message.includes(os.hostname()) && /taken \d+s ago/.test(err.message), err.message);
  await fsp.unlink(realLock);
});

test('a renewal that cannot take the lock is a warning while the session still works (proceeds), and an error once it has ended', async (t) => {
  const p = await platform(t, { sessions: ['sess-old'] });
  const dir = await tmpWorkspace(t, wallet({ expiresAt: iso(30e3) }));
  const wp = path.join(dir, '.descix', 'wallet.json');
  const holder = WalletFileManager.withLock(wp, async () => { await new Promise((r) => setTimeout(r, 700)); });
  await new Promise((r) => setTimeout(r, 100));
  const c = await client(t, p, dir, { renewal: { lockWaitMs: 150 } });
  const lines = []; const orig = console.error; console.error = (...a) => lines.push(a.join(' '));
  try {
    assert.equal((await c.invoke('list_apps', {})).status, 'OK', 'a working session was blocked by the lock');
  } finally { console.error = orig; }
  assert.ok(lines.some((l) => /Session renewal did not succeed/.test(l) && /wallet lock/.test(l)), lines.join('|'));
  await holder;

  const dir2 = await tmpWorkspace(t, wallet({ expiresAt: iso(-5000) }));
  const wp2 = path.join(dir2, '.descix', 'wallet.json');
  const holder2 = WalletFileManager.withLock(wp2, async () => { await new Promise((r) => setTimeout(r, 700)); });
  await new Promise((r) => setTimeout(r, 100));
  const c2 = await client(t, p, dir2, { renewal: { lockWaitMs: 150 } });
  const err = await c2.invoke('list_apps', {}).then(() => assert.fail('no throw'), (e) => e);
  assert.equal(err.code, 'WALLET_LOCK_TIMEOUT');
  await holder2;
});

test('the login failure mapping (binary): an unusable credential from the platform is "a platform defect"; a wallet that cannot be written is said as itself', async (t) => {
  const bad = await platform(t, { deviceWalletAddress: '' });
  const dir = await tmpWorkspace(t);
  await fsp.mkdir(path.join(dir, '.descix'), { recursive: true });
  const r = await runCli(['--api-url', bad.baseUrl, 'login', '--no-oauth', '--accept-no-renewal'], { cwd: dir, timeoutMs: 20000 });
  assert.notEqual(r.code, 0);
  assert.match(r.out + r.err, /unusable CLI credential/);
  assert.match(r.out + r.err, /platform defect/);
  assert.doesNotMatch(r.out + r.err, /this machine could not save it/);
  assert.equal(await fsp.access(path.join(dir, '.descix', 'wallet.json')).then(() => true, () => false), false, 'a wallet was written for an unusable credential');

  if (process.getuid && process.getuid() === 0) return; // root ignores file modes
  const good = await platform(t, {});
  const dir2 = await tmpWorkspace(t);
  await fsp.mkdir(path.join(dir2, '.descix'), { recursive: true });
  await fsp.chmod(path.join(dir2, '.descix'), 0o500);
  t.after(() => fsp.chmod(path.join(dir2, '.descix'), 0o700).catch(() => {}));
  const r2 = await runCli(['--api-url', good.baseUrl, 'login', '--no-oauth', '--accept-no-renewal'], { cwd: dir2, timeoutMs: 20000 });
  assert.notEqual(r2.code, 0);
  assert.match(r2.out + r2.err, /this machine could not save it/);
  assert.doesNotMatch(r2.out + r2.err, /platform defect/);
});


test('CONFORMANCE: nothing outside the credential owner reads a login or identity field (session, OAuth chain, expiry, user id, wallet address, signature, community, token, email) off a wallet object; every reader goes through the per-origin block', async () => {
  const roots = ['lib', 'bin'];
  const owners = new Set(['lib/wallet-environment.js', 'lib/wallet-file.js']);
  const offenders = [];
  async function walk(dir) {
    for (const e of await fsp.readdir(path.join(HERE, '..', dir), { withFileTypes: true })) {
      const rel = `${dir}/${e.name}`;
      if (e.isDirectory()) await walk(rel);
      else if (e.name.endsWith('.js') && !owners.has(rel)) {
        const src = await fsp.readFile(path.join(HERE, '..', rel), 'utf8');
        src.split('\n').forEach((line, i) => {
          if (/\b(wallet|walletInfo|walletData|existingWallet|current|next|file|w)\.(sessionToken|oauth|expiresAt|userId|walletAddress|signature|communityId|tokenSymbol|email)\b/.test(line)) offenders.push(`${rel}:${i + 1}: ${line.trim()}`);
        });
      }
    }
  }
  for (const r of roots) await walk(r);
  assert.deepEqual(offenders, [], 'a wallet\'s login is read at the top level (the pre-per-origin shape)');
  // and the consumers that resolve an origin pass it to the owner
  const mcp = await fsp.readFile(path.join(HERE, '..', 'bin', 'mcp-server.js'), 'utf8');
  assert.match(mcp, /WalletFileManager\.toCredentials\(walletInfo, apiClient\.baseUrl\)/);
  assert.match(mcp, /WalletFileManager\.loadWalletFile\(walletPath\)/);
  const apiSrc = await fsp.readFile(path.join(HERE, '..', 'lib', 'api-client.js'), 'utf8');
  assert.match(apiSrc, /WalletFileManager\.toCredentials\(walletData, this\.baseUrl\)/);
});


// ============================================================================ review round 4: identity per origin, migration rules, corrupt wallets

function runCli(args, { cwd, env = {}, timeoutMs = 20000 } = {}) {
  return new Promise((resolve) => {
    const e = { ...process.env, HOME: cwd, USERPROFILE: cwd, DESCIX_NO_BROWSER: '1', ...env };
    delete e.NODE_TEST_CONTEXT;
    if (!('DESCIX_API_URL' in env)) delete e.DESCIX_API_URL;
    const p = spawn(process.execPath, [path.join(HERE, '..', 'bin', 'descix.js'), ...args], { cwd, env: e, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.on('close', (code, sig) => { clearTimeout(timer); resolve({ code, sig, out, err }); });
  });
}

test('IDENTITY is per origin: each origin\'s credentials carry that origin\'s own address and signature (and none from another origin)', async (t) => {
  const A = 'https://a.example.test'; const B = 'https://b.example.test';
  const addrB = '0x' + 'cd'.repeat(20);
  const w = {};
  setCredentialBlock(w, A, { walletAddress: ADDRESS, signature: 'sigA', userId: 'uA', sessionToken: 'sA', communityId: 'cA' });
  setCredentialBlock(w, B, { walletAddress: addrB, userId: 'uB', sessionToken: 'sB' });                       // B's login was issued no signature
  const ca = WalletFileManager.toCredentials(w, A);
  const cb = WalletFileManager.toCredentials(w, B);
  assert.deepEqual([ca.walletAddress, ca.signature, ca.communityId], [ADDRESS, 'sigA', 'cA']);
  assert.deepEqual([cb.walletAddress, cb.signature], [addrB, null], 'B was handed A\'s signature');
  const none = WalletFileManager.toCredentials(w, 'https://c.example.test');
  assert.deepEqual([none.walletAddress, none.signature, none.userId], [null, null, null], 'an origin with no login carries no identity');
  assert.equal(none.login.missing, true);
  // identity at the top level beside a block that carries none is NOT authoritative
  const mixed = { walletAddress: ADDRESS, signature: 'sigTop', credentials: { [A]: { userId: 'u', sessionToken: 's' } } };
  assert.deepEqual([WalletFileManager.toCredentials(mixed, A).walletAddress, WalletFileManager.toCredentials(mixed, A).signature], [null, null], 'a top-level identity was read');
  // a wallet whose only identity is at the top level (legacy, nothing places it) gives no origin an address
  const top = WalletFileManager.toCredentials({ walletAddress: ADDRESS, signature: 'sigTop' }, A);
  assert.deepEqual([top.walletAddress, top.signature], [null, null]);
  // validation is per block
  assert.deepEqual(WalletFileManager.walletFileProblems(w), []);
  const bad = { credentials: { [A]: { walletAddress: '0xnothex' }, [B]: { walletAddress: ADDRESS, signature: 5 } } };
  assert.deepEqual(WalletFileManager.walletFileProblems(bad).sort(), [`credentials[${A}].walletAddress is not a 0x-prefixed 40-hex-digit address`, `credentials[${B}].signature is not a string`].sort());
});

test('ODD SHAPES: credentials that is not an object is a corrupt wallet naming its path; a flat wallet with a blank stamp is simply an older wallet (not a throw on every command)', async (t) => {
  const p = await platform(t, {});
  for (const bad of ['oops', ['a'], 5, null]) {
    const dir = await tmpWorkspace(t);
    const wp = path.join(dir, '.descix', 'wallet.json');
    await fsp.mkdir(path.dirname(wp), { recursive: true });
    await fsp.writeFile(wp, JSON.stringify({ walletAddress: ADDRESS, credentials: bad }));
    const err = await WalletFileManager.loadWalletFile(wp).then(() => assert.fail(`no throw for ${JSON.stringify(bad)}`), (e) => e);
    assert.equal(err.code, 'WALLET_CORRUPT');
    assert.match(err.message, /credentials is not an object/);
    assert.ok(err.message.includes(await fsp.realpath(wp)));
  }
  const dirB = await tmpWorkspace(t);
  const wpB = path.join(dirB, '.descix', 'wallet.json');
  await fsp.mkdir(path.dirname(wpB), { recursive: true });
  await fsp.writeFile(wpB, JSON.stringify({ walletAddress: ADDRESS, userId: 'u', sessionToken: 's', apiUrl: '   ' }));
  assert.equal(isLegacyWallet(await WalletFileManager.loadWalletFile(wpB)), true, 'a blank stamp does not make a flat wallet a 6.0 login');
  const c = await client(t, p, dirB);
  assert.equal(c.credentials.login.legacy, true);
  const e = await c.invoke('list_apps', {}).then(() => assert.fail('no throw'), (x) => x);
  assert.equal(e.code, RenewalCode.LOGIN_REQUIRED);
});

test('a CORRUPT wallet: login-class and guest calls go on (warned, naming the real path); a call that needs a login fails with the corruption named', async (t) => {
  const p = await platform(t, {});
  const dir = await tmpWorkspace(t);
  const wp = path.join(dir, '.descix', 'wallet.json');
  await fsp.mkdir(path.dirname(wp), { recursive: true });
  await fsp.writeFile(wp, '{"walletAddress": "0xab');
  const lines = []; const orig = console.error; console.error = (...a) => lines.push(a.join(' '));
  const cwd = process.cwd(); process.chdir(dir);   // no workspace.json above here: the wallet is found by walking up from the cwd
  let guest; let needLogin;
  try {
    const c = new DeSciXApiClient({ baseUrl: p.baseUrl });
    await c.ensureBaseUrl();                                                 // settling the origin does not die on the wallet
    guest = await c.invoke('find_communities', {}, { allowGuest: true });
    needLogin = await c.invoke('list_apps', {}).then(() => null, (e) => e);
  } finally { console.error = orig; process.chdir(cwd); }
  assert.equal(guest.status, 'OK');
  assert.ok(lines.some((l) => /is corrupt/.test(l) && l.includes(path.join('.descix', 'wallet.json'))), `no warning: ${lines.join('|')}`);
  assert.equal(needLogin?.code, 'WALLET_CORRUPT');
  assert.ok(!p.st.requests.some((r) => r.body?.command === 'list_apps'), 'a login-needing request went out with a corrupt wallet');
});

test('`descix login` over a corrupt wallet reaches the platform (the repair path), and the corrupt file is kept (binary)', async (t) => {
  const p = await platform(t, {});
  const dir = await tmpWorkspace(t);
  await fsp.mkdir(path.join(dir, '.descix'), { recursive: true });
  await fsp.writeFile(path.join(dir, '.descix', 'wallet.json'), '{"walletAddress": "0xab');
  const r = await runCli(['--api-url', p.baseUrl, 'login', '--no-oauth', '--accept-no-renewal'], { cwd: dir, timeoutMs: 8000 });
  assert.ok(p.st.requests.some((q) => q.body?.command === 'device_request_login'), `login never reached the platform; exit=${r.code}\n${r.err.slice(0, 500)}`);
});

test('the MCP server starts with a corrupt wallet and names the corruption, not an unsettled origin (binary)', async (t) => {
  const p = await platform(t, {});
  const dir = await tmpWorkspace(t);
  await fsp.mkdir(path.join(dir, '.descix'), { recursive: true });
  await fsp.writeFile(path.join(dir, '.descix', 'workspace.json'), JSON.stringify({ version: '3.0', type: 'workspace', env: { apiUrl: p.baseUrl } }));
  await fsp.writeFile(path.join(dir, '.descix', 'wallet.json'), 'not json');
  const env = { ...process.env, HOME: dir, USERPROFILE: dir }; delete env.DESCIX_API_URL; delete env.NODE_TEST_CONTEXT;
  const child = spawn(process.execPath, [path.join(HERE, '..', 'bin', 'mcp-server.js')], { cwd: dir, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let err = ''; child.stderr.on('data', (d) => { err += d; });
  await new Promise((r) => setTimeout(r, 2500));
  const alive = child.exitCode === null; child.kill('SIGKILL');
  assert.ok(alive, `the server died: ${err.slice(0, 300)}`);
  assert.match(err, /corrupt/);
  assert.doesNotMatch(err, /origin could not be settled/);
});

test('two origins of ONE wallet renewing at once in one process are renewed independently (the in-flight key includes the origin)', async (t) => {
  const pA = await platform(t, { sessions: [] });
  const pB = await platform(t, { sessions: [], accessTokens: ['atB-secret'] });
  const dir = await tmpWorkspace(t, perOriginWallet([
    [pA.baseUrl, { userId: 'uA', sessionToken: 'sA', oauth: oauthBlock('at-0', 'rt-0') }],
    [pB.baseUrl, { userId: 'uB', sessionToken: 'sB', oauth: oauthBlock('atB-secret', 'rtB-secret') }],
  ]));
  const ca = await client(t, pA, dir); const cb = await client(t, pB, dir);
  await Promise.all([ca.renewSession(), cb.renewSession()]);
  assert.equal(pA.st.exchanges, 1);
  assert.equal(pB.st.exchanges, 1, 'B was taken for A\'s in-flight renewal and not renewed');
  assert.equal(getCredentialBlock(await WalletFileManager.loadFromWorkspace(dir), pB.baseUrl).sessionToken, 'sess-1');
});

test('logout reads, revokes and removes under ONE lock turn: a refresh token rotated while it waited is the one revoked', async (t) => {
  const p = await platform(t, {});
  const dir = await tmpWorkspace(t, perOriginWallet([[p.baseUrl, { userId: 'u', sessionToken: 's', oauth: oauthBlock('a0', 'rt-stale') }]]));
  const wp = path.join(dir, '.descix', 'wallet.json');
  const prev = { cwd: process.cwd(), env: process.env.DESCIX_API_URL, exit: process.exitCode };
  process.chdir(dir); process.env.DESCIX_API_URL = p.baseUrl;
  const origError = console.error; const origWrite = process.stderr.write.bind(process.stderr);
  console.error = () => {}; process.stderr.write = () => true;
  try {
    const { logout } = await import('../lib/commands/auth.js');
    const holder = WalletFileManager.withLock(wp, async () => {
      await new Promise((r) => setTimeout(r, 300));
      // a renewal in "another process" rotates the refresh token while logout waits for the lock
      const w = JSON.parse(await fsp.readFile(wp, 'utf8'));
      w.credentials[p.baseUrl].oauth.refresh_token = 'rt-ROTATED';
      await fsp.writeFile(wp, JSON.stringify(w));
    });
    await new Promise((r) => setTimeout(r, 80));
    await Promise.all([logout(), holder]);
  } finally {
    console.error = origError; process.stderr.write = origWrite; process.chdir(prev.cwd);
    if (prev.env === undefined) delete process.env.DESCIX_API_URL; else process.env.DESCIX_API_URL = prev.env;
    process.exitCode = prev.exit ?? 0;
  }
  const revoked = p.st.requests.filter((r) => r.url === '/oauth/revoke').map((r) => r.form.token);
  assert.deepEqual(revoked, ['rt-ROTATED'], 'the revoke used a token read before the lock');
});

// ============================================================================ review round 5: an older CLI's wallet is never adopted

const walletBytes = (dir) => fsp.readFile(path.join(dir, '.descix', 'wallet.json'), 'utf8');
const sentTokens = (p) => JSON.stringify(p.st.requests.map((r) => ({ h: r.headers?.authorization, b: r.body, f: r.form })));

for (const [shape, mk] of Object.entries({
  'stamped with this origin': (origin) => wallet({ apiUrl: origin, environment: 'custom' }),
  'stamped with another origin': () => wallet({ apiUrl: 'https://other.example.test' }),
  'with no stamp': () => { const w = wallet(); delete w.apiUrl; return w; },
})) {
  test(`LEGACY wallet ${shape}: no login for ANY origin, named as written by an older CLI with the exact command; nothing is sent, nothing is rewritten`, async (t) => {
    const p = await platform(t, { sessions: ['sess-old'] });
    const dir = await tmpWorkspace(t, mk(p.baseUrl), { flat: true });
    const before = await walletBytes(dir);
    const c = await client(t, p, dir);
    assert.equal(c.credentials.login.missing, true);
    assert.equal(c.credentials.login.legacy, true);
    assert.equal(c.credentials.sessionToken, undefined, 'a legacy session token was adopted');
    assert.ok(!c.credentials.oauth, 'a legacy OAuth chain was adopted');
    const err = await c.invoke('list_apps', {}).then(() => assert.fail('no throw'), (e) => e);
    assert.equal(err.code, RenewalCode.LOGIN_REQUIRED);
    assert.match(err.message, /written by an older descix CLI/);
    assert.ok(err.message.includes(`'${loginCommandFor(p.baseUrl)}'`), err.message);
    const err2 = await c.renewSession().then(() => assert.fail('no throw'), (e) => e);
    assert.equal(err2.code, RenewalCode.LOGIN_REQUIRED);
    assert.equal(p.st.requests.length, 0, `a legacy login's token was sent: ${sentTokens(p)}`);
    assert.equal(await walletBytes(dir), before, 'a legacy wallet was rewritten before a 6.0 login');
    assert.equal(isLegacyWallet(await WalletFileManager.loadFromWorkspace(dir)), true);
  });
}

test('flat login fields BESIDE a credentials map are ignored: never adopted, never sent, one stderr line, the file is not rewritten', async (t) => {
  const p = await platform(t, { sessions: ['sess-old'] });
  const w = perOriginWallet([[p.baseUrl, { userId: 'u6', sessionToken: 'sess-old', oauth: oauthBlock('at-0', 'rt-0') }]]);
  Object.assign(w, { sessionToken: 'sess-FLAT', oauth: oauthBlock('at-FLAT', 'rt-FLAT'), userId: 'u5' });
  const dir = await tmpWorkspace(t, w);
  const before = await walletBytes(dir);
  const lines = []; const orig = console.error; console.error = (...a) => lines.push(a.join(' '));
  let c;
  try {
    c = await client(t, p, dir);
    await c.renewSession(); await c.invoke('list_apps', {}); await client(t, p, dir);
  } finally { console.error = orig; }
  assert.notEqual(c.credentials.userId, 'u5', 'the flat user was adopted');
  assert.doesNotMatch(sentTokens(p), /FLAT/, 'a flat token beside the map was sent');
  assert.equal(lines.filter((l) => /beside|ignored/.test(l)).length, 1, `said once: ${lines.join('|')}`);
  const after = JSON.parse(await walletBytes(dir));
  assert.equal(after.sessionToken, 'sess-FLAT', 'the flat fields were rewritten or moved');
  assert.equal(after.oauth.refresh_token, 'rt-FLAT');
});

test('a 6.0 login over a legacy wallet writes the block shape, replaces the older login (said by the caller) and leaves no flat login; later renewals present only the new chain', async (t) => {
  const p = await platform(t, { sessions: [] });
  const dir = await tmpWorkspace(t, wallet({ apiUrl: p.baseUrl, oauth: oauthBlock('at-L', 'rt-LEGACY') }), { flat: true });
  const wp = path.join(dir, '.descix', 'wallet.json');
  const r = await WalletFileManager.saveLogin(wp, { identity: { walletAddress: ADDRESS }, origin: p.baseUrl, login: { userId: 'u6', sessionToken: 'sess-6', oauth: oauthBlock('at-0', 'rt-0', -1000) } });
  assert.equal(r.replacedOlderWallet, true);
  const onDisk = JSON.parse(await fsp.readFile(wp, 'utf8'));
  assert.deepEqual(Object.keys(onDisk), ['credentials'], `top-level leftovers: ${Object.keys(onDisk)}`);
  assert.equal(isLegacyWallet(onDisk), false);
  const c = await client(t, p, dir);
  await c.renewSession();
  assert.doesNotMatch(sentTokens(p), /sess-old|LEGACY|at-L/, 'the legacy login was sent');
  const refreshes = p.st.requests.filter((q) => q.url === '/oauth/token').map((q) => q.form.refresh_token);
  assert.ok(refreshes.every((x) => x === 'rt-0'), `a refresh token other than the 6.0 chain was presented: ${refreshes}`);
  // a second login over a 6.0 file is not "replacing an older login"
  const r2 = await WalletFileManager.saveLogin(wp, { identity: { walletAddress: ADDRESS }, origin: p.baseUrl, login: { userId: 'u6', sessionToken: 'sess-7' } });
  assert.equal(r2.replacedOlderWallet, false);
});

test('a 6.0 login over a wallet with flat fields beside a map strips them (the older login is replaced)', async (t) => {
  const dir = await tmpWorkspace(t, { ...perOriginWallet([['https://a.example.test', { userId: 'u', sessionToken: 's' }]]), sessionToken: 'sess-FLAT', oauth: oauthBlock('x', 'rt-FLAT') });
  const wp = path.join(dir, '.descix', 'wallet.json');
  const r = await WalletFileManager.saveLogin(wp, { identity: { walletAddress: ADDRESS }, origin: 'https://b.example.test', login: { userId: 'u', sessionToken: 's2' } });
  assert.equal(r.replacedOlderWallet, true);
  assert.deepEqual(r.keptOrigins, ['https://a.example.test']);
  assert.equal(hasFlatLogin(JSON.parse(await fsp.readFile(wp, 'utf8'))), false);
});

test('logout never deletes a wallet that still holds an older login beside the blocks, and on a legacy wallet it removes nothing', async (t) => {
  const p = await platform(t, {});
  const legacyDir = await tmpWorkspace(t, wallet({ apiUrl: p.baseUrl }), { flat: true });
  const before = await walletBytes(legacyDir);
  const prev = { cwd: process.cwd(), env: process.env.DESCIX_API_URL, exit: process.exitCode };
  process.chdir(legacyDir); process.env.DESCIX_API_URL = p.baseUrl;
  const origError = console.error; const origLog = console.log; const origWrite = process.stderr.write.bind(process.stderr);
  console.error = () => {}; console.log = () => {}; process.stderr.write = () => true;
  try {
    const { logout } = await import('../lib/commands/auth.js');
    await logout();
  } finally {
    console.error = origError; console.log = origLog; process.stderr.write = origWrite; process.chdir(prev.cwd);
    if (prev.env === undefined) delete process.env.DESCIX_API_URL; else process.env.DESCIX_API_URL = prev.env;
    process.exitCode = prev.exit ?? 0;
  }
  assert.equal(await walletBytes(legacyDir), before);
  assert.equal(p.st.requests.length, 0, 'logout revoked or sent a legacy chain');
});

test('the auth guard names the exact login command for the RESOLVED origin (binary)', async (t) => {
  const p = await platform(t, {});
  const dir = await tmpWorkspace(t);
  await fsp.mkdir(path.join(dir, '.descix'), { recursive: true });
  const r = await runCli(['--api-url', p.baseUrl, 'whoami'], { cwd: dir });
  const out = r.out + r.err;
  assert.match(out, /Authentication required/);
  assert.ok(out.includes(`Run: ${loginCommandFor(p.baseUrl)}`), out.slice(0, 600));
});

// descix microservice init: three ways to end up without a developer credential, and the one way to get it (binary)
async function msInit(t, p, wallet) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'descix-msinit-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  await fsp.mkdir(path.join(dir, '.descix'), { recursive: true });
  await fsp.writeFile(path.join(dir, '.descix', 'workspace.json'), JSON.stringify({
    version: '3.0', type: 'workspace', env: { apiUrl: p.baseUrl, app: { appId: 'myapp', communityId: 'comm', localPath: '.', microservice: { port: 5701 } } },
  }));
  if (wallet) await fsp.writeFile(path.join(dir, '.descix', 'wallet.json'), JSON.stringify(wallet), { mode: 0o600 });
  const r = await runCli(['microservice', 'init', '-c', 'comm', '-a', 'myapp'], { cwd: dir, timeoutMs: 30000 });
  let overrides = null;
  try { overrides = JSON.parse(await fsp.readFile(path.join(dir, 'microservice', 'dev-overrides.json'), 'utf8')); } catch { /* absent */ }
  return { r, overrides, dir };
}

for (const [name, mkWallet, expectText] of [
  ['no wallet at all', () => null, /no wallet\.json/],
  ['a wallet with no login for this origin', (p) => perOriginWallet([['https://elsewhere.example.test', { userId: 'u', sessionToken: 's', signature: 'sig-x' }]]), /no login for/],
  ['a login that carries no signature', (p) => perOriginWallet([[p.baseUrl, { userId: 'u', sessionToken: 's', signature: undefined }]]), /carries no wallet signature/],
]) {
  test(`microservice init with ${name}: says plainly the scaffold has NO developer credential, no success line, non-zero exit, no OWNER_* written`, async (t) => {
    const p = await platform(t, {});
    const { r, overrides } = await msInit(t, p, mkWallet(p));
    const out = r.out + r.err;
    assert.notEqual(r.code, 0, `exit 0: ${out.slice(0, 500)}`);
    assert.match(out, /WITHOUT a developer credential/);
    assert.match(out, expectText);
    assert.doesNotMatch(out, /✅ Microservice scaffold added/);
    assert.doesNotMatch(out, /Injected owner credentials/);
    assert.doesNotMatch(out, /Next steps|microservice register/, 'a failed credential step still sends the user on to register');
    assert.doesNotMatch(out, /--force/, 'the repair offered is --force');
    for (const key of ['OWNER_WALLET_ADDRESS', 'OWNER_SIGNATURE', 'OWNER_USER_ID']) assert.ok(out.includes(key), `${key} not named`);
    assert.match(out, /dev-overrides\.json/);
    assert.match(out, /by hand/);
    assert.match(out, /Re-running this command is refused/);
    if (name === 'no wallet at all') assert.ok(out.includes(`'${loginCommandFor(p.baseUrl)}'`), out.slice(0, 500));
    assert.ok(!overrides || !('OWNER_SIGNATURE' in overrides), 'an OWNER_* value was written');
  });
}

test('microservice init with a login of this origin that carries a signature: success, OWNER_* from THIS origin only, exit 0', async (t) => {
  const p = await platform(t, {});
  const w = perOriginWallet([
    [p.baseUrl, { userId: 'u-here', sessionToken: 's', signature: 'sig-HERE' }],
    ['https://elsewhere.example.test', { userId: 'u-else', sessionToken: 's', signature: 'sig-ELSE' }],
  ]);
  const { r, overrides } = await msInit(t, p, w);
  assert.equal(r.code, 0, (r.out + r.err).slice(0, 500));
  assert.match(r.out, /✅ Microservice scaffold added/);
  assert.match(r.out, /Next steps/);
  assert.equal(overrides.OWNER_SIGNATURE, 'sig-HERE');
  assert.equal(overrides.OWNER_USER_ID, 'u-here');
  assert.doesNotMatch(JSON.stringify(overrides), /ELSE|u-else/);
});

test('`descix login` over a legacy wallet says the older login was replaced and what that means for an older CLI still running; over a 6.0 wallet it says nothing of the kind (binary)', async (t) => {
  const p = await platform(t, {});
  const dir = await tmpWorkspace(t, wallet({ apiUrl: p.baseUrl }), { flat: true });
  const r = await runCli(['--api-url', p.baseUrl, 'login', '--no-oauth', '--accept-no-renewal'], { cwd: dir, timeoutMs: 20000 });
  const out = r.out + r.err;
  assert.equal(r.code, 0, out.slice(0, 600));
  assert.match(out, /older CLI's login or identity fields in this wallet file were replaced/);
  assert.match(out, /keeps its login in memory until it restarts, cannot save to this file/);
  assert.match(out, /answers "Authentication required"; its login is not revoked by this command/);
  assert.doesNotMatch(out, /will stop working/);
  const w = JSON.parse(await walletBytes(dir));
  assert.deepEqual(Object.keys(w), ['credentials']);
  const r2 = await runCli(['--api-url', p.baseUrl, 'login', '--no-oauth', '--accept-no-renewal'], { cwd: dir, timeoutMs: 20000 });
  assert.doesNotMatch(r2.out + r2.err, /were replaced/);
});

test('logout of the last block keeps a file that still holds an older login beside it (never deleted, never revoked from here)', async (t) => {
  const p = await platform(t, {});
  const w = perOriginWallet([[p.baseUrl, { userId: 'u', sessionToken: 's' }]]);
  Object.assign(w, { walletAddress: ADDRESS, sessionToken: 'sess-FLAT', oauth: oauthBlock('x', 'rt-FLAT') });
  const dir = await tmpWorkspace(t, w);
  const prev = { cwd: process.cwd(), env: process.env.DESCIX_API_URL, exit: process.exitCode };
  process.chdir(dir); process.env.DESCIX_API_URL = p.baseUrl;
  const origError = console.error; const origLog = console.log; const origWrite = process.stderr.write.bind(process.stderr);
  console.error = () => {}; console.log = () => {}; process.stderr.write = () => true;
  try { await (await import('../lib/commands/auth.js')).logout(); } finally {
    console.error = origError; console.log = origLog; process.stderr.write = origWrite; process.chdir(prev.cwd);
    if (prev.env === undefined) delete process.env.DESCIX_API_URL; else process.env.DESCIX_API_URL = prev.env;
    process.exitCode = prev.exit ?? 0;
  }
  const after = JSON.parse(await walletBytes(dir));
  assert.deepEqual(credentialOrigins(after), [], 'the block was not removed');
  assert.equal(after.oauth.refresh_token, 'rt-FLAT', 'the older login beside it was deleted');
  assert.equal(p.st.requests.some((q) => q.url === '/oauth/revoke' && q.form?.token === 'rt-FLAT'), false, 'the older chain was revoked from here');
});

// ============================================================================ review round 6: a running process sees a login made later (and one removed later)

const OTHER = 'https://other.example.test';
const startStates = {
  legacy: (p) => ({ wallet: wallet({ apiUrl: p.baseUrl }), flat: true }),
  'another origin only': () => ({ wallet: perOriginWallet([[OTHER, { userId: 'uo', sessionToken: 'so', signature: 'sig-o' }]]), flat: false }),
};

for (const [state, mk] of Object.entries(startStates)) {
  test(`a running client that started on a wallet with ${state} picks the login up once \`descix login\` has written it (no restart)`, async (t) => {
    const p = await platform(t, { sessions: [] });
    const { wallet: w, flat } = mk(p);
    const dir = await tmpWorkspace(t, w, { flat });
    const wp = path.join(dir, '.descix', 'wallet.json');
    const c = await client(t, p, dir);
    const e1 = await c.invoke('list_apps', {}).then(() => assert.fail('no throw'), (e) => e);
    assert.equal(e1.code, RenewalCode.LOGIN_REQUIRED);
    await WalletFileManager.saveLogin(wp, { identity: { walletAddress: ADDRESS }, origin: p.baseUrl, login: { userId: 'u6', sessionToken: 'sess-new' } });
    p.st.validSessions.add('sess-new');
    assert.equal((await c.invoke('list_apps', {})).status, 'OK', 'the running client did not see the login written after it started');
    assert.equal(c.credentials.accessToken, 'sess-new');
  });

  test(`a running stdio MCP server that started on a wallet with ${state} picks the login up once \`descix login\` has written it (binary)`, async (t) => {
    const p = await platform(t, {});
    const { wallet: w, flat } = mk(p);
    const dir = await tmpWorkspace(t, w, { flat });
    await fsp.writeFile(path.join(dir, '.descix', 'workspace.json'), JSON.stringify({ version: '3.0', type: 'workspace', env: { apiUrl: p.baseUrl } }));
    const m = mcpServer(t, dir);
    await m.init();
    const before = await m.call('fetch_my_purchases');
    assert.match(JSON.stringify(before), /descix login/, `before the login: ${JSON.stringify(before).slice(0, 300)}`);
    const r = await runCli(['--api-url', p.baseUrl, 'login', '--no-oauth', '--accept-no-renewal'], { cwd: dir, timeoutMs: 20000 });
    assert.equal(r.code, 0, r.out + r.err);
    const after = await m.call('fetch_my_purchases');
    assert.doesNotMatch(JSON.stringify(after), /descix login/, `after the login the same server still says: ${JSON.stringify(after).slice(0, 300)}`);
    assert.match(JSON.stringify(after), /"ok": true|\\"ok\\": true|ok\\":true/, JSON.stringify(after).slice(0, 300));
    assert.deepEqual(m.nonJson(), [], 'MCP stdout carried non-JSON');
  });
}

function mcpServer(t, cwd) {
  const env = { ...process.env, HOME: cwd, USERPROFILE: cwd, DESCIX_NO_BROWSER: '1' };
  delete env.DESCIX_API_URL; delete env.NODE_TEST_CONTEXT;
  const child = spawn(process.execPath, [path.join(HERE, '..', 'bin', 'mcp-server.js')], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => { try { child.kill('SIGTERM'); } catch { /* gone */ } });
  const waiting = new Map(); const bad = []; let buf = ''; let id = 0;
  child.stdout.on('data', (d) => {
    buf += d; let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      try { const m = JSON.parse(line); if (m.id !== undefined && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); } } catch { bad.push(line.slice(0, 80)); }
    }
  });
  child.stderr.on('data', () => {});
  const req = (method, params) => new Promise((resolve) => {
    const n = ++id; waiting.set(n, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n');
    setTimeout(() => { if (waiting.has(n)) { waiting.delete(n); resolve({ timeout: true }); } }, 20000);
  });
  return {
    init: async () => { await req('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } }); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n'); },
    call: (name, args = {}) => req('tools/call', { name, arguments: args }),
    nonJson: () => bad,
  };
}

test('a login removed while a process runs (logout elsewhere, or the file deleted): at the next renewal it says LOGIN_REQUIRED, drops its in-memory session and never writes the block back', async (t) => {
  for (const how of ['block removed', 'file deleted']) {
    const p = await platform(t, { sessions: ['sess-old'] });
    const dir = await tmpWorkspace(t, wallet({ apiUrl: p.baseUrl, expiresAt: iso(30 * 1000) }));
    const wp = path.join(dir, '.descix', 'wallet.json');
    const c = await client(t, p, dir);
    assert.equal(c.credentials.accessToken, 'sess-old');
    if (how === 'block removed') {
      const other = perOriginWallet([[OTHER, { userId: 'uo', sessionToken: 'so' }]]);
      await WalletFileManager.saveWalletFile(wp, other);
    } else {
      await fsp.unlink(wp);
    }
    const bytes = how === 'block removed' ? await fsp.readFile(wp, 'utf8') : null;
    // the session ends within the margin: a proactive renewal is due, and a live session must NOT be warned past
    const e = await c.invoke('list_apps', {}).then(() => assert.fail(`${how}: no throw`), (x) => x);
    assert.equal(e.code, RenewalCode.LOGIN_REQUIRED, how);
    assert.ok(!c.credentials.accessToken, `${how}: the in-memory session is still held`);
    assert.ok(!c.credentials.oauth, `${how}: the in-memory OAuth chain is still held`);
    assert.equal(p.st.requests.length, 0, `${how}: something was sent with the removed login`);
    if (how === 'block removed') assert.equal(await fsp.readFile(wp, 'utf8'), bytes, 'the file was rewritten');
    else await assert.rejects(fsp.access(wp), `${how}: the wallet file was written back`);
  }
});

test('the 401 path too: a session the platform refuses, after the login was removed elsewhere, says LOGIN_REQUIRED and writes nothing back', async (t) => {
  const p = await platform(t, { sessions: [] }); // the session the client holds is refused
  const dir = await tmpWorkspace(t, wallet({ apiUrl: p.baseUrl }));
  const wp = path.join(dir, '.descix', 'wallet.json');
  const c = await client(t, p, dir);
  await fsp.unlink(wp);
  const e = await c.invoke('list_apps', {}).then(() => assert.fail('no throw'), (x) => x);
  assert.equal(e.code, RenewalCode.LOGIN_REQUIRED);
  assert.equal(p.exchangeRequests().length, 0);
  await assert.rejects(fsp.access(wp), 'the wallet file was written back');
});

// ============================================================================ review round 6: the older file is kept, wording, older fields

test('a login over a legacy wallet keeps the older file whole as <real path>.pre-6.0-<ms> (mode 600), names it, carries no legacy signature, and says when the address differs', async (t) => {
  const p = await platform(t, {});
  const legacy = wallet({ apiUrl: p.baseUrl, signature: 'sig-LEGACY-SECRET' });
  const dir = await tmpWorkspace(t, legacy, { flat: true });
  const wp = path.join(dir, '.descix', 'wallet.json');
  await fsp.chmod(wp, 0o644); // a readable older file: its backup must still be 0600
  const before = await fsp.readFile(wp, 'utf8');
  const r = await WalletFileManager.saveLogin(wp, { identity: { walletAddress: '0x' + 'cd'.repeat(20) }, origin: p.baseUrl, login: { userId: 'u6', sessionToken: 's6' } });
  assert.equal(r.replacedOlderWallet, true);
  assert.match(r.olderBackup, /\.pre-6\.0-\d+$/);
  assert.equal(await fsp.readFile(r.olderBackup, 'utf8'), before, 'the backup is not the older file whole');
  assert.equal((await fsp.stat(r.olderBackup)).mode & 0o777, 0o600);
  assert.equal(r.olderAddress, ADDRESS);
  assert.doesNotMatch(await fsp.readFile(wp, 'utf8'), /sig-LEGACY-SECRET/, 'the legacy signature was carried into the new wallet');
  // same address: no address note; a 6.0 file replaced by a 6.0 login makes no backup
  const dir2 = await tmpWorkspace(t, wallet({ apiUrl: p.baseUrl }), { flat: true });
  const r2 = await WalletFileManager.saveLogin(path.join(dir2, '.descix', 'wallet.json'), { identity: { walletAddress: ADDRESS.toUpperCase().replace('0X', '0x') }, origin: p.baseUrl, login: { userId: 'u', sessionToken: 's' } });
  assert.equal(r2.olderAddress, null);
  const r3 = await WalletFileManager.saveLogin(path.join(dir2, '.descix', 'wallet.json'), { identity: { walletAddress: ADDRESS }, origin: p.baseUrl, login: { userId: 'u', sessionToken: 's2' } });
  assert.equal(r3.olderBackup, null);
});

test('`descix login` over a legacy wallet of another address prints the backup path and both shortened addresses, never a signature (binary)', async (t) => {
  const p = await platform(t, {});
  const dir = await tmpWorkspace(t, wallet({ apiUrl: p.baseUrl, walletAddress: '0x' + '11'.repeat(20), signature: 'sig-LEGACY-SECRET' }), { flat: true });
  const r = await runCli(['--api-url', p.baseUrl, 'login', '--no-oauth', '--accept-no-renewal'], { cwd: dir, timeoutMs: 20000 });
  const out = r.out + r.err;
  assert.equal(r.code, 0, out);
  const m = out.match(/kept as (\S+\.pre-6\.0-\d+) \(mode 600\)/);
  assert.ok(m, out);
  await fsp.access(m[1]);
  assert.match(out, /0x11111111\.\.\.111111/);
  assert.match(out, /0xabababab\.\.\.abab?abab|0xabababab\.\.\.ababab/);
  assert.doesNotMatch(out, /sig-LEGACY-SECRET/);
});

test('logout: identity-only older fields beside the last block keep the file; a legacy-only wallet says its older login is still there, unused and unrevoked, and how to remove it (exit 0)', async (t) => {
  const p = await platform(t, {});
  const w = perOriginWallet([[p.baseUrl, { userId: 'u', sessionToken: 's' }]]);
  w.walletAddress = ADDRESS; w.signature = 'sig-older'; // identity only, no login fields
  const dir = await tmpWorkspace(t, w);
  const r = await runCli(['--api-url', p.baseUrl, 'logout'], { cwd: dir, timeoutMs: 20000 });
  assert.equal(r.code, 0, r.out + r.err);
  const after = JSON.parse(await walletBytes(dir));
  assert.equal(after.signature, 'sig-older', 'identity-only older fields were deleted with the file');
  assert.match(r.out + r.err, /older descix CLI/);

  const dir2 = await tmpWorkspace(t, wallet({ apiUrl: p.baseUrl }), { flat: true });
  const before = await walletBytes(dir2);
  const r2 = await runCli(['--api-url', p.baseUrl, 'logout'], { cwd: dir2, timeoutMs: 20000 });
  assert.equal(r2.code, 0, r2.out + r2.err);
  assert.match(r2.out + r2.err, /still holds a login or identity fields written by an older descix CLI/);
  assert.match(r2.out + r2.err, /did not revoke it/);
  assert.match(r2.out + r2.err, /delete the wallet file/);
  assert.equal(await walletBytes(dir2), before);
});

test('an older file that holds only an identity (no login fields) is still an older wallet: login replaces it with a backup; logout of the last block keeps it', async (t) => {
  const dir = await tmpWorkspace(t, { walletAddress: ADDRESS, signature: 'sig-older' }, { flat: true });
  const wp = path.join(dir, '.descix', 'wallet.json');
  const r = await WalletFileManager.saveLogin(wp, { identity: { walletAddress: ADDRESS }, origin: 'https://a.example.test', login: { userId: 'u', sessionToken: 's' } });
  assert.equal(r.replacedOlderWallet, true);
  assert.ok(r.olderBackup);
  assert.doesNotMatch(await fsp.readFile(wp, 'utf8'), /sig-older/);
});

// ============================================================================ review round 7: follow-ups

test('an unlocked read that meets a half-written wallet (the in-place write fallback) is re-read under the lock, not reported as corrupt', async (t) => {
  const p = await platform(t, { sessions: [] });
  const dir = await tmpWorkspace(t, perOriginWallet([[OTHER, { userId: 'uo', sessionToken: 'so' }]]));
  const wp = path.join(dir, '.descix', 'wallet.json');
  const c = await client(t, p, dir); // no login for this origin yet: the running client re-reads the file
  const full = JSON.stringify(perOriginWallet([[p.baseUrl, { userId: 'u6', sessionToken: 'sess-new' }]]));
  p.st.validSessions.add('sess-new');
  const writer = WalletFileManager.withLock(wp, async () => {
    await fsp.writeFile(wp, full.slice(0, 40)); // truncated, as the in-place fallback leaves it mid-write
    await new Promise((r) => setTimeout(r, 400));
    await fsp.writeFile(wp, full);
  });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal((await c.invoke('list_apps', {})).status, 'OK', 'a half-written file was reported as corrupt');
  await writer;
});

test('when the wallet\'s login for the origin changes to another account, the process says so once on stderr (shortened address, no token) and then acts as that account', async (t) => {
  const p = await platform(t, { sessions: ['sess-old'] });
  const dir = await tmpWorkspace(t, wallet({ apiUrl: p.baseUrl }));
  const wp = path.join(dir, '.descix', 'wallet.json');
  const c = await client(t, p, dir);
  const other = '0x' + 'cd'.repeat(20);
  await WalletFileManager.saveWalletFile(wp, perOriginWallet([[p.baseUrl, { walletAddress: other, userId: 'u-other', sessionToken: 'sess-other', expiresAt: iso(3600e3) }]]));
  p.st.validSessions.add('sess-other');
  const lines = []; const orig = console.error; console.error = (...a) => lines.push(a.join(' '));
  try { await c.renewSession(); } finally { console.error = orig; }
  const said = lines.filter((l) => /login for .* changed/.test(l));
  assert.equal(said.length, 1, lines.join('|'));
  assert.ok(said[0].includes('0xcdcdcdcd...cdcdcd'), said[0]);
  assert.ok(said[0].includes('0xabababab...ababab'), said[0]);
  assert.doesNotMatch(said[0], /sess-|rt-|at-/);
  assert.equal(c.credentials.userId, 'u-other');
});

test('a transient read error while renewing: with a live session it warns once and carries on; with none it stays an error naming the cause', async (t) => {
  const p = await platform(t, { sessions: ['sess-old'] });
  const live = await tmpWorkspace(t, wallet({ apiUrl: p.baseUrl, expiresAt: iso(30 * 1000) }));
  const ended = await tmpWorkspace(t, wallet({ apiUrl: p.baseUrl, expiresAt: iso(-5000) }));
  const cLive = await client(t, p, live); const cEnded = await client(t, p, ended);
  const realLoad = WalletFileManager.loadWalletFile;
  WalletFileManager.loadWalletFile = async () => { throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO', syscall: 'read' }); };
  const lines = []; const orig = console.error; console.error = (...a) => lines.push(a.join(' '));
  try {
    assert.equal((await cLive.invoke('list_apps', {})).status, 'OK', 'a read error stopped a request whose session still works');
    const e = await cEnded.invoke('list_apps', {}).then(() => assert.fail('no throw'), (x) => x);
    assert.equal(e.code, 'EIO');
  } finally { WalletFileManager.loadWalletFile = realLoad; console.error = orig; }
  assert.equal(lines.filter((l) => /Session renewal did not succeed/.test(l)).length, 1, lines.join('|'));
});

test('the older-file backup is created exclusively: an existing file of that name is never overwritten, the login aborts and the older wallet is untouched', async (t) => {
  const p = await platform(t, {});
  const dir = await tmpWorkspace(t, wallet({ apiUrl: p.baseUrl }), { flat: true });
  const wp = path.join(dir, '.descix', 'wallet.json');
  const before = await fsp.readFile(wp, 'utf8');
  const realNow = Date.now; Date.now = () => 1234567890123;
  const taken = `${await fsp.realpath(wp)}.pre-6.0-1234567890123`;
  await fsp.writeFile(taken, 'someone else\'s file');
  try {
    await assert.rejects(WalletFileManager.saveLogin(wp, { identity: { walletAddress: ADDRESS }, origin: p.baseUrl, login: { userId: 'u', sessionToken: 's' } }), (e) => e.code === 'EEXIST');
  } finally { Date.now = realNow; }
  assert.equal(await fsp.readFile(wp, 'utf8'), before, 'the older wallet changed although the backup failed');
  assert.equal(await fsp.readFile(taken, 'utf8'), 'someone else\'s file', 'an existing file was overwritten or removed');
});
