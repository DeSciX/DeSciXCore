/**
 * The member-invite token (`?app_invite=`) leaves the shell's URL before analytics or any subresource
 * can read it, the app frame still receives it, and `ref` handling is unchanged.
 * Measured leak (PROD 2026-12-08): the token went to Google Analytics (`dl`, 8 beacons per load) and in
 * Referer (5 requests per load) because the shell's own URL carried it.
 * Run: cd descix-app-sdk && node --test tests/app-invite-scrub.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { INVITE_PARAM, INVITE_HOLD_KEY, heldInviteParams, inviteScrubSnippet, redactedForLog } from '../src/util/appInvite.js';
import { inviteScrubPlugin } from '../src/dev/inviteScrubPlugin.js';
import { appFrameUrl } from '../src/util/appBinding.js';
import { capturePendingRef } from '../src/util/shareLink.js';

const TOKEN = 'A'.repeat(43);
const HOST = 'https://egpt-fatswarm.descix.net';

/** A window whose location follows history.replaceState, as a browser's does. */
function fakeWindow(href) {
  const w = { history: { state: null, writes: [] } };
  const set = (h) => {
    const u = new URL(h, w.location?.href ?? HOST);
    w.location = { href: u.href, search: u.search, hash: u.hash, pathname: u.pathname };
  };
  set(href);
  w.history.replaceState = (state, _title, url) => { w.history.writes.push(url); set(url); };
  return w;
}

test('after load the shell URL carries no app_invite; path, other params and fragment are kept', () => {
  const w = fakeWindow(`${HOST}/?app_invite=${TOKEN}&preset=ide#intro`);
  heldInviteParams(w);
  assert.ok(!w.location.href.includes(TOKEN), w.location.href);
  assert.ok(!new URL(w.location.href).searchParams.has(INVITE_PARAM));
  assert.equal(w.location.href, `${HOST}/?preset=ide#intro`);
});

test('the frame still receives the token, from the hold', () => {
  const w = fakeWindow(`${HOST}/?app_invite=${TOKEN}&preset=ide#intro`);
  const held = heldInviteParams(w);
  assert.deepEqual(held, { [INVITE_PARAM]: TOKEN });
  const frame = appFrameUrl('/prod/egpt-fatswarm/site/index.html', w.location, held);
  assert.equal(frame, `/prod/egpt-fatswarm/site/index.html?preset=ide&${INVITE_PARAM}=${TOKEN}#intro`);
  // a second read (a remount) still has it, and writes no second history entry
  assert.deepEqual(heldInviteParams(w), held);
  assert.equal(w.history.writes.length, 1);
});

test('no invite: nothing is written, nothing is held, appFrameUrl is as before', () => {
  const w = fakeWindow(`${HOST}/?preset=ide`);
  assert.deepEqual(heldInviteParams(w), {});
  assert.equal(w.history.writes.length, 0);
  assert.equal(appFrameUrl('/p/x/', w.location), appFrameUrl('/p/x/', w.location, {}));
  assert.equal(appFrameUrl('/p/x/', { search: '', hash: '' }), '/p/x/');
});

test('the plugin puts the scrub FIRST in <head>, and run there it clears the URL before analytics reads it', () => {
  const [tag, ...rest] = inviteScrubPlugin().transformIndexHtml.handler();
  assert.equal(rest.length, 0);
  assert.equal(tag.tag, 'script');
  assert.equal(tag.injectTo, 'head-prepend');
  assert.equal(inviteScrubPlugin().transformIndexHtml.order, 'pre');

  // The page: the injected snippet, then the analytics snippet, which reads the location when it starts.
  const w = fakeWindow(`${HOST}/?app_invite=${TOKEN}`);
  const analyticsSaw = [];
  const sandbox = { window: w, URL, analytics: () => analyticsSaw.push(w.location.href) };
  vm.runInNewContext(`${tag.children}\nanalytics();`, sandbox);
  assert.deepEqual(analyticsSaw, [`${HOST}/`]);
  assert.ok(analyticsSaw.every((loc) => !loc.includes(TOKEN)));
  assert.equal(w[INVITE_HOLD_KEY], TOKEN);
});

test('the inline snippet and the module are one function (no second implementation to drift)', () => {
  const snippet = inviteScrubSnippet();
  const w = fakeWindow(`${HOST}/?app_invite=${TOKEN}`);
  vm.runInNewContext(snippet, { window: w, URL });
  // the module, run after the snippet, finds the hold and no param: a no-op that still reports the token
  assert.deepEqual(heldInviteParams(w), { [INVITE_PARAM]: TOKEN });
  assert.equal(w.history.writes.length, 1);
});

test('ref handling is unchanged: with both on the URL, ref is captured and cleaned, the invite is held', () => {
  const w = fakeWindow(`${HOST}/?ref=ABC123&app_invite=${TOKEN}`);
  const store = new Map();
  const storage = { setItem: (k, v) => store.set(k, v), getItem: (k) => store.get(k) ?? null, removeItem: (k) => store.delete(k) };
  heldInviteParams(w);
  const { ref, cleanUrl } = capturePendingRef(w.location, storage);
  assert.equal(ref, 'ABC123');
  assert.equal(cleanUrl, `${HOST}/`);
  assert.deepEqual(heldInviteParams(w), { [INVITE_PARAM]: TOKEN });
  // ref alone, as before
  const w2 = fakeWindow(`${HOST}/?ref=ZZZ&x=1`);
  assert.deepEqual(heldInviteParams(w2), {});
  assert.equal(capturePendingRef(w2.location, storage).cleanUrl, `${HOST}/?x=1`);
});

test('the shell wires it: AppContext scrubs at mount, SdkInitializer hands the hold to the frame', async () => {
  const { readFileSync } = await import('node:fs');
  const read = (p) => readFileSync(new URL(`../src/${p}`, import.meta.url), 'utf8');
  assert.match(read('AppContext.jsx'), /function captureShareLinkAtMount\(\) \{\n\s+heldInviteParams\(\);/);
  assert.match(read('util/SdkInitializer.jsx'), /appFrameUrl\(servedBinding\.appUrl, window\.location, heldInviteParams\(\)\)/);
  assert.match(read('dev/index.js'), /export \{ inviteScrubPlugin \}/);
});

test('the SDK_READY log never shows the frame url\'s query: redactedForLog, used at the log site', async () => {
  const payload = { mode: 'STANDALONE_APP', appId: 'x', url: `/prod/x/site/index.html?preset=ide&${INVITE_PARAM}=${TOKEN}#intro` };
  const shown = JSON.stringify(redactedForLog(payload));
  assert.ok(!shown.includes(TOKEN), shown);
  assert.equal(redactedForLog(payload).url, '/prod/x/site/index.html?[redacted]');
  assert.equal(payload.url.includes(TOKEN), true, 'the payload itself is not mutated');
  assert.deepEqual(redactedForLog({ deepLink: null }), { deepLink: null });
  assert.equal(redactedForLog(undefined), undefined);
  assert.equal(redactedForLog({ url: '/p/x/' }).url, '/p/x/');
  const { readFileSync } = await import('node:fs');
  const ctx = readFileSync(new URL('../src/AppContext.jsx', import.meta.url), 'utf8');
  assert.match(ctx, /SDK_READY, proceeding to SDK_CHECKED\.", redactedForLog\(payload\)\)/);
  assert.ok(!/SDK_CHECKED\.", payload\)/.test(ctx), 'the raw payload is not logged');
});
