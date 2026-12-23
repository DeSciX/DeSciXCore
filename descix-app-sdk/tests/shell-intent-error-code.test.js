/**
 * A refused approval (device_complete, complete_connect_ceremony) keeps the server's refusal `code` and HTTP
 * status all the way to the Error the pending intent fails with (pendingIntentState.error), so the widget that
 * shows the intent can act on PLATFORM_SESSION_REQUIRED. Two layers used to drop them: ApiAuth's catch (it
 * returned { status, message }) and shellIntents' completers (they threw a bare Error).
 *
 * Measured at the global fetch seam (the refusal is a real HTTP 403 JSON answer) through the real Api,
 * makeCommandRequestJSON, shellIntents and createIntentResumer.
 *
 * Run: node --test tests/shell-intent-error-code.test.js
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, '..', 'src');

globalThis.__VITE_ENV__ = { VITE_DEBUG_PROXY: '', MODE: 'test' };
const loc = { search: '', pathname: '/', origin: 'https://shell.example.invalid', assign: () => {} };
globalThis.window = { location: loc };
Object.defineProperty(globalThis, 'location', { configurable: true, writable: true, value: loc });

function mapStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    clear: () => m.clear(),
  };
}
Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: mapStorage() });
const session = mapStorage();
Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, writable: true, value: session });

registerHooks({
  load(url, context, nextLoad) {
    if (!url.includes('/descix-app-sdk/src/')) return nextLoad(url, context);
    const r = nextLoad(url, { ...context, format: 'module' });
    let src = typeof r.source === 'string' ? r.source : Buffer.from(r.source).toString('utf8');
    src = src.replaceAll('import.meta.env', 'globalThis.__VITE_ENV__');
    return { ...r, source: src };
  },
});

const REFUSAL_MESSAGE = 'device_complete approves a sign-in or a connection, which only a session signed in on the platform may do.';
let reply = null; // { httpStatus, body }
globalThis.fetch = async () => ({
  ok: reply.httpStatus >= 200 && reply.httpStatus < 300,
  status: reply.httpStatus,
  json: async () => reply.body,
  text: async () => JSON.stringify(reply.body),
  headers: { get: () => 'application/json' },
});
const refuse = (code, httpStatus = 403, message = REFUSAL_MESSAGE) => {
  reply = { httpStatus, body: { status: 'ERROR', ...(code ? { code } : {}), message } };
};

const PI = await import(join(SRC, 'util', 'pendingIntent.js'));
const { SHELL_INTENT_HANDLERS } = await import(join(SRC, 'util', 'shellIntents.js'));
const { AppData } = await import(join(SRC, 'util', 'AppData.jsx'));
const { Api } = await import(join(SRC, 'util', 'api', 'index.js'));
const K = PI.PENDING_INTENT_KINDS;

const DEVICE = { kind: K.DEVICE_LOGIN, payload: { userCode: 'TST-001' } };
const CONNECT = { kind: K.MCP_CONNECT, payload: { ceremonyId: 'cer-1' } };

beforeEach(() => {
  session.clear();
  AppData.sessionInfo = { id: 'user-test', access_token: 'tok' };
  const origError = console.error;
  console.error = () => {}; // the Api layer logs each refusal; the assertions read the values
  globalThis.__restoreConsole = () => { console.error = origError; };
});

async function rejection(promise) {
  try {
    await promise;
  } catch (e) {
    return e;
  } finally {
    globalThis.__restoreConsole();
  }
  assert.fail('expected a rejection');
}

for (const [name, intent] of [['device login', DEVICE], ['connect ceremony', CONNECT]]) {
  const handler = SHELL_INTENT_HANDLERS[intent.kind];

  test(`${name}: a refused approval throws an Error with the server's code and HTTP status`, async () => {
    refuse('PLATFORM_SESSION_REQUIRED');
    const err = await rejection(handler(intent));
    assert.ok(err instanceof Error);
    assert.equal(err.code, 'PLATFORM_SESSION_REQUIRED');
    assert.equal(err.status, 403);
    assert.equal(err.message, REFUSAL_MESSAGE);
  });

  test(`${name}: a refusal without a code carries no code (never "undefined"), and keeps its status`, async () => {
    refuse(null, 409, 'already completed');
    const err = await rejection(handler(intent));
    assert.equal('code' in err, false);
    assert.equal(err.status, 409);
    assert.equal(err.message, 'already completed');
  });
}

test('the code reaches the pending intent\'s FAILED state (pendingIntentState.error), as a widget reads it', async () => {
  PI.capture({ kind: K.DEVICE_LOGIN, payload: { userCode: 'TST-001' }, expiresAt: Date.now() + 600_000 });
  refuse('PLATFORM_SESSION_REQUIRED');
  const states = [];
  const r = await PI.createIntentResumer(SHELL_INTENT_HANDLERS, { onState: (s) => states.push(s) })();
  globalThis.__restoreConsole();
  assert.equal(r.status, PI.PENDING_INTENT_STATUS.FAILED);
  assert.equal(r.error.code, 'PLATFORM_SESSION_REQUIRED');
  assert.equal(r.error.status, 403);
  assert.equal(states.at(-1).error.code, 'PLATFORM_SESSION_REQUIRED');
});

test('Api.completeDeviceLogin and Api.completeConnectCeremony return the code and the HTTP status of a refusal', async () => {
  refuse('PLATFORM_SESSION_REQUIRED');
  const d = await Api.completeDeviceLogin({ user_code: 'TST-001', tos_accepted: true });
  const c = await Api.completeConnectCeremony({ ceremony_id: 'cer-1' });
  globalThis.__restoreConsole();
  for (const result of [d, c]) {
    assert.equal(result.status, 'ERROR');
    assert.equal(result.code, 'PLATFORM_SESSION_REQUIRED');
    assert.equal(result.httpStatus, 403);
  }
});

test('connect: an OK answer without a redirect still fails, with no code', async () => {
  reply = { httpStatus: 200, body: { status: 'OK', message: {} } };
  const err = await rejection(SHELL_INTENT_HANDLERS[K.MCP_CONNECT](CONNECT));
  assert.equal(err.message, 'Ceremony completion returned no redirect');
  assert.equal('code' in err, false);
  assert.equal('status' in err, false);
});
