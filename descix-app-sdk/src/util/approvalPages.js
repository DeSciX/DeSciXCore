/**
 * The approval pages: the platform pages where a signed-in person approves a sign-in or a connection
 * (/device: a CLI device login; /connect: an MCP connector sign-in). The one owner of which paths they are.
 *
 * Imports nothing on purpose: the shell (util/shellIntents.js, AppContext), the platform site and the edge
 * worker all read the same table from here.
 */

/** The approval pages by name, each as its canonical path. */
export const APPROVAL_PAGE = Object.freeze({ DEVICE: '/device', CONNECT: '/connect', APPROVE: '/approve' });

/** The approval pages, each as its canonical path. */
export const APPROVAL_PAGES = Object.freeze(Object.values(APPROVAL_PAGE));

/** Every exact path that IS an approval page: each page, and the page with one trailing slash. */
export const APPROVAL_PAGE_PATHS = Object.freeze(APPROVAL_PAGES.flatMap((page) => [page, `${page}/`]));

/**
 * The approval page a path IS, as its canonical path, or null. A whole-path match, never a prefix:
 * /devices, /connections, /approvals, /device/x, /connect/x and /approve/x are not approval pages.
 * @param {string} pathname
 * @returns {string|null} one of APPROVAL_PAGES, or null
 */
export function shellIntentPage(pathname) {
  if (!APPROVAL_PAGE_PATHS.includes(pathname)) return null;
  return pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
}
