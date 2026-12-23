/**
 * inviteScrubPlugin — a shell's Vite build puts the invite scrub (util/appInvite.js) first in <head>,
 * ahead of the analytics snippet, so the member-invite token is off the URL before the first page_view
 * reads `document.location`. Add it to the plugins of every shell build (the platform shell: DeSciX_Cloud/site).
 */
import { inviteScrubSnippet } from '../util/appInvite.js';

export function inviteScrubPlugin() {
  return {
    name: 'descix-invite-scrub',
    transformIndexHtml: {
      order: 'pre',
      handler: () => [{ tag: 'script', children: inviteScrubSnippet(), injectTo: 'head-prepend' }],
    },
  };
}
