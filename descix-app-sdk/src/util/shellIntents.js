/**
 * The shell's pending intents: /device?code=<user_code> (CLI device login), /connect?ceremony=<id>
 * (MCP connector sign-in) and /approve?window=<id> (a connector write window). The shell captures them
 * from the URL at boot (AppContext SDK_CHECKED) and resumes them once the user is signed in (AppContext, on loginStatus CONNECTED). The intent itself is
 * held by ./pendingIntent.js; the widgets that show these flows render AppContext's pendingIntentState.
 *
 * Only the store shell (no app binding) captures them: approving a sign-in or a connection is for a session
 * signed in on the platform site itself. A shell bound to one app (AppData.appModeConfig) captures none and
 * says where to go instead (refuseShellIntentInAppMode).
 */
import { PENDING_INTENT_KINDS, capture } from './pendingIntent.js';
import { AppData, ResponseStatus } from './AppData.jsx';
import { APPROVAL_PAGE, shellIntentPage } from './approvalPages.js';
import { Api } from './api/index.js';

export { shellIntentPage };

/**
 * The device request's expiry as epoch ms, from device_validate's expires_at. Accepts the shapes a
 * Firestore Timestamp takes on the wire ({_seconds} or {seconds}), an ISO string, or epoch ms; any
 * other shape is refused by name rather than guessed at.
 */
export function deviceLoginExpiresAt(expiresAt) {
  if (Number.isFinite(expiresAt)) return expiresAt;
  if (typeof expiresAt === 'string') {
    const ms = Date.parse(expiresAt);
    if (Number.isFinite(ms)) return ms;
  }
  const seconds = expiresAt?._seconds ?? expiresAt?.seconds;
  if (Number.isFinite(seconds)) return seconds * 1000;
  throw new Error(`device_validate returned an expires_at this shell cannot read: ${JSON.stringify(expiresAt)}`);
}

const isDevicePath = (path) => shellIntentPage(path) === APPROVAL_PAGE.DEVICE;
const isConnectPath = (path) => shellIntentPage(path) === APPROVAL_PAGE.CONNECT;
const isApprovePath = (path) => shellIntentPage(path) === APPROVAL_PAGE.APPROVE;

/**
 * The refusal of an app-bound shell: when this URL carries a pending-intent link (a /device, /connect or
 * /approve path, or a ?code= parameter), log a console.error naming the platform page that approves it and
 * return true; otherwise return false. Nothing is captured and the URL is left as it is (it belongs to the app).
 * @param {{ pathname: string, search: string, origin?: string }} location
 * @param {string} boundAppId - the app this shell is bound to
 */
export function refuseShellIntentInAppMode({ pathname, search, origin }, boundAppId) {
  if (typeof boundAppId !== 'string' || boundAppId === '') {
    throw new TypeError(`refuseShellIntentInAppMode: boundAppId (the app this shell is bound to) is required; got ${JSON.stringify(boundAppId)}`);
  }
  const hasCode = new URLSearchParams(search).has('code');
  const connect = isConnectPath(pathname);
  const approve = isApprovePath(pathname);
  if (!connect && !approve && !hasCode && !isDevicePath(pathname)) return false;
  const [page, link, param] = connect
    ? [APPROVAL_PAGE.CONNECT, 'connector sign-in', 'ceremony']
    : approve
      ? [APPROVAL_PAGE.APPROVE, 'write-window approval', 'window']
      : [APPROVAL_PAGE.DEVICE, 'device sign-in', 'code'];
  console.error(
    `This shell is bound to the app '${boundAppId}'${origin ? ` at ${origin}` : ''}, so it does not take a ${link} link. ` +
    `Open ${page} on the platform's main site instead, with the same ${param} parameter, ` +
    'sign in there with your passkey, and approve it there.',
  );
  return true;
}

/**
 * Capture the pending intent this URL carries, if any. Returns { intent, carried } where carried says the
 * URL held a pending-intent link (so the caller strips it: the intent, not the URL, is the carrier now).
 * A device code is validated first; an invalid one captures nothing and is reported. A shell bound to an app
 * captures nothing and leaves the URL alone (refuseShellIntentInAppMode).
 * @param {{ pathname: string, search: string, origin?: string }} location
 */
export async function captureShellIntentFromLocation({ pathname, search, origin }) {
  const boundAppId = AppData.appModeConfig?.appId ?? null;
  if (boundAppId) {
    refuseShellIntentInAppMode({ pathname, search, origin }, boundAppId);
    return { intent: null, carried: false };
  }
  const params = new URLSearchParams(search);
  const deviceCode = params.get('code');
  if (deviceCode || isDevicePath(pathname)) {
    const validation = await Api.validateDeviceLoginRequest(deviceCode);
    if (validation.status !== ResponseStatus.OK) {
      console.error('AppContext: device login code not accepted:', validation.message);
      return { intent: null, carried: true };
    }
    // The browser holds the user_code only: the code the CLI polls with is the requester's secret.
    const intent = capture({
      kind: PENDING_INTENT_KINDS.DEVICE_LOGIN,
      payload: { userCode: validation.message.user_code },
      expiresAt: deviceLoginExpiresAt(validation.message.expires_at),
    });
    return { intent, carried: true };
  }
  if (isConnectPath(pathname)) {
    const ceremonyId = params.get('ceremony');
    if (!ceremonyId) return { intent: null, carried: false };
    const intent = capture({ kind: PENDING_INTENT_KINDS.MCP_CONNECT, payload: { ceremonyId } });
    return { intent, carried: true };
  }
  if (isApprovePath(pathname)) {
    const windowId = params.get('window');
    if (!windowId) return { intent: null, carried: false };
    // No shell handler resumes it: the /approve page itself reads the request, asks Powch to sign it and
    // submits it, so the intent waits in place across the sign-in (createIntentResumer leaves a kind it has
    // no handler for) until the page consumes it.
    const intent = capture({ kind: PENDING_INTENT_KINDS.WRITE_WINDOW, payload: { windowId } });
    return { intent, carried: true };
  }
  return { intent: null, carried: false };
}

/**
 * The Error a failed approval call is resumed with: the result's message, and the server's refusal `code`
 * (e.g. PLATFORM_SESSION_REQUIRED) and HTTP `status` when the result carries them, so the widget showing the
 * intent can act on the code (pendingIntentState.error).
 */
function intentCompletionError(result, fallbackMessage) {
  const error = new Error(typeof result?.message === 'string' ? result.message : fallbackMessage);
  if (typeof result?.code === 'string' && result.code) error.code = result.code;
  if (Number.isInteger(result?.httpStatus)) error.status = result.httpStatus;
  return error;
}

async function completeDeviceLoginIntent(intent) {
  const result = await Api.completeDeviceLogin({ user_code: intent.payload.userCode, tos_accepted: true });
  if (result?.status !== ResponseStatus.OK) {
    throw intentCompletionError(result, 'Device login completion failed');
  }
  return result.message;
}

async function completeMcpConnectIntent(intent) {
  const result = await Api.completeConnectCeremony({ ceremony_id: intent.payload.ceremonyId });
  if (result?.status !== ResponseStatus.OK || !result?.redirect_url) {
    throw intentCompletionError(result, 'Ceremony completion returned no redirect');
  }
  // Follow the OAuth redirect back to the client that asked (claude.ai): a full navigation.
  globalThis.location.assign(result.redirect_url);
  return { redirect_url: result.redirect_url };
}

/** The shell's resume handlers, one per kind it captures. */
export const SHELL_INTENT_HANDLERS = Object.freeze({
  [PENDING_INTENT_KINDS.DEVICE_LOGIN]: completeDeviceLoginIntent,
  [PENDING_INTENT_KINDS.MCP_CONNECT]: completeMcpConnectIntent,
});
