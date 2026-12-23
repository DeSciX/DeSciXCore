/**
 * Each pending-intent kind that has a platform page has its own view in AppContextView, so the platform shell routes
 * it through viewRouter() and never reuses another page's view: /device (device-login), /connect (mcp-connect),
 * /approve (write-window). POWCH_OFFER is a Powch page, not a shell view.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PENDING_INTENT_KINDS } from '../src/util/pendingIntent.js';

// AppData.jsx is not loadable by node (its extension), so its enum is read from the source: `KEY: 'KEY'` lines.
const source = fs.readFileSync(new URL('../src/util/AppData.jsx', import.meta.url), 'utf8');
const body = source.match(/export const AppContextView = \{([\s\S]*?)\n\};?\n/)?.[1];
assert.ok(body, 'AppContextView was not found in AppData.jsx');
const AppContextView = Object.fromEntries([...body.matchAll(/^\s*([A-Z_]+): '([A-Z_]+)'/gm)].map((m) => [m[1], m[2]]));

const SHELL_VIEW_OF_KIND = {
  [PENDING_INTENT_KINDS.DEVICE_LOGIN]: 'DEVICE_LOGIN',
  [PENDING_INTENT_KINDS.MCP_CONNECT]: 'CONNECT_CEREMONY',
  [PENDING_INTENT_KINDS.WRITE_WINDOW]: 'WRITE_WINDOW_APPROVAL',
};

test('every shell pending-intent kind has its own AppContextView, named by its key', () => {
  const views = Object.values(SHELL_VIEW_OF_KIND);
  assert.equal(new Set(views).size, views.length, 'two kinds share a view');
  for (const [kind, view] of Object.entries(SHELL_VIEW_OF_KIND)) {
    assert.equal(AppContextView[view], view, `${kind}: AppContextView.${view} is missing or renamed`);
  }
});

test('every pending-intent kind is either a shell page or Powch\'s own (a new kind must say which)', () => {
  const shellKinds = Object.keys(SHELL_VIEW_OF_KIND);
  const unaccounted = Object.values(PENDING_INTENT_KINDS).filter((k) => !shellKinds.includes(k) && k !== PENDING_INTENT_KINDS.POWCH_OFFER);
  assert.deepEqual(unaccounted, []);
});
