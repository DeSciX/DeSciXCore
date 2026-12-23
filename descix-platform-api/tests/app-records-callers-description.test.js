/**
 * The eight app-record commands publish who may call them — including an app's own service account
 * and the records_service_only refusal — and the client they name is a real export.
 *
 * The eight are found by the description rule itself, not by a hand list of names: Cloud's
 * appDataCommands.js owns the list, and a copy here would be a cross-repo mirror.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { NATIVE_MCP_TOOLS } from '../src/mcp-tools/nativeTools.js';
import * as servicePrincipal from '@descix/cloud-core/service-principal';

const RECORD_TOOL = /^app_records?_/;
const records = NATIVE_MCP_TOOLS.filter((t) => RECORD_TOOL.test(t.name));

test('every app-record tool states its callers, the service-account refusals and RECORDS_SERVICE_ONLY', () => {
    assert.equal(records.length, 8, `expected the eight app-record tools, found ${records.map((t) => t.name).join(', ')}`);
    for (const tool of records) {
        for (const literal of [
            'WHO MAY CALL',
            "app's OWN service account, for its own app only",
            '(2) a platform admin',
            '(3) a signed-in user entitled to the app',
            'Being a community manager does not by itself admit',
            'must ALSO be an admin of the app under strict ownership',
            'APP_PRINCIPAL_APP_MISMATCH',
            'SERVICE_PRINCIPAL_TYPED_TABLE',
            'records_service_only',
            'RECORDS_SERVICE_ONLY',
            'createServicePrincipalClient from @descix/cloud-core/service-principal',
        ]) {
            assert.ok(tool.description.includes(literal), `${tool.name} description lacks ${JSON.stringify(literal)}`);
        }
    }
});

test('no other tool carries the app-record callers rule', () => {
    for (const tool of NATIVE_MCP_TOOLS.filter((t) => !RECORD_TOOL.test(t.name))) {
        assert.ok(!tool.description.includes('RECORDS_SERVICE_ONLY'), `${tool.name} carries the app-record callers rule`);
    }
});

test('the client the descriptions name is exported where they say', () => {
    assert.equal(typeof servicePrincipal.createServicePrincipalClient, 'function');
});

test('every app-record tool carries the SAME callers sentence, and the app-sdk README quotes it verbatim', () => {
    const sentences = new Set(records.map((t) => t.description.slice(t.description.indexOf(' WHO MAY CALL')).trim()));
    assert.equal(sentences.size, 1, 'one sentence, stated once and reused');
    const [sentence] = sentences;
    const readme = fs.readFileSync(new URL('../../descix-app-sdk/README.md', import.meta.url), 'utf8');
    assert.ok(readme.includes(`> ${sentence}`), 'the app-sdk README quotes the published callers sentence verbatim');
});
