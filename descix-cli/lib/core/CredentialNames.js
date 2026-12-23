/**
 * The ONE owner of which file NAMES are credentials. No imports: a repo gate that runs with no
 * `npm ci` (scripts/check-no-tracked-credentials.mjs) and the site-upload lint both consume it.
 *
 * Two named classes, deliberately, so widening the repo gate never changes what a site upload refuses:
 *
 *   `credential`          SITE_CREDENTIAL_GLOBS: the class SiteDenyLint has always used for site uploads
 *                         (matched case-insensitively with the corpus matcher). Unchanged.
 *   `tracked-credential`  the superset the repo gate uses: `credential` plus TRACKED_ONLY_CREDENTIAL_GLOBS,
 *                         plus a backup suffix on any of them. Matched on the BASENAME, case-insensitively.
 *
 * A name that is a credential in a repo but could legitimately be a site asset (a build's `keystore*.json`
 * sample, an `.npmrc` in a docs tree) is only in the second class: a site refuses it only when the first
 * class names it. Add a credential name HERE; nothing re-lists it.
 */

/** Verbatim what SiteDenyLint's `credential` class held before this module existed. */
export const SITE_CREDENTIAL_GLOBS = Object.freeze([
    'wallet*.json', '.env', '.env.*', 'dev-overrides*.json', 'secret*.json', '*.pem', '*.key',
    'service-account*.json', 'credentials*.json', 'id_rsa*', '*.p12',
]);

/** Credential names a repo must never track that a site class has not been widened to. */
export const TRACKED_ONLY_CREDENTIAL_GLOBS = Object.freeze([
    '*.wallet.json',
    'repo_key',                   // the SSH deploy key `descix clone` writes under .descix/
    'id_ed25519*', 'id_ecdsa*', 'id_dsa*',
    '*.pfx',
    'keystore*.json', 'UTC--*',   // JSON keystores (geth-style UTC-- files)
    '.npmrc', '.netrc', '.git-credentials',
    'firebase-adminsdk-*.json',
]);

/** A backup or editor copy of a credential is the credential. */
export const BACKUP_SUFFIXES = Object.freeze(['.bak', '~', '.orig', '.old']);

/** A trailing `.example` marks a documented placeholder (`.env.example`), never a credential. */
export const EXAMPLE_SUFFIX = '.example';

const toRegExp = (glob) =>
    new RegExp(`^${glob.replace(/[.+^${}()|[\]\\?]/g, '\\$&').replace(/\*/g, '[^/]*')}$`, 'i');

const TRACKED_REGEXPS = [...SITE_CREDENTIAL_GLOBS, ...TRACKED_ONLY_CREDENTIAL_GLOBS].map((g) => [g, toRegExp(g)]);

const basenameOf = (p) => p.slice(p.lastIndexOf('/') + 1);

/**
 * The tracked-credential glob a repo path's basename meets (after stripping any backup suffixes), or null.
 * @param {string} path - repo-relative path with `/` separators
 */
export function matchTrackedCredential(path) {
    let name = basenameOf(path);
    if (name.toLowerCase().endsWith(EXAMPLE_SUFFIX)) return null;
    for (;;) {
        for (const [glob, re] of TRACKED_REGEXPS) if (re.test(name)) return glob;
        const suffix = BACKUP_SUFFIXES.find((s) => name.toLowerCase().endsWith(s) && name.length > s.length);
        if (!suffix) return null;
        name = name.slice(0, -suffix.length);
    }
}
