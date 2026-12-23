/**
 * Mail leaves Gmail: no Core source builds or uses a Gmail client, a gmail scope, or the deleted mail names.
 * WHAT IT CATCHES: a second mail sender (google.gmail), the gmail.send scope, the deleted mail.send purpose or
 * GMAIL_SENDER_EMAIL, or base64UrlEncode (the Gmail raw encoder) coming back in platform-api src.
 *
 * Run (from descix-platform-api/): node --test tests/mail-no-gmail-conformance.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const src = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const FORBIDDEN = [/google\.gmail\s*\(/, /auth\/gmail/, /users\.messages\.send/, /GMAIL_SENDER_EMAIL/, /\bMAIL_SEND\b/,
    /['"]mail\.send['"]/, /base64UrlEncode/];

test('platform-api src carries no Gmail sender, scope, purpose or key', () => {
    const offenders = [];
    const walk = (dir) => {
        for (const name of readdirSync(dir)) {
            const p = path.join(dir, name);
            if (statSync(p).isDirectory()) { walk(p); continue; }
            if (!p.endsWith('.js')) continue;
            const text = readFileSync(p, 'utf8');
            for (const re of FORBIDDEN) if (re.test(text)) offenders.push(`${path.relative(src, p)}: ${re}`);
        }
    };
    walk(src);
    assert.deepEqual(offenders, []);
});

test('the deleted exports fail loud at import', async () => {
    const email = await import('../src/email/index.js');
    assert.equal(email.base64UrlEncode, undefined);
    const sources = readFileSync(path.join(src, 'index.js'), 'utf8');
    assert.ok(!/base64UrlEncode/.test(sources), 'src/index.js still re-exports base64UrlEncode');
});
