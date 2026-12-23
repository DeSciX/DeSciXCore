/**
 * The platform-api User model has no api-signature lookup or writers.
 *
 * `User.findBySignature` was a pure sha256 lookup in SignatureIndex that never re-verified the
 * presented signature, and `addApiSignature` / `revokeApiSignature` were the writers of the rows it
 * read. Nothing in Core, Cloud, Powch or the admin tooling called the platform-api copies (Cloud's callers bind
 * to Cloud's own User class). They are deleted, not deprecated: a caller that reappears must fail at the
 * call (TypeError: not a function), not get an unverified lookup.
 *
 * What stays: `api_signatures` on the model and the SignatureIndex rows are still read and removed by
 * account-admin (delete / merge); that is covered by account-admin.test.js.
 *
 * Run (from descix-platform-api/): node --test --experimental-test-module-mocks tests/user-no-signature-lookup.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { User } = await import('../src/models/index.js');

for (const name of ['findBySignature', 'addApiSignature', 'revokeApiSignature']) {
    test(`User.${name} is not exported (static and instance)`, () => {
        assert.equal(Object.hasOwn(User, name), false, `static ${name}`);
        assert.equal(Object.hasOwn(User.prototype, name), false, `instance ${name}`);
        assert.equal(typeof User[name], 'undefined');
        assert.equal(typeof User.prototype[name], 'undefined');
    });
}

test('calling the removed lookup fails loud at the call', async () => {
    await assert.rejects(async () => User.findBySignature('0xsig'), TypeError);
});

test('the model keeps listApiSignatures (no index involved) so account-admin records still redact', () => {
    assert.equal(typeof User.prototype.listApiSignatures, 'function');
});
