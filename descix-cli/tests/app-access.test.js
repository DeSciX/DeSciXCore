/**
 * `descix app access grant|revoke|list|me`, `descix app set-invite-only` and `descix app invite`
 * on an invite-only app — the CLI half of app-level access (backend: services/appAccess.js).
 *
 * Drives the REAL binary with the backend mocked (tests/tools/cli-mock-backend.mjs, CLI_MOCK_ANSWERS):
 * each test reads the params the verb sent (`MOCK params <command> <json>`) and what it printed. The
 * fixtures are the shapes the Cloud handlers return
 * (services/appAccess.js grantAppAccess / revokeAppAccess / listAppAccess / appAccess, and
 * commandHandlers/appCommands.js update_app, which returns invite_only at the TOP level).
 *
 * Run: `node --test tests/app-access.test.js` from descix-cli/.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(__dirname, '..', 'bin', 'descix.js');
const MOCK = path.resolve(__dirname, 'tools', 'cli-mock-backend.mjs');

function cli(t, args, answers = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'app-access-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, HOME: dir, CLI_MOCK_ANSWERS: JSON.stringify(answers) };
  delete env.DESCIX_API_URL;
  const r = spawnSync(process.execPath, ['--import', MOCK, CLI, '--env=dev', ...args], { cwd: dir, env, encoding: 'utf8', timeout: 60000 });
  return { code: r.status, stdout: r.stdout || '', stderr: r.stderr || '', out: `${r.stdout || ''}${r.stderr || ''}` };
}
const sent = (out, command) => {
  const m = out.match(new RegExp(`^MOCK params ${command} (.*)$`, 'm'));
  return m ? JSON.parse(m[1]) : null;
};
const refusal = (code, status, message) => ({ error: { code, status, message } });

const GRANT = { email: 'ann@example.com', status: 'pending', granted_at: '2026-11-18T10:00:00.000Z', resolved_at: null, revoked_at: null };
// The message text grantAppAccess builds for each email outcome (appAccess.js, PR 158 head).
const GRANT_MESSAGE = {
  sent: "Access granted to ann@example.com on 'egpt-frqtl'; one invite email was sent.",
  notSent: (e) => `Access granted to ann@example.com on 'egpt-frqtl', but the invite email was NOT sent (${e.code}: ${e.error}). The grant stands. Share the app's page link yourself, or retry later with resend: true.`,
  notInviteOnly: "Access granted to ann@example.com on 'egpt-frqtl'. No email is sent for an app that is not invite-only.",
};
const grantReply = (email, message) => ({ message: {
  app_id: 'egpt-frqtl', grant: GRANT, changed: true, email,
  message: message ?? (email.status === 'sent' ? GRANT_MESSAGE.sent : GRANT_MESSAGE.notSent(email)),
} });
const GRANT_ARGS = ['app', 'access', 'grant', '-a', 'egpt-frqtl', '--email', 'ann@example.com'];

// --- grant ---

test('grant: sends {app_id, email}, prints the message, the grant status and the email status', (t) => {
  const r = cli(t, GRANT_ARGS, { grant_app_access: grantReply({ status: 'sent', to: 'ann@example.com' }) });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(sent(r.out, 'grant_app_access'), { app_id: 'egpt-frqtl', email: 'ann@example.com' });
  assert.match(r.stdout, /one invite email was sent/);
  assert.match(r.stdout, /grant: pending/);
  assert.match(r.stdout, /email: sent \(ann@example\.com\)/);
  assert.doesNotMatch(r.stderr, /was not sent/, 'a sent email prints no failure line (negative control for the next test)');
});

test('grant: a failed invite email exits 0 (the grant stands) with the reason on stderr', (t) => {
  const r = cli(t, GRANT_ARGS, { grant_app_access: grantReply({ status: 'failed', to: 'ann@example.com', code: 'EMAIL_SEND_FAILED', error: 'smtp down' }) });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /email: failed/);
  assert.match(r.stderr, /The invite email to ann@example\.com was failed \(EMAIL_SEND_FAILED: smtp down\)\. The grant stands; run again with --resend/);
  assert.doesNotMatch(r.stdout, /\(EMAIL_SEND_FAILED: smtp down\)\. The grant stands; run/, 'the failure line is on stderr, not stdout');
});

test('grant: a rate-limited invite email (refused) exits 0 with the reason on stderr, like failed', (t) => {
  const email = { status: 'refused', to: 'ann@example.com', code: 'INVITE_EMAIL_RATE_LIMITED', error: 'the per-caller budget (20 per 86400s) is spent' };
  const r = cli(t, GRANT_ARGS, { grant_app_access: grantReply(email) });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /email: refused/);
  assert.match(r.stderr, /was refused \(INVITE_EMAIL_RATE_LIMITED: the per-caller budget/);
});

test('grant on an app that is not invite-only: skipped APP_NOT_INVITE_ONLY, no stderr line, exit 0', (t) => {
  const r = cli(t, GRANT_ARGS, { grant_app_access: grantReply({ status: 'skipped', to: 'ann@example.com', reason: 'APP_NOT_INVITE_ONLY' }, GRANT_MESSAGE.notInviteOnly) });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /No email is sent for an app that is not invite-only/);
  assert.match(r.stdout, /email: skipped \(ann@example\.com\) APP_NOT_INVITE_ONLY/);
  assert.doesNotMatch(r.stderr, /The invite email|does not know/);
});

test('grant: an email outcome this CLI does not know is printed on stderr, but a recorded grant exits 0', (t) => {
  const r = cli(t, GRANT_ARGS, { grant_app_access: grantReply({ status: 'queued', to: 'ann@example.com' }, 'Access granted.') });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /grant: pending/);
  assert.match(r.stderr, /The grant is recorded, but the server reported an invite email outcome this CLI does not know: \{"status":"queued"/);
  assert.match(r.stderr, /descix app access list -a egpt-frqtl/);
});

test('grant on an older backend (no email, no message in the reply): the grant is reported, exit 0', (t) => {
  const r = cli(t, GRANT_ARGS, { grant_app_access: { message: { app_id: 'egpt-frqtl', grant: GRANT, changed: true } } });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /Access granted to ann@example\.com on 'egpt-frqtl'\./);
  assert.match(r.stderr, /outcome this CLI does not know: null/);
});

test('grant --resend sends resend: true (a JSON boolean); without it no resend param is sent', (t) => {
  const r = cli(t, [...GRANT_ARGS, '--resend'], { grant_app_access: grantReply({ status: 'sent', to: 'ann@example.com' }) });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(sent(r.out, 'grant_app_access'), { app_id: 'egpt-frqtl', email: 'ann@example.com', resend: true });
});

test('grant: the change line states what the reply says — changed, unchanged, or not stated', (t) => {
  const changed = cli(t, GRANT_ARGS, { grant_app_access: grantReply({ status: 'sent', to: 'ann@example.com' }) });
  assert.match(changed.stdout, /grant: pending \(changed by this call\)/);
  const same = cli(t, GRANT_ARGS, { grant_app_access: { message: { ...grantReply({ status: 'skipped', to: 'ann@example.com', reason: 'GRANT_ALREADY_PENDING' }).message, changed: false } } });
  assert.match(same.stdout, /grant: pending \(unchanged: it already stood\)/);
  const { changed: _omit, ...noChanged } = grantReply({ status: 'sent', to: 'ann@example.com' }).message;
  const unstated = cli(t, GRANT_ARGS, { grant_app_access: { message: noChanged } });
  assert.equal(unstated.code, 0, unstated.out);
  assert.match(unstated.stdout, /grant: pending \(the reply does not say whether this call changed it\)/);
  assert.doesNotMatch(unstated.stdout, /changed by this call/, 'a missing changed never prints as changed');
});

test('grant (negative control): a reply without a grant exits 1 and says the grant may already be recorded', (t) => {
  const r = cli(t, GRANT_ARGS, { grant_app_access: { message: { app_id: 'egpt-frqtl' } } });
  assert.equal(r.code, 1, r.out);
  assert.match(r.stderr, /grant_app_access answered without a grant: .*The change may already be recorded; check with `descix app access list -a egpt-frqtl`/);
});

test('grant: a server refusal exits 1 with its code, once', (t) => {
  const r = cli(t, GRANT_ARGS, { grant_app_access: refusal('PERMISSION_DENIED', 403, 'grant_app_access requires an app admin.') });
  assert.equal(r.code, 1, r.out);
  assert.match(r.stderr, /PERMISSION_DENIED: grant_app_access requires an app admin\./);
  assert.doesNotMatch(r.stderr, /PERMISSION_DENIED: PERMISSION_DENIED/);
});

test('grant: --app and --email are required', (t) => {
  const r = cli(t, ['app', 'access', 'grant', '-a', 'egpt-frqtl']);
  assert.notEqual(r.code, 0, r.out);
  assert.match(r.out, /required option '--email <addr>' not specified/);
});

// --- revoke ---

test('revoke: sends {app_id, email} and reports a change', (t) => {
  const r = cli(t, ['app', 'access', 'revoke', '-a', 'egpt-frqtl', '--email', 'ann@example.com'],
    { revoke_app_access: { message: { app_id: 'egpt-frqtl', changed: true, grant: { ...GRANT, status: 'revoked', revoked_at: '2026-11-18T11:00:00.000Z' } } } });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(sent(r.out, 'revoke_app_access'), { app_id: 'egpt-frqtl', email: 'ann@example.com' });
  assert.match(r.stdout, /Revoked access for ann@example\.com/);
  assert.match(r.stdout, /grant: revoked \(revoked 2026-11-18T11:00:00\.000Z\)/);
});

test('revoke: an already-revoked grant says nothing changed (negative control for "Revoked")', (t) => {
  const r = cli(t, ['app', 'access', 'revoke', '-a', 'egpt-frqtl', '--email', 'ann@example.com'],
    { revoke_app_access: { message: { app_id: 'egpt-frqtl', changed: false, grant: { ...GRANT, status: 'revoked' } } } });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /already revoked .* nothing changed/);
  assert.doesNotMatch(r.stdout, /Revoked access/);
});

test('revoke (negative control): a reply without a changed verdict exits 1 naming the read-back verb', (t) => {
  const r = cli(t, ['app', 'access', 'revoke', '-a', 'egpt-frqtl', '--email', 'ann@example.com'],
    { revoke_app_access: { message: { app_id: 'egpt-frqtl', grant: { ...GRANT, status: 'revoked' } } } });
  assert.equal(r.code, 1, r.out);
  assert.match(r.stderr, /The change may already be recorded; check with `descix app access list -a egpt-frqtl`/);
});

test('revoke: 404 OWNER_GRANT_NOT_FOUND exits 1 with its code', (t) => {
  const r = cli(t, ['app', 'access', 'revoke', '-a', 'egpt-frqtl', '--email', 'bob@example.com'],
    { revoke_app_access: refusal('OWNER_GRANT_NOT_FOUND', 404, "no grant to 'bob@example.com' on app 'egpt-frqtl'.") });
  assert.equal(r.code, 1, r.out);
  assert.match(r.stderr, /OWNER_GRANT_NOT_FOUND: no grant to 'bob@example\.com'/);
});

test('revoke --grant-id: sends {app_id, grant_id} (no email); a link grant is named by its grant_id, also when already revoked', (t) => {
  const r = cli(t, ['app', 'access', 'revoke', '-a', 'egpt-frqtl', '--grant-id', LINK_ID],
    { revoke_app_access: { message: { app_id: 'egpt-frqtl', changed: true, grant: { ...V_LINK, status: 'revoked', revoked_at: '2026-11-20T10:00:00.000Z' } } } });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(sent(r.out, 'revoke_app_access'), { app_id: 'egpt-frqtl', grant_id: LINK_ID });
  assert.match(r.stdout, new RegExp(`Revoked access for ${LINK_ID} on 'egpt-frqtl'`));
  assert.doesNotMatch(r.stdout, /null|undefined/);
  const again = cli(t, ['app', 'access', 'revoke', '-a', 'egpt-frqtl', '--grant-id', LINK_ID_2],
    { revoke_app_access: { message: { app_id: 'egpt-frqtl', changed: false, grant: { ...V_LINK_NO_EMAIL, status: 'revoked' } } } });
  assert.equal(again.code, 0, again.out);
  assert.match(again.stdout, new RegExp(`${LINK_ID_2} was already revoked on 'egpt-frqtl'; nothing changed`));
  assert.doesNotMatch(again.stdout, /null|undefined/);
});

test('revoke with both --email and --grant-id is refused before anything is sent', (t) => {
  const r = cli(t, ['app', 'access', 'revoke', '-a', 'egpt-frqtl', '--email', 'ann@example.com', '--grant-id', LINK_ID],
    { revoke_app_access: { message: { app_id: 'egpt-frqtl', changed: true, grant: V_EMAIL } } });
  assert.equal(r.code, 1, r.out);
  assert.match(r.stderr, /takes exactly one of --email <addr> or --grant-id <id> \(both were given\)/);
  assert.equal(sent(r.out, 'revoke_app_access'), null);
});

test('revoke with neither --email nor --grant-id is refused before anything is sent, naming the list verb', (t) => {
  const r = cli(t, ['app', 'access', 'revoke', '-a', 'egpt-frqtl'],
    { revoke_app_access: { message: { app_id: 'egpt-frqtl', changed: true, grant: V_EMAIL } } });
  assert.equal(r.code, 1, r.out);
  assert.match(r.stderr, /takes exactly one of --email <addr> or --grant-id <id> \(neither was given\)\. The grant ids are in `descix app access list -a egpt-frqtl`/);
  assert.equal(sent(r.out, 'revoke_app_access'), null);
});

test('revoke --help offers --email and --grant-id', (t) => {
  const r = cli(t, ['app', 'access', 'revoke', '--help']);
  assert.equal(r.code, 0, r.out);
  const help = r.stdout.replace(/\s+/g, ' '); // commander wraps at the terminal width
  assert.match(help, /--email <addr> The email address whose grant to revoke \(not with --grant-id\)/);
  assert.match(help, /--grant-id <id> The grant_id to revoke, from `descix app access list` \(not with --email\)/);
});

// --- list ---

const LIST = { message: { app_id: 'egpt-frqtl', grants: [
  GRANT,
  { email: 'carl@example.com', status: 'active', granted_at: '2026-11-17T09:00:00.000Z', resolved_at: '2026-11-17T12:00:00.000Z', revoked_at: null },
] } };

test('list on a backend without invite links: the older view lists only the columns it carries', (t) => {
  const r = cli(t, ['app', 'access', 'list', '-a', 'egpt-frqtl'], { list_app_access: LIST });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(sent(r.out, 'list_app_access'), { app_id: 'egpt-frqtl' });
  const lines = r.stdout.trim().split('\n');
  assert.match(lines[0], /^email\s+status\s+granted\s+resolved\s+revoked$/);
  assert.match(lines[1], /^ann@example\.com\s+pending\s+2026-11-18T10:00:00\.000Z\s+-\s+-$/);
  assert.match(lines[2], /^carl@example\.com\s+active\s+2026-11-17T09:00:00\.000Z\s+2026-11-17T12:00:00\.000Z\s+-$/);
});

// The grant view with member invite links (Cloud services/appAccess.js OWNER_GRANT_HOLDER_FIELDS, in this order: a link grant has email null, no grant has invited_by).
const LINK_ID = `invite:${'ab'.repeat(32)}`;
const LINK_ID_2 = `invite:${'cd'.repeat(32)}`;
const V_EMAIL = { grant_id: 'ann@example.com', via: 'email', email: 'ann@example.com', status: 'pending', granted_at: '2026-11-18T10:00:00.000Z', resolved_at: null, revoked_at: null };
const V_LINK = { grant_id: LINK_ID, via: 'invite_link', email: null, status: 'active', granted_at: '2026-11-19T08:00:00.000Z', resolved_at: '2026-11-19T08:00:00.000Z', revoked_at: null };
const V_LINK_NO_EMAIL = { grant_id: LINK_ID_2, via: 'invite_link', email: null, status: 'active', granted_at: '2026-11-19T09:00:00.000Z', resolved_at: '2026-11-19T09:00:00.000Z', revoked_at: null };
const LIST_V2 = { message: { app_id: 'egpt-frqtl', grants: [V_EMAIL, V_LINK, V_LINK_NO_EMAIL] } };

test('list: link grants list with grant_id and via, and email dash; no invited_by column', (t) => {
  const r = cli(t, ['app', 'access', 'list', '-a', 'egpt-frqtl'], { list_app_access: LIST_V2 });
  assert.equal(r.code, 0, r.out);
  const lines = r.stdout.trim().split('\n');
  assert.equal(lines.length, 4, r.stdout);
  assert.match(lines[0], /^grant_id\s+via\s+email\s+status\s+granted\s+resolved\s+revoked$/);
  assert.doesNotMatch(r.stdout, /invited_by/);
  assert.match(lines[1], /^ann@example\.com\s+email\s+ann@example\.com\s+pending\s+2026-11-18T10:00:00\.000Z\s+-\s+-$/);
  assert.match(lines[2], new RegExp(`^${LINK_ID}\\s+invite_link\\s+-\\s+active\\s`));
  assert.match(lines[3], new RegExp(`^${LINK_ID_2}\\s+invite_link\\s+-\\s+active\\s`));
});

test('list --json: link grants pass through unchanged', (t) => {
  const r = cli(t, ['app', 'access', 'list', '-a', 'egpt-frqtl', '--json'], { list_app_access: LIST_V2 });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(JSON.parse(r.stdout), LIST_V2.message);
});

for (const [label, bad] of [
  ['names nothing (email null, no grant_id)', { ...V_LINK_NO_EMAIL, grant_id: undefined }],
  ['a non-string grant_id', { ...V_LINK, grant_id: 7 }],
  ['a non-string via', { ...V_LINK, via: { id: 'u1' } }],
]) {
  test(`list (negative control): a grant that ${label} exits 1 naming the contract`, (t) => {
    const grant = JSON.parse(JSON.stringify(bad));
    const r = cli(t, ['app', 'access', 'list', '-a', 'egpt-frqtl'], { list_app_access: { message: { app_id: 'egpt-frqtl', grants: [V_EMAIL, grant] } } });
    assert.equal(r.code, 1, r.out);
    assert.match(r.stderr, /list_app_access returned a grant that is not the contract's shape/);
  });
}

test('list --json: stdout is the server object unchanged and nothing else', (t) => {
  const r = cli(t, ['app', 'access', 'list', '-a', 'egpt-frqtl', '--json'], { list_app_access: LIST });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(JSON.parse(r.stdout), LIST.message);
});

test('list: no grants says so', (t) => {
  const r = cli(t, ['app', 'access', 'list', '-a', 'egpt-frqtl'], { list_app_access: { message: { app_id: 'egpt-frqtl', grants: [] } } });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /No access grants on 'egpt-frqtl'\./);
});

test('list (negative control): a reply without a grants array exits 1', (t) => {
  const r = cli(t, ['app', 'access', 'list', '-a', 'egpt-frqtl'], { list_app_access: { message: { app_id: 'egpt-frqtl' } } });
  assert.equal(r.code, 1, r.out);
  assert.match(r.stderr, /list_app_access returned no grants array/);
});

// --- me ---

const ME = { message: { app_id: 'egpt-frqtl', invite_only: true, may_enter: false, admin: false, owner_granted: false, owner_granted_at: null, entitled: true } };

test('me: prints every field the server returns', (t) => {
  const r = cli(t, ['app', 'access', 'me', '-a', 'egpt-frqtl'], { get_my_app_access: ME });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(sent(r.out, 'get_my_app_access'), { app_id: 'egpt-frqtl' });
  for (const line of ['invite_only: true', 'may_enter: false', 'admin: false', 'owner_granted: false', 'owner_granted_at: -', 'entitled: true']) {
    assert.ok(r.stdout.includes(line), `missing "${line}" in:\n${r.stdout}`);
  }
});

test('me: first_purchase_offer (an object) prints as JSON, never as [object Object]', (t) => {
  const offer = { state: 'offered', expires_at: '2026-12-16T10:00:00.000Z', multiplier: 2 };
  const r = cli(t, ['app', 'access', 'me', '-a', 'egpt-frqtl'], { get_my_app_access: { message: { ...ME.message, first_purchase_offer: offer } } });
  assert.equal(r.code, 0, r.out);
  assert.ok(r.stdout.includes(`first_purchase_offer: ${JSON.stringify(offer)}`), r.stdout);
  assert.ok(!r.stdout.includes('[object Object]'), r.stdout);
});

test('me --json: the server object unchanged', (t) => {
  const r = cli(t, ['app', 'access', 'me', '-a', 'egpt-frqtl', '--json'], { get_my_app_access: ME });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(JSON.parse(r.stdout), ME.message);
});

test('me: 503 ADMIN_ROLE_UNDETERMINED and 404 APP_NOT_FOUND pass through, exit 1', (t) => {
  const r1 = cli(t, ['app', 'access', 'me', '-a', 'egpt-frqtl'], { get_my_app_access: refusal('ADMIN_ROLE_UNDETERMINED', 503, 'could not determine whether you are an admin of egpt-frqtl; try again.') });
  assert.equal(r1.code, 1, r1.out);
  assert.match(r1.stderr, /ADMIN_ROLE_UNDETERMINED: could not determine/);
  const r2 = cli(t, ['app', 'access', 'me', '-a', 'nope'], { get_my_app_access: refusal('APP_NOT_FOUND', 404, "app 'nope' is not registered.") });
  assert.equal(r2.code, 1, r2.out);
  assert.match(r2.stderr, /APP_NOT_FOUND: app 'nope' is not registered\./);
});

test('me: 503 APP_ACCESS_READ_FAILED passes through with its code, exit 1', (t) => {
  const r = cli(t, ['app', 'access', 'me', '-a', 'egpt-frqtl'], { get_my_app_access: refusal('APP_ACCESS_READ_FAILED', 503, "the invite-only switch of app 'egpt-frqtl' could not be read.") });
  assert.equal(r.code, 1, r.out);
  assert.match(r.stderr, /APP_ACCESS_READ_FAILED: the invite-only switch/);
});

test('me: admin null (the Directory could not answer) is printed, not hidden', (t) => {
  const r = cli(t, ['app', 'access', 'me', '-a', 'egpt-frqtl'], { get_my_app_access: { message: { ...ME.message, may_enter: true, owner_granted: true, admin: null } } });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /admin: -/);
});

test('me (negative control): a reply without may_enter exits 1', (t) => {
  const r = cli(t, ['app', 'access', 'me', '-a', 'egpt-frqtl'], { get_my_app_access: { message: { app_id: 'egpt-frqtl', invite_only: true } } });
  assert.equal(r.code, 1, r.out);
  assert.match(r.stderr, /get_my_app_access returned no may_enter verdict/);
});

// --- app set-invite-only ---

// update_app at PR 158 head: { app: app.to_dict(), invite_only, message } — invite_only is the switch owned by
// appAccess.js, not an App-doc field, so it is at the TOP level and absent from `app`.
const APP_DICT = { app_id: 'egpt-frqtl', community_id: 'egpt', app_name: 'FRQTL', listed: true };
const updated = (inviteOnly) => ({ message: { app: APP_DICT, ...(inviteOnly === undefined ? {} : { invite_only: inviteOnly }), message: 'App egpt-frqtl updated successfully' } });

test('set-invite-only true sends invite_only as a JSON boolean and reports the stored value', (t) => {
  const r = cli(t, ['app', 'set-invite-only', 'true', '-a', 'egpt-frqtl'], { update_app: updated(true) });
  assert.equal(r.code, 0, r.out);
  const params = sent(r.out, 'update_app');
  assert.deepEqual(params, { app_id: 'egpt-frqtl', invite_only: true });
  assert.equal(typeof params.invite_only, 'boolean');
  assert.match(r.stdout, /is invite-only/);
});

test('set-invite-only false sends false', (t) => {
  const r = cli(t, ['app', 'set-invite-only', 'false', '-a', 'egpt-frqtl'], { update_app: updated(false) });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(sent(r.out, 'update_app'), { app_id: 'egpt-frqtl', invite_only: false });
  assert.match(r.stdout, /is not invite-only/);
});

for (const bad of ['yes', 'TRUE', '1', '']) {
  test(`set-invite-only ${JSON.stringify(bad)} is refused before sign-in, nothing sent`, (t) => {
    const r = cli(t, ['app', 'set-invite-only', bad, '-a', 'egpt-frqtl'], { update_app: updated(true) });
    assert.equal(r.code, 1, r.out);
    assert.match(r.stderr, new RegExp(`set-invite-only takes true or false, not ${JSON.stringify(JSON.stringify(bad)).slice(1, -1)}`));
    assert.doesNotMatch(r.out, /MOCK requireAuth/);
    assert.equal(sent(r.out, 'update_app'), null);
  });
}

test('set-invite-only with no state is refused by the parser, nothing sent', (t) => {
  const r = cli(t, ['app', 'set-invite-only', '-a', 'egpt-frqtl'], { update_app: updated(true) });
  assert.notEqual(r.code, 0, r.out);
  assert.match(r.out, /missing required argument 'state'/);
  assert.equal(sent(r.out, 'update_app'), null);
});

test('there is no generic `app update` verb', (t) => {
  const r = cli(t, ['app', 'update', '-a', 'egpt-frqtl', '--invite-only', 'true'], { update_app: updated(true) });
  assert.notEqual(r.code, 0, r.out);
  assert.equal(sent(r.out, 'update_app'), null);
});

test('set-invite-only (negative control): a reply without the top-level invite_only exits 1 naming the read-back verb', (t) => {
  const r = cli(t, ['app', 'set-invite-only', 'true', '-a', 'egpt-frqtl'], { update_app: updated(undefined) });
  assert.equal(r.code, 1, r.out);
  assert.match(r.stderr, /update_app answered without invite_only=true \(it answered invite_only=undefined\).*The change may already be recorded; check with `descix app access me -a egpt-frqtl`/);
});

test('set-invite-only (negative control): invite_only only inside `app` (not where update_app puts it) is not a receipt', (t) => {
  const r = cli(t, ['app', 'set-invite-only', 'true', '-a', 'egpt-frqtl'], { update_app: { message: { app: { ...APP_DICT, invite_only: true }, message: 'App egpt-frqtl updated successfully' } } });
  assert.equal(r.code, 1, r.out);
  assert.match(r.stderr, /The change may already be recorded/);
});

// --- app invite on an invite-only app ---

const INVITE_ONLY_MESSAGE = "APP_INVITE_ONLY: app 'egpt-frqtl' is invite-only, so it admits by email, not by a link. Use grant_app_access {app_id, email} to invite someone.";

test('invite on an invite-only app: the server\'s 409 message is printed unchanged, exit 1', (t) => {
  const r = cli(t, ['app', 'invite', '-a', 'egpt-frqtl'], { create_app_invite: refusal('APP_INVITE_ONLY', 409, INVITE_ONLY_MESSAGE) });
  assert.equal(r.code, 1, r.out);
  assert.ok(r.stderr.includes(INVITE_ONLY_MESSAGE), r.stderr);
  assert.doesNotMatch(r.stderr, /APP_INVITE_ONLY: APP_INVITE_ONLY/);
});

test('invite: a refusal whose message carries no code prints the code once (codedErrorMessage)', (t) => {
  const r = cli(t, ['app', 'invite', '-a', 'egpt-frqtl'], { create_app_invite: refusal('PERMISSION_DENIED', 403, 'create_app_invite requires the app owner.') });
  assert.equal(r.code, 1, r.out);
  assert.match(r.stderr, /PERMISSION_DENIED: create_app_invite requires the app owner\./);
});

test('invite: the links come from the reply\'s message, never "undefined"', (t) => {
  const r = cli(t, ['app', 'invite', '-a', 'egpt-frqtl'], { create_app_invite: { message: {
    token: 'tok', try_url: 'https://descix.net/app/egpt-frqtl?invite=tok&type=try', install_url: 'https://descix.net/app/egpt-frqtl?invite=tok&type=install', expires_at: 'never',
  } } });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /Try \(browser\): +https:\/\/descix\.net\/app\/egpt-frqtl\?invite=tok&type=try/);
  assert.doesNotMatch(r.stdout, /undefined/);
});

test('invite (negative control): a reply without links exits 1, prints no link', (t) => {
  const r = cli(t, ['app', 'invite', '-a', 'egpt-frqtl'], { create_app_invite: { message: { token: 'tok' } } });
  assert.equal(r.code, 1, r.out);
  assert.match(r.stderr, /create_app_invite returned no invite links/);
  assert.doesNotMatch(r.stdout, /Try \(browser\)/);
});

test('list: the columns are the reply\'s own keys, so a field the backend adds is shown with no CLI change', (t) => {
  const grants = [{ ...V_EMAIL, note_field: 'x' }];
  const r = cli(t, ['app', 'access', 'list', '-a', 'egpt-frqtl'], { list_app_access: { message: { app_id: 'egpt-frqtl', grants } } });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout.trim().split('\n')[0], /^grant_id\s+via\s+email\s+status\s+granted\s+resolved\s+revoked\s+note_field$/);
});

// --- listColumns / cell rendering ---

test('listColumns: an empty list has no columns', async () => {
  const { listColumns } = await import('../lib/commands/app-access.js');
  assert.deepEqual(listColumns([]), []);
});

test('listColumns: the union of keys in first-seen order, `_at` dropped from the label', async () => {
  const { listColumns } = await import('../lib/commands/app-access.js');
  assert.deepEqual(
    listColumns([{ status: 'a', email: 'x', granted_at: 't' }, { via: 'v', email: 'y', status: 'b' }]),
    [['status', 'status'], ['email', 'email'], ['granted', 'granted_at'], ['via', 'via']]);
});

test('list: an object-valued field prints as JSON, never [object Object]', (t) => {
  const grants = [{ ...V_EMAIL, extra: { a: 1 } }];
  const r = cli(t, ['app', 'access', 'list', '-a', 'egpt-frqtl'], { list_app_access: { message: { app_id: 'egpt-frqtl', grants } } });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /\{"a":1\}/);
  assert.doesNotMatch(r.stdout, /\[object Object\]/);
});
