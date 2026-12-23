/**
 * CredentialNames.js is the one owner of credential file names. SiteDenyLint consumes the `credential`
 * class UNCHANGED (a site upload refuses exactly what it refused before); the repo gate consumes the
 * wider `tracked-credential` class. This pins both sides.
 *
 * Run: node --test descix-cli/tests/credential-names.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SITE_CREDENTIAL_GLOBS, TRACKED_ONLY_CREDENTIAL_GLOBS, matchTrackedCredential } from '../lib/core/CredentialNames.js';
import { SITE_DENY_PATH_PATTERNS, lintSiteFiles } from '../lib/core/SiteDenyLint.js';

// The list SiteDenyLint held before the module existed, frozen here as the byte-for-byte reference.
const OLD_SITE_LIST = ['wallet*.json', '.env', '.env.*', 'dev-overrides*.json', 'secret*.json', '*.pem', '*.key',
    'service-account*.json', 'credentials*.json', 'id_rsa*', '*.p12'];

test('the site `credential` class is the old list, unchanged and in the same order', () => {
    assert.deepEqual([...SITE_CREDENTIAL_GLOBS], OLD_SITE_LIST);
    const cls = SITE_DENY_PATH_PATTERNS.find((p) => p.class === 'credential');
    assert.deepEqual([...cls.patterns], OLD_SITE_LIST);
    assert.equal(cls.caseFold, true);
});

// Verdict table: old-list names and neighbours, as the site lint answered them before. Refused = [class].
const SITE_VERDICTS = {
    '.descix/wallet.json': 'credential', 'wallet.json': 'credential', 'Wallet.JSON': 'credential', 'config/.env': 'credential',
    '.env.production': 'credential', 'dev-overrides.json': 'credential', 'Secret.Example.JSON': 'credential',
    'certs/server.key': 'credential', 'tls/cert.pem': 'credential', 'gcp/service-account-prod.json': 'credential',
    'credentials.json': 'credential', '.ssh/id_rsa': 'credential', 'a/cert.p12': 'credential',
    // names the wider repo class adds: a SITE upload still does NOT refuse them (behaviour unchanged tonight)
    'a/.npmrc': null, 'a/cert.pfx': null, 'a/keystore.json': null, 'a/wallet.json.bak': null, 'a/id_ed25519': null,
    'index.html': null, 'wallet-guide.html': null,
};
test('site-upload verdicts are unchanged for old-list names and for the new repo-only names', () => {
    for (const [p, cls] of Object.entries(SITE_VERDICTS)) {
        const v = lintSiteFiles([p]);
        assert.equal(v.length ? v[0].class : null, cls, p);
    }
});

test('every site credential name is also a tracked credential (the repo class is a superset)', () => {
    for (const g of OLD_SITE_LIST) {
        const sample = g.replace('*', 'x');
        assert.notEqual(matchTrackedCredential(`a/${sample}`), null, sample);
    }
});

test('the repo-only names are all refused by the tracked class and none is in the site list', () => {
    for (const g of TRACKED_ONLY_CREDENTIAL_GLOBS) assert.equal(OLD_SITE_LIST.includes(g), false, g);
    for (const p of ['a/.npmrc', 'a/cert.pfx', 'a/keystore.json', 'a/UTC--x', 'a/id_ed25519', 'a/.descix/repo_key', 'a/wallet.json.bak', 'a/foo.PEM'])
        assert.notEqual(matchTrackedCredential(p), null, p);
});

test('placeholders and look-alikes pass the tracked class', () => {
    for (const p of ['.env.example', 'a/wallet-guide.html', 'a/keystore-notes.md', 'a/repo_key_notes.md', 'a/bak', 'a/.bak', 'a/index.html~'])
        assert.equal(matchTrackedCredential(p), null, p);
});

test('the module imports nothing (a gate with no install can load it)', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../lib/core/CredentialNames.js', import.meta.url), 'utf8');
    assert.equal(/^\s*import\s/m.test(src), false);
});
