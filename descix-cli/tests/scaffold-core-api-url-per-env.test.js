/**
 * The microservice scaffold carries CORE_API_URL per environment, never in the env-invariant base.
 *
 * A hosted service's platform calls go to CORE_API_URL, and its service-account token is minted for
 * it (@descix/cloud-core/service-principal). The base file's old value, https://localhost:4000/apifront,
 * shipped to every deployed environment that had no per-env value: a PROD service then POSTed to
 * localhost. Each env's own file now carries its apifront URL, the deploy ships only that env's file,
 * and an env without one fails at the first call instead of calling localhost.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServicePrincipalClient } from '@descix/cloud-core/service-principal';

const SCAFFOLD = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'templates', 'scaffolds', 'microservice');
const read = (f) => JSON.parse(fs.readFileSync(path.join(SCAFFOLD, f), 'utf8'));

const EXPECTED = Object.freeze({
    dev: 'https://dev.descix.net/apifront',
    demo: 'https://demo.descix.net/apifront',
    prod: 'https://descix.net/apifront',
});

test('the env-invariant base carries no CORE_API_URL', () => {
    assert.ok(!('CORE_API_URL' in read('defaults-config.json')), 'defaults-config.json must not set CORE_API_URL');
});

for (const [env, url] of Object.entries(EXPECTED)) {
    test(`defaults-config-${env}.json sets CORE_API_URL to ${url}, and the service-principal client accepts it`, () => {
        const value = read(`defaults-config-${env}.json`).CORE_API_URL;
        assert.equal(value, url);
        assert.equal(createServicePrincipalClient({ coreApiUrl: value }).coreApiUrl, url);
    });
}

test('no per-env file names a local host', () => {
    for (const env of Object.keys(EXPECTED)) {
        assert.doesNotMatch(read(`defaults-config-${env}.json`).CORE_API_URL, /localhost|127\.0\.0\.1/);
    }
});
