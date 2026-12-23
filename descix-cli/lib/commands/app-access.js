/**
 * `descix app access grant|revoke|list|me` and `descix app set-invite-only` — app-level access
 * by email or by a member invite link, over `apiClient.invoke` → POST /apifront.
 *
 * Backend contract (owned by the platform backend, services/appAccess.js; the CLI ferries and
 * renders it, and decides nothing):
 *   grant_app_access  {app_id, email, resend?} → {app_id, grant, changed, email:{status, to, reason?, code?, error?}, message}
 *       email.status: sent | skipped (reason GRANT_ALREADY_PENDING|GRANT_ALREADY_ACTIVE|APP_NOT_INVITE_ONLY)
 *                     | refused (code INVITE_EMAIL_RATE_LIMITED) | failed; the grant stands in every case
 *   revoke_app_access {app_id, email | grant_id} → {app_id, grant, changed}   (exactly one of email, grant_id)
 *   list_app_access   {app_id}                 → {app_id, grants:[grant]}
 *   get_my_app_access {app_id}                 → {app_id, invite_only, may_enter, admin (true|false|null), owner_granted, owner_granted_at, entitled,
 *       first_purchase_offer: {state: offered|expired|none, expires_at, multiplier} | {state: 'unavailable', code}}
 *       (the invite bonus on your first paid purchase of the app; 'unavailable' when the server could not read it: may_enter still stands)
 *   update_app        {app_id, invite_only}    → {app, invite_only, message} (invite_only at the TOP level)
 * where grant is the backend's grant view; the backend owns its field list (OWNER_GRANT_HOLDER_FIELDS in
 * services/appAccess.js) and this CLI keeps no copy. The CLI reads only: status (pending|active|revoked),
 * email, grant_id, via, revoked_at.
 *   via 'email':       grant_id is the email key, email that address;
 *   via 'invite_link': grant_id is 'invite:' + 64 hex, email null (a link grant shows no email).
 * A backend without member invite links returns a grant with no grant_id or via; the CLI reads that view
 * too. `list` prints the keys the reply carries. A grant is named by its email, else its grant_id.
 * Refusals pass through with their code: 403 APP_NOT_INVITED / PERMISSION_DENIED, 404 APP_NOT_FOUND /
 * OWNER_GRANT_NOT_FOUND, 409 APP_INVITE_ONLY, 503 ADMIN_ROLE_UNDETERMINED / APP_ACCESS_READ_FAILED.
 *
 * Each verb's params are built in ONE place below (a param rename is one line), and each invoke
 * names its command as a literal so the verb→command graph (scripts/lib/verb-invoke-graph.mjs)
 * attributes it. A read verb refuses a reply that is not the contract's shape. A MUTATING verb whose
 * reply is not the contract's shape says the change may already be recorded and names the verb that
 * reads it back (unconfirmedWrite); a grant that came back recorded is never reported as a failure.
 */

import chalk from 'chalk';

/** The invite email outcomes that mean "not sent" (the grant stands either way). */
export const INVITE_EMAIL_NOT_SENT = Object.freeze(['refused', 'failed']);

function unwrap(response, command) {
  const result = response?.message;
  if (!result || typeof result !== 'object') {
    throw new Error(`${command} returned no result object: ${JSON.stringify(response)}`);
  }
  return result;
}

const isStringOrNull = (v) => v === null || typeof v === 'string';

/**
 * A grant in the contract's shape: a string status; email, grant_id and via each a string or
 * null where present; and something that names it (a string email or grant_id).
 */
function isGrant(grant) {
  if (!grant || typeof grant !== 'object' || typeof grant.status !== 'string') return false;
  for (const key of ['email', 'grant_id', 'via']) {
    if (key in grant && !isStringOrNull(grant[key])) return false;
  }
  return typeof grant.email === 'string' || typeof grant.grant_id === 'string';
}

/** The name a grant is reported by: its email, else its grant_id (a link grant always has email null). */
const grantName = (grant) => (typeof grant.email === 'string' ? grant.email : grant.grant_id);

/**
 * The error for a mutating call whose reply is not the contract's shape: the server may have recorded
 * the change, so the error says so and names the read verb that shows the current state.
 */
function unconfirmedWrite(command, what, reply, checkWith) {
  return new Error(
    `${command} answered without ${what}: ${JSON.stringify(reply)}. The change may already be recorded; ` +
    `check with \`${checkWith}\` before running this again.`);
}

/** The read verb that shows an app's grants (named in unconfirmedWrite errors). */
const listInvocation = (app) => `descix app access list -a ${app}`;

/**
 * `descix app access grant -a <id> --email <addr> [--resend]`. A recorded grant always exits 0: an invite
 * email that was refused or failed, or an email outcome this CLI does not know, is printed on stderr.
 * @returns {Promise<{result: Object, emailNotSent: boolean}>}
 */
export async function runAppAccessGrant(apiClient, options) {
  const params = { app_id: options.app, email: options.email };
  if (options.resend) params.resend = true;
  const response = await apiClient.invoke('grant_app_access', params);
  const result = response?.message;
  if (!result || typeof result !== 'object' || !isGrant(result.grant)) {
    throw unconfirmedWrite('grant_app_access', 'a grant', response, listInvocation(options.app));
  }
  const { grant, email } = result;

  const fallback = result.changed === false
    ? `${grantName(grant)} already holds a ${grant.status} grant on '${options.app}'.`
    : `Access granted to ${grantName(grant)} on '${options.app}'.`;
  console.log(chalk.green(`\n${typeof result.message === 'string' ? result.message : fallback}\n`));
  const changeNote = result.changed === true ? ' (changed by this call)'
    : result.changed === false ? ' (unchanged: it already stood)'
      : ' (the reply does not say whether this call changed it)';
  console.log(chalk.gray(`  grant: ${grant.status}${changeNote}`));
  const status = email?.status;
  if (status === 'sent' || status === 'skipped' || INVITE_EMAIL_NOT_SENT.includes(status)) {
    console.log(chalk.gray(`  email: ${status}${email.to ? ` (${email.to})` : ''}${email.reason ? ` ${email.reason}` : ''}\n`));
  }
  let emailNotSent = false;
  if (INVITE_EMAIL_NOT_SENT.includes(status)) {
    emailNotSent = true;
    const why = [email.code, email.error || email.reason].filter(Boolean).join(': ') || 'no reason given';
    console.error(chalk.yellow(`The invite email to ${email.to || grantName(grant)} was ${status} (${why}). The grant stands; run again with --resend to retry the email.`));
  } else if (status !== 'sent' && status !== 'skipped') {
    console.error(chalk.yellow(`The grant is recorded, but the server reported an invite email outcome this CLI does not know: ${JSON.stringify(email ?? null)}. Check the grant with \`${listInvocation(options.app)}\`.`));
  }
  return { result, emailNotSent };
}

/**
 * The revoke_app_access params of `descix app access revoke`, checked before any network call or sign-in:
 * exactly one of --email (an email grant) or --grant-id (any grant, as `list` shows it).
 * @returns {{app_id: string, email: string} | {app_id: string, grant_id: string}}
 */
export function revokeAccessParams(options) {
  const hasEmail = options.email !== undefined;
  const hasGrantId = options.grantId !== undefined;
  if (hasEmail === hasGrantId) {
    throw new Error(`app access revoke takes exactly one of --email <addr> or --grant-id <id> (${hasEmail ? 'both were' : 'neither was'} given). The grant ids are in \`${listInvocation(options.app)}\`.`);
  }
  return hasEmail ? { app_id: options.app, email: options.email } : { app_id: options.app, grant_id: options.grantId };
}

/** `descix app access revoke -a <id> (--email <addr> | --grant-id <id>)`; `params` from revokeAccessParams. */
export async function runAppAccessRevoke(apiClient, params) {
  const options = { app: params.app_id };
  const response = await apiClient.invoke('revoke_app_access', params);
  const result = response?.message;
  if (!result || typeof result !== 'object' || !isGrant(result.grant) || typeof result.changed !== 'boolean') {
    throw unconfirmedWrite('revoke_app_access', "a grant and a 'changed' verdict", response, listInvocation(options.app));
  }
  const { grant } = result;
  console.log(chalk.green(result.changed
    ? `\nRevoked access for ${grantName(grant)} on '${options.app}'.\n`
    : `\n${grantName(grant)} was already revoked on '${options.app}'; nothing changed.\n`));
  console.log(chalk.gray(`  grant: ${grant.status}${grant.revoked_at ? ` (revoked ${grant.revoked_at})` : ''}\n`));
  return result;
}

/** A list cell: '-' for null/undefined, a scalar as text, an object or array as JSON (never '[object Object]'). */
const cellText = (v) => (v === null || v === undefined ? '-' : typeof v === 'object' ? JSON.stringify(v) : String(v));

/**
 * The list columns are the keys the reply's grants carry (first-seen order across the grants), so a field the
 * backend adds or drops is shown or dropped with no CLI change. The header drops a `_at` suffix (granted_at -> granted).
 * @returns {Array<[label: string, key: string]>}
 */
export function listColumns(grants) {
  const keys = [];
  for (const g of grants) for (const k of Object.keys(g)) if (!keys.includes(k)) keys.push(k);
  return keys.map((k) => [k.replace(/_at$/, ''), k]);
}

/** `descix app access list -a <id> [--json]`. */
export async function runAppAccessList(apiClient, options) {
  const params = { app_id: options.app };
  const result = unwrap(await apiClient.invoke('list_app_access', params), 'list_app_access');
  if (!Array.isArray(result.grants)) {
    throw new Error(`list_app_access returned no grants array: ${JSON.stringify(result)}`);
  }
  const bad = result.grants.find((g) => !isGrant(g));
  if (bad) throw new Error(`list_app_access returned a grant that is not the contract's shape (a status, and an email or grant_id to name it): ${JSON.stringify(bad)}`);
  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
    return result;
  }
  if (result.grants.length === 0) {
    console.log(`No access grants on '${options.app}'.`);
    return result;
  }
  const columns = listColumns(result.grants);
  const rows = result.grants.map((g) => columns.map(([, key]) => cellText(g[key])));
  const header = columns.map(([label]) => label);
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (cells) => cells.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd();
  console.log(line(header));
  for (const r of rows) console.log(line(r));
  return result;
}

/** `descix app access me -a <id> [--json]`: the caller's own standing, every field the server returns. */
export async function runAppAccessMe(apiClient, options) {
  const params = { app_id: options.app };
  const result = unwrap(await apiClient.invoke('get_my_app_access', params), 'get_my_app_access');
  if (typeof result.may_enter !== 'boolean') {
    throw new Error(`get_my_app_access returned no may_enter verdict: ${JSON.stringify(result)}`);
  }
  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
    return result;
  }
  console.log(chalk.cyan(`\nYour access to '${options.app}':\n`));
  for (const [key, value] of Object.entries(result)) {
    if (key === 'app_id') continue;
    console.log(`  ${key}: ${cellText(value)}`);
  }
  console.log('');
  return result;
}

/**
 * The state of `app set-invite-only`: exactly `true` or `false`; anything else is refused (update_app
 * takes a JSON boolean and refuses a string).
 */
export function parseInviteOnly(raw) {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw new Error(`set-invite-only takes true or false, not ${JSON.stringify(raw)}.`);
}

/**
 * The update_app params of `descix app set-invite-only`, checked before any network call or sign-in.
 * @returns {{app_id: string, invite_only: boolean}}
 */
export function setInviteOnlyParams(state, options) {
  return { app_id: options.app, invite_only: parseInviteOnly(state) };
}

/** `descix app set-invite-only <true|false> -a <id>`. The receipt is the value the server holds. */
export async function runSetInviteOnly(apiClient, params) {
  const response = await apiClient.invoke('update_app', params);
  const stored = response?.message?.invite_only;
  if (stored !== params.invite_only) {
    throw unconfirmedWrite('update_app', `invite_only=${params.invite_only} (it answered invite_only=${JSON.stringify(stored)})`,
      response, `descix app access me -a ${params.app_id}`);
  }
  console.log(chalk.green(`\nApp '${params.app_id}' is ${stored ? 'invite-only' : 'not invite-only'}.\n`));
  console.log(chalk.gray(`  invite_only: ${stored}`));
  console.log(chalk.gray(stored
    ? '  Only app admins and addresses granted with `descix app access grant` may enter; its pages stay public.\n'
    : '  Entry follows the app\'s usual rules again.\n'));
  return response.message;
}
