/**
 * The member-invite token on a shell's own URL (`?app_invite=<token>`).
 *
 * The token is a credential until it is redeemed, so the shell takes it off its URL at the earliest point
 * (before analytics reads `document.location`, before the app frame's URL is built), holds it in memory on
 * `window`, and hands it to the app frame only (appFrameUrl's third argument). The app redeems it and clears
 * its own frame URL (the redeem_app_member_invite contract). `ref` is a different path (util/shareLink.js).
 *
 * ONE implementation, two call sites: the shell's index.html runs it as an inline script (inviteScrubSnippet,
 * injected by dev/inviteScrubPlugin.js) ahead of the analytics snippet; AppContext runs the same function at
 * mount, which is a no-op when the snippet already took the token and the scrub for a shell whose index.html
 * lacks the plugin.
 */

/** The query parameter an invite link carries (the Cloud contract's MEMBER_INVITE_URL_PARAM). */
export const INVITE_PARAM = 'app_invite';

/** The window property holding the taken token. */
export const INVITE_HOLD_KEY = '__descixHeldInvite';

/**
 * Take the invite off `w`'s URL (history.replaceState; path, other params and fragment kept) and hold it on
 * `w[holdKey]`. A URL without the parameter changes nothing and leaves an earlier hold in place.
 * SELF-CONTAINED: it is serialised into the inline snippet, so it may reference nothing outside itself.
 */
export function takeInviteFromUrl(w, param, holdKey) {
  var url = new URL(w.location.href);
  if (!url.searchParams.has(param)) return;
  var token = url.searchParams.get(param);
  url.searchParams.delete(param);
  if (token) w[holdKey] = token;
  w.history.replaceState(w.history.state, '', url.pathname + url.search + url.hash);
}

/** Take the invite off the URL now, and return what this page holds: {app_invite: token} or {}. */
export function heldInviteParams(w = window) {
  takeInviteFromUrl(w, INVITE_PARAM, INVITE_HOLD_KEY);
  return w[INVITE_HOLD_KEY] ? { [INVITE_PARAM]: w[INVITE_HOLD_KEY] } : {};
}

/** The inline script text for index.html's head: takeInviteFromUrl, called on `window`. */
export function inviteScrubSnippet() {
  return `(${takeInviteFromUrl.toString()})(window, ${JSON.stringify(INVITE_PARAM)}, ${JSON.stringify(INVITE_HOLD_KEY)});`;
}

/**
 * `value` for a console line: a payload's `url` loses its query and fragment (the app frame's URL carries the
 * member invite), shown as `?[redacted]`. Anything else, and a payload without a url, is returned as it is.
 */
export function redactedForLog(value) {
  if (!value || typeof value.url !== 'string') return value;
  const at = value.url.search(/[?#]/);
  return at === -1 ? value : { ...value, url: `${value.url.slice(0, at)}?[redacted]` };
}
