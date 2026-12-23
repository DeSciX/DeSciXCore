/**
 * The shell names its bound app's community on every Powch sign-in (POWCH_LOGIN `communityId`),
 * which Powch's first-run walkthrough (FirstRunFlowController) shows as a display hint. The
 * community comes from one owner (src/powch/shellCommunity.js, over AppData.selectedApp); no
 * community means the field is OMITTED, never guessed; a caller that names its own is refused.
 *
 * Powch's side of the contract (DeSciX_Powch packages/react/src/core/hostRequestFields.js):
 * POWCH_LOGIN and POWCH_AUTH accept `communityId`; a malformed value refuses the whole request
 * (COMMUNITY_INVALID); POWCH_CONNECT_WALLET does not take it.
 *
 * Run: `node --test tests/powch-sign-in-community.test.js` from descix-app-sdk/.
 */

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { PowchBridgeClient } from '../src/util/PowchBridgeClient.js';
import { registerHeldIdentityReader } from '../src/util/sessionGeneration.js';
import { shellCommunityId } from '../src/powch/shellCommunity.js';
import { descixSessionRequest } from '../src/powch/sessionRequest.js';

registerHeldIdentityReader(() => null);

const HERE = dirname(fileURLToPath(import.meta.url));
const ORIGIN = 'https://powch.test';
let listeners;
let iframe;

beforeEach(() => {
  listeners = [];
  iframe = { delivered: [] };
  iframe.contentWindow = { postMessage: (msg) => iframe.delivered.push(msg) };
  globalThis.window = {
    location: { origin: 'https://host.test' },
    addEventListener: (type, fn) => { if (type === 'message') listeners.push(fn); },
    removeEventListener: (type, fn) => { listeners = listeners.filter((l) => l !== fn); },
  };
  globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
});
afterEach(() => { delete globalThis.window; delete globalThis.requestAnimationFrame; });

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

function readyBridge(extra = {}) {
  const bridge = new PowchBridgeClient({ bridgeUrl: ORIGIN, ...extra });
  bridge.activate();
  bridge.registerIframe(iframe);
  for (const fn of listeners) fn({ origin: ORIGIN, source: iframe.contentWindow, data: { type: 'POWCH_READY' } });
  return bridge;
}

/** Send one request, answer it, and return the message Powch received. */
async function sent(bridge, call) {
  const result = call(bridge);
  await tick();
  const msg = iframe.delivered.at(-1);
  assert.ok(msg, 'a message was posted');
  for (const fn of listeners) fn({ origin: ORIGIN, source: iframe.contentWindow, data: { type: 'POWCH_RESPONSE', requestId: msg.requestId, success: true, payload: {} } });
  await result;
  bridge.destroy();
  return msg;
}

// --- the owner ---

/** Run fn with console.error captured; returns [result, lines]. */
function capturingErrors(fn) {
  const lines = [];
  const orig = console.error;
  console.error = (...a) => lines.push(a.join(' '));
  try { return [fn(), lines]; } finally { console.error = orig; }
}

const BOUND = { appId: 'egpt-frqtl' };

test('shellCommunityId: standalone, the selected app is the bound app: its community', () => {
  assert.equal(shellCommunityId({ selectedApp: { app_id: 'egpt-frqtl', community_id: 'egpt' }, appModeConfig: BOUND }), 'egpt');
});

test('shellCommunityId: the store (no bound app) names none, even with a selectedApp restored from storage', () => {
  const [id, errors] = capturingErrors(() => shellCommunityId({ selectedApp: { app_id: 'egpt-frqtl', community_id: 'egpt' }, appModeConfig: null }));
  assert.equal(id, null);
  assert.deepEqual(errors, []);
  assert.equal(shellCommunityId({ selectedApp: { app_id: 'x', community_id: 'egpt' }, selectedCommunity: { community_id: 'daita' } }), null);
});

test('shellCommunityId: standalone, a selected app that is not the bound app names none', () => {
  assert.equal(shellCommunityId({ selectedApp: { app_id: 'daita-economy', community_id: 'daita' }, appModeConfig: BOUND }), null);
});

test('shellCommunityId: standalone, before the bound app is selected (the binding carries no community): none', () => {
  assert.equal(shellCommunityId({ selectedApp: null, appModeConfig: BOUND }), null);
  assert.equal(shellCommunityId({ selectedApp: { app_id: 'egpt-frqtl' }, appModeConfig: BOUND }), null);
});

test('shellCommunityId: the id is passed as the record holds it (no format check in the shell)', () => {
  for (const id of ['egpt', 'EGPT', 'my-comm']) {
    const [got, errors] = capturingErrors(() => shellCommunityId({ selectedApp: { app_id: 'egpt-frqtl', community_id: id }, appModeConfig: BOUND }));
    assert.equal(got, id);
    assert.deepEqual(errors, []);
  }
});

test('shellCommunityId: an empty or non-string community_id names none', () => {
  for (const bad of ['', 42, {}, null, undefined]) {
    assert.equal(shellCommunityId({ selectedApp: { app_id: 'egpt-frqtl', community_id: bad }, appModeConfig: BOUND }), null, JSON.stringify(bad));
  }
});

test('shellCommunityId: no AppData is a wiring error, thrown', () => {
  assert.throws(() => shellCommunityId(undefined), /appData \(the shell AppData\) is required/);
});

test('app-sdk does not import @descix/cloud-core (a browser SDK never depends on server core)', () => {
  const src = readFileSync(join(HERE, '../src/powch/shellCommunity.js'), 'utf8');
  assert.doesNotMatch(src, /@descix\/cloud-core/);
  const pkg = JSON.parse(readFileSync(join(HERE, '../package.json'), 'utf8'));
  assert.equal(pkg.dependencies?.['@descix/cloud-core'], undefined);
});

// --- the bridge ---

test('login() carries the shell app\'s communityId to Powch', { timeout: 3000 }, async () => {
  const msg = await sent(readyBridge({ getCommunityId: () => 'egpt' }), (b) => b.login(descixSessionRequest()));
  assert.equal(msg.type, 'POWCH_LOGIN');
  assert.equal(msg.payload.communityId, 'egpt');
  assert.equal(msg.payload.registerDeSciX, true);
});

test('the community is read at send time, not at construction', { timeout: 3000 }, async () => {
  let current = null;
  const bridge = readyBridge({ getCommunityId: () => current });
  current = 'daita';
  const msg = await sent(bridge, (b) => b.login({}));
  assert.equal(msg.payload.communityId, 'daita');
});

test('request() routed to POWCH_LOGIN carries it too', { timeout: 3000 }, async () => {
  const msg = await sent(readyBridge({ getCommunityId: () => 'egpt' }), (b) => b.request({ registerDeSciX: true }));
  assert.equal(msg.type, 'POWCH_LOGIN');
  assert.equal(msg.payload.communityId, 'egpt');
});

test('no community: the field is omitted, not sent as null', { timeout: 3000 }, async () => {
  const msg = await sent(readyBridge({ getCommunityId: () => null }), (b) => b.login({}));
  assert.equal(msg.type, 'POWCH_LOGIN');
  assert.equal('communityId' in msg.payload, false, `payload keys: ${Object.keys(msg.payload)}`);
});

test('a bridge with no community owner sends no field', { timeout: 3000 }, async () => {
  const msg = await sent(readyBridge(), (b) => b.login({}));
  assert.equal('communityId' in msg.payload, false);
});

test('a wallet-only request (POWCH_CONNECT_WALLET, which does not take it) carries no communityId', { timeout: 3000 }, async () => {
  const msg = await sent(readyBridge({ getCommunityId: () => 'egpt' }), (b) => b.request({ require: ['wallet'] }));
  assert.equal(msg.type, 'POWCH_CONNECT_WALLET');
  assert.equal('communityId' in msg.payload, false);
});

test('a caller that names communityId is refused, nothing posted', { timeout: 3000 }, async () => {
  const bridge = readyBridge({ getCommunityId: () => 'egpt' });
  await assert.rejects(bridge.login({ communityId: 'other' }), /may not name communityId; the shell sends its bound app's community itself/);
  await tick();
  assert.equal(iframe.delivered.length, 0);
  bridge.destroy();
});

test('getCommunityId that is not a function is refused at construction', () => {
  assert.throws(() => new PowchBridgeClient({ bridgeUrl: ORIGIN, getCommunityId: 'egpt' }), /getCommunityId must be a function/);
});

// --- the wiring: the shell's provider hands the bridge the owner, not a second derivation ---

test('PowchBridgeProvider wires the bridge to shellCommunityId(AppData)', () => {
  const src = readFileSync(join(HERE, '../src/providers/PowchBridgeProvider.jsx'), 'utf8');
  assert.match(src, /getCommunityId:\s*\(\)\s*=>\s*shellCommunityId\(AppData\)/);
  assert.match(src, /import \{ shellCommunityId \} from '\.\.\/powch\/shellCommunity\.js'/);
});
