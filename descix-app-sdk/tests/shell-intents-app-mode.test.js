/**
 * A shell bound to one app (AppData.appModeConfig, set at SDK_READY from the app binding) captures no
 * /device, /connect or ?code= link. It sends nothing, holds nothing, leaves the URL alone, and logs a
 * console.error naming the platform page that approves the link. The store shell (no binding) is unchanged.
 *
 * Measured at the global fetch seam, sessionStorage (the pending intent's one home) and console.error.
 * AppContext.jsx is real JSX and does not load under node, so its app-mode call is pinned by a source check.
 *
 * Run: node --test tests/shell-intents-app-mode.test.js
 */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, '..', 'src');
const ORIGIN = 'https://egpt-frqtl.dev.descix.net';

globalThis.__VITE_ENV__ = { VITE_DEBUG_PROXY: '', MODE: 'test' };
const loc = { search: '', pathname: '/', origin: ORIGIN, assign: () => {} };
globalThis.window = { location: loc };
Object.defineProperty(globalThis, 'location', { configurable: true, writable: true, value: loc });

function mapStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    clear: () => m.clear(),
    get size() { return m.size; },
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

const FUTURE_S = Math.floor(Date.now() / 1000) + 600;
const sent = [];
globalThis.fetch = async (_url, init) => {
  const body = JSON.parse(init.body);
  sent.push(body);
  const reply = body.command === 'device_validate'
    ? { status: 'OK', message: { user_code: 'TST-001', status: 'pending', expires_at: { _seconds: FUTURE_S, _nanoseconds: 0 } } }
    : { status: 'ERROR', message: `unmocked ${body.command}` };
  return { ok: true, status: 200, json: async () => reply, text: async () => JSON.stringify(reply), headers: { get: () => 'application/json' } };
};

const shellIntents = await import(join(SRC, 'util', 'shellIntents.js'));
const { captureShellIntentFromLocation } = shellIntents;
const { AppData } = await import(join(SRC, 'util', 'AppData.jsx'));
const PI = await import(join(SRC, 'util', 'pendingIntent.js'));

const errors = [];
const origError = console.error;
beforeEach(() => {
  session.clear();
  sent.length = 0;
  errors.length = 0;
  AppData.appModeConfig = null;
  console.error = (...a) => errors.push(a.map(String).join(' '));
});
afterEach(() => { console.error = origError; AppData.appModeConfig = null; });

const bind = () => { AppData.appModeConfig = { appId: 'egpt-frqtl', url: `${ORIGIN}/dev/egpt-frqtl/site/`, defaultView: null }; };

const LINKS = [
  { pathname: '/device', search: '?code=TST-001', page: '/device' },
  { pathname: '/device', search: '', page: '/device' },
  { pathname: '/', search: '?code=TST-001', page: '/device' },
  { pathname: '/connect', search: '?ceremony=cer-1', page: '/connect' },
  { pathname: '/approve', search: '?window=win-1', page: '/approve' },
  { pathname: '/approve', search: '', page: '/approve' },
];

for (const link of LINKS) {
  test(`a shell bound to an app captures nothing from ${link.pathname}${link.search}, sends nothing, keeps the URL, and names ${link.page} on the platform site`, async () => {
    bind();
    const { intent, carried } = await captureShellIntentFromLocation({ ...link, origin: ORIGIN });
    assert.equal(intent, null);
    assert.equal(carried, false, 'the URL is the app\'s: it is not stripped');
    assert.equal(sent.length, 0, 'no device_validate (nor anything else) is sent');
    assert.equal(PI.peek(), null, 'no pending intent is held');
    assert.equal(errors.length, 1, JSON.stringify(errors));
    assert.match(errors[0], /bound to the app 'egpt-frqtl'/);
    assert.ok(errors[0].includes(`Open ${link.page} on the platform's main site`), errors[0]);
    assert.doesNotMatch(errors[0].replaceAll(ORIGIN, '<this app>'), /descix\.net/, "no literal apex host (the app's own origin aside)");
    assert.doesNotMatch(errors[0], /TST-001|cer-1|win-1/, 'the code itself is not logged');
  });
}

test('a shell bound to an app logs nothing for a URL that carries no intent link', async () => {
  bind();
  const r = await captureShellIntentFromLocation({ pathname: '/chat', search: '?view=chat', origin: ORIGIN });
  assert.deepEqual(r, { intent: null, carried: false });
  assert.equal(errors.length, 0);
  assert.equal(shellIntents.refuseShellIntentInAppMode({ pathname: '/', search: '' }, 'egpt-frqtl'), false);
});

test('refuseShellIntentInAppMode needs the bound app id', () => {
  assert.equal(typeof shellIntents.refuseShellIntentInAppMode, 'function');
  for (const bad of [undefined, null, '']) {
    assert.throws(() => shellIntents.refuseShellIntentInAppMode({ pathname: '/device', search: '' }, bad), TypeError);
  }
});

test('write-window: the app-bound refusal covers every page the approval table names (driven off APPROVAL_PAGES)', async () => {
  const AP = await import(join(SRC, 'util', 'approvalPages.js'));
  bind();
  for (const page of AP.APPROVAL_PAGES) {
    errors.length = 0;
    assert.equal(shellIntents.refuseShellIntentInAppMode({ pathname: page, search: '', origin: ORIGIN }, 'egpt-frqtl'), true, page);
    assert.ok(errors[0].includes(`Open ${page} on the platform's main site`), errors[0]);
  }
});

test('write-window: the store shell captures /approve?window= as a write-window intent, validates nothing, and strips the URL', async () => {
  for (const pathname of ['/approve', '/approve/']) {
    session.clear();
    const { intent, carried } = await captureShellIntentFromLocation({ pathname, search: '?window=win-1', origin: 'https://dev.descix.net' });
    assert.equal(carried, true, pathname);
    assert.equal(intent.kind, PI.PENDING_INTENT_KINDS.WRITE_WINDOW);
    assert.deepEqual(intent.payload, { windowId: 'win-1' });
    assert.equal(PI.peek().kind, 'write-window');
  }
  assert.equal(sent.length, 0, 'the guest read of the request is the page\'s, not the capture\'s');
  assert.equal(errors.length, 0);
});

test('write-window: /approve with no window parameter captures nothing and leaves the URL alone', async () => {
  const r = await captureShellIntentFromLocation({ pathname: '/approve', search: '', origin: 'https://dev.descix.net' });
  assert.deepEqual(r, { intent: null, carried: false });
  assert.equal(PI.peek(), null);
});

test('the store shell (no binding) still captures a /device link (the control)', async () => {
  const { intent, carried } = await captureShellIntentFromLocation({ pathname: '/device', search: '?code=TST-001', origin: 'https://dev.descix.net' });
  assert.equal(carried, true);
  assert.deepEqual(intent.payload, { userCode: 'TST-001' });
  assert.equal(sent.filter((b) => b.command === 'device_validate').length, 1);
  assert.equal(errors.length, 0);
});

test('AppContext: the STANDALONE_APP boot branch, which never reaches the SDK_CHECKED capture, runs the app-mode refusal', () => {
  const src = readFileSync(join(SRC, 'AppContext.jsx'), 'utf8');
  const branch = src.slice(src.indexOf("if (payload?.mode === 'STANDALONE_APP')"), src.indexOf('case AppContextEvent.SDK_FAILED'));
  assert.ok(branch.length > 0);
  assert.match(branch, /refuseShellIntentInAppMode\(window\.location, payload\.appId\)/);
  assert.ok(branch.indexOf('refuseShellIntentInAppMode(') < branch.indexOf('return;'), 'before the branch returns');
});

// ── intent pages are whole paths, never prefixes ─────────────────────────────────────────────────

test('shellIntentPage: exactly /device, /connect or /approve, one trailing slash allowed; nothing that merely starts with them', () => {
  assert.equal(typeof shellIntents.shellIntentPage, 'function');
  for (const [path, page] of [['/device', '/device'], ['/device/', '/device'], ['/connect', '/connect'], ['/connect/', '/connect'], ['/approve', '/approve'], ['/approve/', '/approve']]) {
    assert.equal(shellIntents.shellIntentPage(path), page, path);
  }
  for (const path of ['/devices', '/devices/x', '/device/x', '/device//', '/deviceX', '/connections', '/connect/x', '/connectx', '/approvals', '/approve/x', '/approvex', '/Device', '/', '', '/p/device', undefined]) {
    assert.equal(shellIntents.shellIntentPage(path), null, String(path));
  }
});

const NOT_INTENTS = [
  { pathname: '/devices', search: '' },
  { pathname: '/device/x', search: '' },
  { pathname: '/connections', search: '?ceremony=cer-1' },
  { pathname: '/connect/x', search: '?ceremony=cer-1' },
  { pathname: '/approvals', search: '?window=win-1' },
  { pathname: '/approve/x', search: '?window=win-1' },
];

for (const link of NOT_INTENTS) {
  test(`the store shell captures nothing from ${link.pathname}${link.search} and leaves the URL alone`, async () => {
    const r = await captureShellIntentFromLocation({ ...link, origin: 'https://dev.descix.net' });
    assert.deepEqual(r, { intent: null, carried: false });
    assert.equal(sent.length, 0, 'nothing is validated');
    assert.equal(PI.peek(), null);
  });

  test(`a shell bound to an app treats ${link.pathname}${link.search} as the app's own route: no refusal is logged`, async () => {
    bind();
    const r = await captureShellIntentFromLocation({ ...link, origin: ORIGIN });
    assert.deepEqual(r, { intent: null, carried: false });
    assert.equal(errors.length, 0, JSON.stringify(errors));
    assert.equal(shellIntents.refuseShellIntentInAppMode(link, 'egpt-frqtl'), false);
  });
}

test('the store shell still captures /device/?code= and /connect/?ceremony= (trailing slash)', async () => {
  const d = await captureShellIntentFromLocation({ pathname: '/device/', search: '?code=TST-001', origin: 'https://dev.descix.net' });
  assert.equal(d.carried, true);
  assert.deepEqual(d.intent.payload, { userCode: 'TST-001' });
  session.clear();
  const c = await captureShellIntentFromLocation({ pathname: '/connect/', search: '?ceremony=cer-1', origin: 'https://dev.descix.net' });
  assert.equal(c.carried, true);
  assert.deepEqual(c.intent.payload, { ceremonyId: 'cer-1' });
});

test('every shell site that reserves the intent paths asks shellIntentPage, and app-sdk exports it', () => {
  const src = readFileSync(join(SRC, 'AppContext.jsx'), 'utf8');
  assert.doesNotMatch(src, /startsWith\(['"]\/(device|connect)['"]\)/, 'no prefix match of the intent paths');
  assert.match(src, /if \(shellIntentPage\(path\)\) \{/);
  const shell = readFileSync(join(SRC, 'util', 'shellIntents.js'), 'utf8');
  assert.doesNotMatch(shell, /startsWith\(['"]\/(device|connect)['"]\)/);
  assert.match(readFileSync(join(SRC, 'index.js'), 'utf8'), /export \{ APPROVAL_PAGE, APPROVAL_PAGES, APPROVAL_PAGE_PATHS, shellIntentPage \} from '\.\/util\/approvalPages\.js';/);
});

// ── the approval pages have one owner, which imports nothing ─────────────────────────────────────

test('util/approvalPages.js imports nothing, so the edge worker can bundle it', () => {
  const src = readFileSync(join(SRC, 'util', 'approvalPages.js'), 'utf8');
  assert.doesNotMatch(src, /^\s*import[\s({]/m, 'no static import');
  assert.doesNotMatch(src, /import\s*\(|require\s*\(|import\.meta/, 'no dynamic import, require or import.meta');
});

test('approvalPages: the page table, the exact paths the edge redirects, and the one matcher (shellIntents re-exports it)', async () => {
  const AP = await import(join(SRC, 'util', 'approvalPages.js'));
  assert.deepEqual({ ...AP.APPROVAL_PAGE }, { DEVICE: '/device', CONNECT: '/connect', APPROVE: '/approve' });
  assert.deepEqual([...AP.APPROVAL_PAGES], ['/device', '/connect', '/approve']);
  assert.deepEqual([...AP.APPROVAL_PAGE_PATHS].sort(), ['/approve', '/approve/', '/connect', '/connect/', '/device', '/device/']);
  for (const t of [AP.APPROVAL_PAGE, AP.APPROVAL_PAGES, AP.APPROVAL_PAGE_PATHS]) assert.ok(Object.isFrozen(t));
  for (const p of AP.APPROVAL_PAGE_PATHS) assert.ok(AP.APPROVAL_PAGES.includes(AP.shellIntentPage(p)), p);
  assert.equal(shellIntents.shellIntentPage, AP.shellIntentPage, 'shellIntents re-exports the owner, it does not define its own');
  const viaExport = await import('@descix/app-sdk/approval-pages');
  assert.equal(viaExport.shellIntentPage, AP.shellIntentPage);
  assert.deepEqual(Object.keys(viaExport).sort(), ['APPROVAL_PAGE', 'APPROVAL_PAGES', 'APPROVAL_PAGE_PATHS', 'shellIntentPage']);
});

test('shellIntents.js holds no approval-page literal of its own', () => {
  const shell = readFileSync(join(SRC, 'util', 'shellIntents.js'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.doesNotMatch(shell, /['"`]\/(device|connect|approve)['"`]/);
});

test('a shell bound to an app captures nothing from a percent-encoded /%64evice?code= and logs the refusal', async () => {
  bind();
  const r = await captureShellIntentFromLocation({ pathname: '/%64evice', search: '?code=TST-001', origin: ORIGIN });
  assert.deepEqual(r, { intent: null, carried: false });
  assert.equal(sent.length, 0);
  assert.equal(PI.peek(), null);
  assert.equal(errors.length, 1);
});
