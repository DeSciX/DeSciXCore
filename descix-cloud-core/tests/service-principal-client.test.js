/**
 * @descix/cloud-core/service-principal — an app's hosted service calls /apifront AS ITSELF.
 *
 * What these pin:
 *   - the request carries the minted token, minted for exactly coreApiUrl, and POSTs to exactly it;
 *   - the body is {command, params} and nothing else: no user_id, access_token, wallet or signature;
 *   - a refusal rejects with ServicePrincipalCallError carrying the server's code, message and HTTP status;
 *   - coreApiUrl is required and must be the '.../apifront' URL (no default, no env fallback);
 *   - off the platform (no ID token can be minted) the call fails loud and nothing is sent;
 *   - the per-client minter reuses one IdTokenClient per audience and never keeps a failed one.
 *
 * Only the platform (fetch) and Google (the identity provider / GoogleAuth) are stubbed.
 * Run: `node --test tests/service-principal-client.test.js` from descix-cloud-core/.
 */

import { test, describe, mock } from 'node:test';
import assert from 'node:assert/strict';

import {
    createServicePrincipalClient,
    createIdentityHeaderMinter,
    mintServiceIdentityHeaders,
    ServicePrincipalCallError,
    ServicePrincipalConfigError,
    ServicePrincipalTransportError,
    SERVICE_PRINCIPAL_CLIENT_CODES,
    SERVICE_PRINCIPAL_CALL_TIMEOUT_MS,
    SERVICE_PRINCIPAL_REFUSED_PARAMS,
} from '../src/service-principal/index.js';
import * as bootstrap from '../src/service-bootstrap/index.js';

const API = 'https://dev.descix.net/apifront';
const TOKEN = 'Bearer stub-app-service-id-token';

function stubIdentity() {
    const audiences = [];
    const provider = async (audience) => { audiences.push(audience); return { Authorization: TOKEN }; };
    provider.audiences = audiences;
    return provider;
}

function stubFetch(reply) {
    const calls = [];
    const impl = async (url, init) => {
        calls.push({ url, init, body: JSON.parse(init.body) });
        return reply();
    };
    impl.calls = calls;
    return impl;
}

const okReply = (message) => () => ({ status: 200, json: async () => ({ status: 'OK', auth_status: 'CONNECTED', message }) });
const errReply = (status, code, message) => () => ({ status, json: async () => ({ status: 'ERROR', auth_status: 'CONNECTED', message, code }) });

describe('createServicePrincipalClient — the request', () => {
    test('POSTs {command, params} to coreApiUrl with the token minted for coreApiUrl', async () => {
        const identity = stubIdentity();
        const fetchImpl = stubFetch(okReply({ success: true, count: 1 }));
        const client = createServicePrincipalClient({ coreApiUrl: API, fetchImpl, identityHeaderProvider: identity });

        const result = await client.invoke('app_records_put', { app_id: 'daita-notes', kb_id: 'swarm', records: [{ file_id: 'u1' }] });

        assert.deepEqual(result, { success: true, count: 1 }, 'resolves with the reply message');
        assert.deepEqual(identity.audiences, [API], 'the audience is exactly coreApiUrl');
        assert.equal(fetchImpl.calls.length, 1);
        assert.equal(fetchImpl.calls[0].url, API, 'POSTed to exactly coreApiUrl');
        assert.equal(fetchImpl.calls[0].init.method, 'POST');
        assert.equal(fetchImpl.calls[0].init.headers.Authorization, TOKEN, 'the identity token is the Authorization header');
    });

    test('sends only the Authorization and Content-Type headers and only {command, params}: no user fields', async () => {
        const fetchImpl = stubFetch(okReply({}));
        const client = createServicePrincipalClient({ coreApiUrl: API, fetchImpl, identityHeaderProvider: stubIdentity() });
        const params = { app_id: 'daita-notes', kb_id: 'swarm', file_ids: ['u1'] };
        await client.invoke('app_records_get', params);

        const { init, body } = fetchImpl.calls[0];
        assert.deepEqual(Object.keys(init.headers).sort(), ['Authorization', 'Content-Type']);
        assert.deepEqual(Object.keys(body).sort(), ['command', 'params'], 'top level carries nothing but command and params');
        assert.deepEqual(body.params, params, 'params pass through untouched');
        for (const field of ['user_id', 'access_token', 'wallet_address', 'signature']) {
            assert.ok(!(field in body), `no ${field} at the top level`);
            assert.ok(!(field in body.params), `no ${field} added to params`);
        }
    });

    test('refuses a non-string command and non-object params before minting or sending', async () => {
        const identity = stubIdentity();
        const fetchImpl = stubFetch(okReply({}));
        const client = createServicePrincipalClient({ coreApiUrl: API, fetchImpl, identityHeaderProvider: identity });
        await assert.rejects(client.invoke('', {}), TypeError);
        await assert.rejects(client.invoke('app_records_get', null), TypeError);
        await assert.rejects(client.invoke('app_records_get', ['x']), TypeError);
        assert.equal(identity.audiences.length, 0);
        assert.equal(fetchImpl.calls.length, 0);
    });
});

describe('createServicePrincipalClient — refusals are typed', () => {
    for (const [status, code] of [
        [403, 'RECORDS_SERVICE_ONLY'],
        [403, 'APP_PRINCIPAL_APP_MISMATCH'],
        [403, 'SERVICE_PRINCIPAL_TYPED_TABLE'],
    ]) {
        test(`${code}: rejects with the server's code, message and HTTP status`, async () => {
            const message = `refused: ${code}`;
            const client = createServicePrincipalClient({
                coreApiUrl: API, fetchImpl: stubFetch(errReply(status, code, message)), identityHeaderProvider: stubIdentity(),
            });
            await assert.rejects(client.invoke('app_records_query', { app_id: 'other-app', kb_id: 'swarm' }), (err) => {
                assert.ok(err instanceof ServicePrincipalCallError, `got ${err?.name}`);
                assert.equal(err.code, code);
                assert.equal(err.message, message);
                assert.equal(err.httpStatus, status);
                assert.equal(err.command, 'app_records_query');
                return true;
            });
        });
    }

    test('an ERROR reply on HTTP 200 is still a rejection (status OK is the only success)', async () => {
        const client = createServicePrincipalClient({
            coreApiUrl: API, fetchImpl: stubFetch(errReply(200, undefined, 'Authentication required')), identityHeaderProvider: stubIdentity(),
        });
        await assert.rejects(client.invoke('app_records_get', {}), (err) => {
            assert.ok(err instanceof ServicePrincipalCallError);
            assert.equal(err.code, null, 'no server code: null, never invented');
            assert.equal(err.message, 'Authentication required');
            assert.equal(err.httpStatus, 200);
            return true;
        });
    });

    test('a non-JSON reply rejects with SERVICE_PRINCIPAL_NON_JSON_REPLY and the HTTP status', async () => {
        const client = createServicePrincipalClient({
            coreApiUrl: API,
            fetchImpl: stubFetch(() => ({ status: 502, json: async () => { throw new Error('Unexpected token <'); } })),
            identityHeaderProvider: stubIdentity(),
        });
        await assert.rejects(client.invoke('app_records_get', {}), (err) => {
            assert.ok(err instanceof ServicePrincipalCallError);
            assert.equal(err.code, SERVICE_PRINCIPAL_CLIENT_CODES.NON_JSON_REPLY);
            assert.equal(err.httpStatus, 502);
            assert.match(err.message, /non-JSON response \(HTTP 502\)/);
            return true;
        });
    });
});

describe('createServicePrincipalClient — coreApiUrl is required and exact', () => {
    for (const bad of [
        undefined, null, '', 'dev.descix.net/apifront', 'https://dev.descix.net', 'https://dev.descix.net/apifront/',
        'https://dev.descix.net/apifront?x=1', 'ftp://dev.descix.net/apifront',
        // http is for a local backend only
        'http://dev.descix.net/apifront',
        // credentials in the URL
        'https://user:pw@dev.descix.net/apifront', 'https://user@dev.descix.net/apifront',
        // not in normalized form: the audience would differ from the string the platform verifies
        'https://Dev.Descix.net/apifront', 'https://dev.descix.net:443/apifront', 'http://localhost:80/apifront',
        ' https://dev.descix.net/apifront', 'https://dev.descix.net/apifront\n',
    ]) {
        test(`refuses ${JSON.stringify(bad)} at construction, naming the expected form`, () => {
            assert.throws(
                () => createServicePrincipalClient({ coreApiUrl: bad, fetchImpl: stubFetch(okReply({})), identityHeaderProvider: stubIdentity() }),
                (err) => {
                    assert.ok(err instanceof ServicePrincipalConfigError, `got ${err?.name}: ${err?.message}`);
                    assert.equal(err.code, SERVICE_PRINCIPAL_CLIENT_CODES.API_URL_INVALID);
                    assert.match(err.message, /\/apifront/);
                    return true;
                }
            );
        });
    }

    test('ignores CORE_API_URL in the environment: there is no env fallback', () => {
        const prev = process.env.CORE_API_URL;
        process.env.CORE_API_URL = API;
        try {
            assert.throws(() => createServicePrincipalClient({}), ServicePrincipalConfigError);
        } finally {
            if (prev === undefined) delete process.env.CORE_API_URL; else process.env.CORE_API_URL = prev;
        }
    });

    test('NEGATIVE CONTROL: accepts normalized https URLs, and localhost / 127.0.0.1 over http or https', () => {
        for (const ok of [API, 'https://descix.net/apifront', 'https://localhost:4000/apifront', 'http://localhost:4000/apifront',
            'http://127.0.0.1:4000/apifront', 'https://dev.descix.net:8443/apifront']) {
            assert.equal(createServicePrincipalClient({ coreApiUrl: ok }).coreApiUrl, ok);
        }
    });
});

describe('params a service never sends', () => {
    for (const field of SERVICE_PRINCIPAL_REFUSED_PARAMS) {
        test(`refuses params carrying ${field} by name, before minting or sending`, async () => {
            const identity = stubIdentity();
            const fetchImpl = stubFetch(okReply({}));
            const client = createServicePrincipalClient({ coreApiUrl: API, fetchImpl, identityHeaderProvider: identity });
            await assert.rejects(client.invoke('app_records_get', { app_id: 'daita-notes', kb_id: 'notes', [field]: 'x' }), (err) => {
                assert.ok(err instanceof ServicePrincipalConfigError, `got ${err?.name}`);
                assert.equal(err.code, SERVICE_PRINCIPAL_CLIENT_CODES.PARAM_REFUSED);
                assert.match(err.message, new RegExp(field));
                return true;
            });
            assert.equal(identity.audiences.length, 0, 'no token minted');
            assert.equal(fetchImpl.calls.length, 0, 'nothing sent');
        });
    }

    test('the refused list is exactly user_id, access_token, service_account', () => {
        assert.deepEqual([...SERVICE_PRINCIPAL_REFUSED_PARAMS], ['user_id', 'access_token', 'service_account']);
    });

    test('NEGATIVE CONTROL: the same field inside a record body is the record\'s data, not refused', async () => {
        const fetchImpl = stubFetch(okReply({ success: true }));
        const client = createServicePrincipalClient({ coreApiUrl: API, fetchImpl, identityHeaderProvider: stubIdentity() });
        await client.invoke('app_records_put', { app_id: 'daita-notes', kb_id: 'notes', records: [{ file_id: 'u1', user_id: 'u1' }] });
        assert.equal(fetchImpl.calls.length, 1);
    });
});

describe('transport: named failures, a time budget, no redirects', () => {
    test('a connection failure rejects SERVICE_PRINCIPAL_TRANSPORT_FAILED naming the origin and the cause', async () => {
        const local = 'https://localhost:4000/apifront';
        const fetchImpl = async () => {
            throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:4000'), { code: 'ECONNREFUSED' }) });
        };
        const client = createServicePrincipalClient({ coreApiUrl: local, fetchImpl, identityHeaderProvider: stubIdentity() });
        await assert.rejects(client.invoke('app_records_get', {}), (err) => {
            assert.ok(err instanceof ServicePrincipalTransportError, `got ${err?.name}`);
            assert.equal(err.code, SERVICE_PRINCIPAL_CLIENT_CODES.TRANSPORT_FAILED);
            assert.equal(err.origin, 'https://localhost:4000');
            assert.match(err.message, /ECONNREFUSED/);
            assert.match(err.message, /https:\/\/localhost:4000/);
            assert.ok(err.cause instanceof TypeError, 'the underlying error is kept as cause');
            return true;
        });
    });

    test('a call with no complete reply inside timeoutMs rejects SERVICE_PRINCIPAL_CALL_TIMEOUT and aborts the request', async () => {
        let signal;
        const fetchImpl = (url, init) => new Promise((resolve, reject) => {
            signal = init.signal;
            init.signal.addEventListener('abort', () => reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })));
        });
        const client = createServicePrincipalClient({ coreApiUrl: API, fetchImpl, identityHeaderProvider: stubIdentity(), timeoutMs: 50 });
        await assert.rejects(client.invoke('app_records_put', {}), (err) => {
            assert.ok(err instanceof ServicePrincipalTransportError, `got ${err?.name}`);
            assert.equal(err.code, SERVICE_PRINCIPAL_CLIENT_CODES.CALL_TIMEOUT);
            assert.match(err.message, /50 ms/);
            return true;
        });
        assert.equal(signal.aborted, true, 'the request was aborted');
    });

    test('the budget covers the body read too', async () => {
        const fetchImpl = (url, init) => Promise.resolve({
            status: 200,
            json: () => new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')))),
        });
        const client = createServicePrincipalClient({ coreApiUrl: API, fetchImpl, identityHeaderProvider: stubIdentity(), timeoutMs: 50 });
        await assert.rejects(client.invoke('app_records_get', {}), (err) => err.code === SERVICE_PRINCIPAL_CLIENT_CODES.CALL_TIMEOUT);
    });

    test('NEGATIVE CONTROL: a reply inside the budget resolves, and the timer does not fire later', async () => {
        const client = createServicePrincipalClient({ coreApiUrl: API, fetchImpl: stubFetch(okReply({ ok: 1 })), identityHeaderProvider: stubIdentity(), timeoutMs: 50 });
        assert.deepEqual(await client.invoke('app_records_get', {}), { ok: 1 });
        await new Promise((r) => setTimeout(r, 80));
    });

    test('the default budget is the exported constant, 30000 ms; timeoutMs must be a positive integer', () => {
        assert.equal(SERVICE_PRINCIPAL_CALL_TIMEOUT_MS, 30000);
        for (const bad of [0, -1, 1.5, '100', null]) {
            assert.throws(() => createServicePrincipalClient({ coreApiUrl: API, timeoutMs: bad }), /timeoutMs/);
        }
    });

    test('redirects are not followed: the request says redirect manual and a 3xx is refused', async () => {
        const fetchImpl = stubFetch(() => ({ status: 302, json: async () => ({}) }));
        const client = createServicePrincipalClient({ coreApiUrl: API, fetchImpl, identityHeaderProvider: stubIdentity() });
        await assert.rejects(client.invoke('app_records_get', {}), (err) => {
            assert.ok(err instanceof ServicePrincipalCallError);
            assert.equal(err.code, SERVICE_PRINCIPAL_CLIENT_CODES.REDIRECT_REFUSED);
            assert.equal(err.httpStatus, 302);
            return true;
        });
        assert.equal(fetchImpl.calls[0].init.redirect, 'manual');
    });
});

describe('off the platform: no identity, no call', () => {
    test('a provider that cannot mint fails loud with SERVICE_IDENTITY_UNAVAILABLE and sends nothing', async () => {
        const fetchImpl = stubFetch(okReply({}));
        const client = createServicePrincipalClient({
            coreApiUrl: API, fetchImpl,
            identityHeaderProvider: async () => { throw new Error('Cannot fetch ID token in this environment'); },
        });
        await assert.rejects(client.invoke('app_records_get', {}), (err) => {
            assert.ok(err instanceof ServicePrincipalConfigError, `got ${err?.name}`);
            assert.equal(err.code, SERVICE_PRINCIPAL_CLIENT_CODES.IDENTITY_UNAVAILABLE);
            assert.match(err.message, /Cannot fetch ID token in this environment/, 'names the cause');
            assert.match(err.message, /no wallet or user-session fallback/);
            assert.match(err.message, new RegExp(API.replace(/[.]/g, '\\.')), 'names the audience');
            return true;
        });
        assert.equal(fetchImpl.calls.length, 0, 'nothing was sent');
    });

    test('a provider that answers without a Bearer value is refused the same way and sends nothing', async () => {
        const fetchImpl = stubFetch(okReply({}));
        const client = createServicePrincipalClient({ coreApiUrl: API, fetchImpl, identityHeaderProvider: async () => ({}) });
        await assert.rejects(client.invoke('app_records_get', {}), (err) => err.code === SERVICE_PRINCIPAL_CLIENT_CODES.IDENTITY_UNAVAILABLE);
        assert.equal(fetchImpl.calls.length, 0);
    });

    test('the default (real google-auth-library) path refuses when ADC offers no identity', async () => {
        // ADC pointed at a credentials file that does not exist: GoogleAuth refuses before any network
        // call, as it does on a host that has no identity to offer.
        const fs = await import('node:fs');
        const os = await import('node:os');
        const path = await import('node:path');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-adc-'));
        const file = path.join(dir, 'absent-adc.json');
        const prev = process.env.GOOGLE_APPLICATION_CREDENTIALS;
        process.env.GOOGLE_APPLICATION_CREDENTIALS = file;
        const fetchImpl = stubFetch(okReply({}));
        try {
            const client = createServicePrincipalClient({ coreApiUrl: API, fetchImpl });
            await assert.rejects(client.invoke('app_records_get', {}), (err) => {
                assert.equal(err.code, SERVICE_PRINCIPAL_CLIENT_CODES.IDENTITY_UNAVAILABLE, err.message);
                return true;
            });
            assert.equal(fetchImpl.calls.length, 0);
        } finally {
            if (prev === undefined) delete process.env.GOOGLE_APPLICATION_CREDENTIALS; else process.env.GOOGLE_APPLICATION_CREDENTIALS = prev;
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('createIdentityHeaderMinter — token reuse', () => {
    function fakeGoogleAuth({ failFirst = false } = {}) {
        const created = [];
        let fetches = 0;
        let calls = 0;
        return {
            created,
            get fetches() { return fetches; },
            async getIdTokenClient(audience) {
                calls += 1;
                if (failFirst && calls === 1) throw new Error('metadata server unreachable');
                created.push(audience);
                return { async getRequestHeaders() { fetches += 1; return new Headers({ authorization: `Bearer for-${audience}` }); } };
            },
        };
    }

    test('reuseClients:true keeps one IdTokenClient per audience across calls', async () => {
        const googleAuth = fakeGoogleAuth();
        const mint = createIdentityHeaderMinter({ reuseClients: true, googleAuth });
        assert.deepEqual(await mint(API), { Authorization: `Bearer for-${API}` }, 'reads a Headers instance by shape');
        await mint(API);
        await mint('https://descix.net/apifront');
        assert.deepEqual(googleAuth.created, [API, 'https://descix.net/apifront']);
        assert.equal(googleAuth.fetches, 3, 'every call asks the held client, which refreshes near expiry');
    });

    test('NEGATIVE CONTROL: reuseClients:false creates a client on every call', async () => {
        const googleAuth = fakeGoogleAuth();
        const mint = createIdentityHeaderMinter({ reuseClients: false, googleAuth });
        await mint(API);
        await mint(API);
        assert.deepEqual(googleAuth.created, [API, API]);
    });

    test('a failed client creation is not kept: the next call tries again', async () => {
        const googleAuth = fakeGoogleAuth({ failFirst: true });
        const mint = createIdentityHeaderMinter({ reuseClients: true, googleAuth });
        await assert.rejects(mint(API), /metadata server unreachable/);
        assert.deepEqual(await mint(API), { Authorization: `Bearer for-${API}` });
    });

    test('reuseClients has no default', () => {
        assert.throws(() => createIdentityHeaderMinter({}), /reuseClients/);
    });
});

describe('one owner', () => {
    test('service-bootstrap re-exports the minter from service-principal (one function, not a copy)', () => {
        assert.equal(bootstrap.mintServiceIdentityHeaders, mintServiceIdentityHeaders);
    });

    test('register() calls register_service through the same client: same URL, same audience, same body shape', async () => {
        // The mesh self-test needs a listener whose unsigned /api call answers the guard's 401.
        const http = await import('node:http');
        const server = http.createServer((req, res) => {
            res.statusCode = 401;
            res.setHeader('content-type', 'application/json');
            res.end('{"code":"MESH_CTX_MISSING"}');
        });
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        try {
            const identity = stubIdentity();
            const fetchImpl = stubFetch(okReply('registered'));
            const b = bootstrap.createServiceBootstrap({
                manifest: { service: { name: 'spsvc', version: '1.0.0' }, commands: { a: { handler: 'a.b', description: 'a' } } },
                selfRegister: true, coreApiUrl: API, meshSelfUrl: `http://127.0.0.1:${server.address().port}`,
                fetchImpl, identityHeaderProvider: identity, logger: { log() {}, error() {} },
            });
            const reg = await b.register();
            assert.equal(reg.status, 'ok', reg.error || '');
            assert.deepEqual(identity.audiences, [API]);
            assert.equal(fetchImpl.calls[0].url, API);
            assert.deepEqual(Object.keys(fetchImpl.calls[0].body).sort(), ['command', 'params']);
            assert.equal(fetchImpl.calls[0].body.command, 'register_service');
        } finally {
            server.close();
        }
    });
});

describe('register() has its own budget', () => {
    /**
     * Drive register() to the point where the client arms its timer, under mocked setTimeout, with a
     * platform that never answers; then report at which simulated time the request is aborted.
     * The mesh self-test runs on real timers first: the mock is enabled from inside the identity
     * provider, which the client calls after the self-test and before it arms its timer.
     */
    async function abortedAfter(extra, checkpoints) {
        const http = await import('node:http');
        const server = http.createServer((req, res) => {
            res.statusCode = 401;
            res.setHeader('content-type', 'application/json');
            res.end('{"code":"MESH_CTX_MISSING"}');
        });
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        let signal;
        let sent;
        const fetched = new Promise((r) => { sent = r; });
        try {
            const b = bootstrap.createServiceBootstrap({
                manifest: { service: { name: 'budgetsvc', version: '1.0.0' }, commands: { a: { handler: 'a.b', description: 'a' } } },
                selfRegister: true, coreApiUrl: API, meshSelfUrl: `http://127.0.0.1:${server.address().port}`,
                identityHeaderProvider: async () => { mock.timers.enable({ apis: ['setTimeout'] }); return { Authorization: TOKEN }; },
                fetchImpl: (url, init) => new Promise((resolve, reject) => {
                    signal = init.signal;
                    init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
                    sent();
                }),
                logger: { log() {}, error() {} },
                ...extra,
            });
            const settled = b.register();
            await fetched;
            const seen = [];
            let at = 0;
            for (const t of checkpoints) {
                mock.timers.tick(t - at);
                at = t;
                seen.push([t, signal.aborted]);
            }
            mock.timers.reset();
            const reg = await Promise.race([settled, new Promise((r) => setTimeout(() => r(null), 1000))]);
            return { seen, reg };
        } finally {
            mock.timers.reset();
            server.close();
        }
    }

    test('the default register budget is SERVICE_REGISTER_TIMEOUT_MS (180000), not the record-call default', async () => {
        assert.equal(bootstrap.SERVICE_REGISTER_TIMEOUT_MS, 180000);
        assert.ok(bootstrap.SERVICE_REGISTER_TIMEOUT_MS > SERVICE_PRINCIPAL_CALL_TIMEOUT_MS);
        const { seen, reg } = await abortedAfter({}, [SERVICE_PRINCIPAL_CALL_TIMEOUT_MS + 1, 179999, 180000]);
        assert.deepEqual(seen, [[SERVICE_PRINCIPAL_CALL_TIMEOUT_MS + 1, false], [179999, false], [180000, true]],
            'still waiting past the 30 s call default; aborted at 180 s');
        assert.equal(reg.status, 'failed');
        assert.match(reg.error, /within 180000 ms/);
    });

    test('NEGATIVE CONTROL: the caller can set registerTimeoutMs, and the abort moves with it', async () => {
        const { seen } = await abortedAfter({ registerTimeoutMs: 60000 }, [59999, 60000]);
        assert.deepEqual(seen, [[59999, false], [60000, true]]);
    });

    test('registerTimeoutMs must be a positive integer, checked at construction', () => {
        for (const bad of [0, -1, 1.5, '180000', null]) {
            assert.throws(() => bootstrap.createServiceBootstrap({
                manifest: { service: { name: 'budgetsvc', version: '1.0.0' }, commands: { a: { handler: 'a.b', description: 'a' } } },
                selfRegister: false, registerTimeoutMs: bad,
            }), /registerTimeoutMs/);
        }
    });
});
