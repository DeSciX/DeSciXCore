/**
 * Test-only fake platform for the session renewal: ONE http server that answers
 *   POST /oauth/token   refresh_token grant, SINGLE-USE (the AS rotates the refresh token; a spent one is a reuse,
 *                       which revokes the whole chain: every later refresh is refused too)
 *   POST /oauth/revoke  per `revokeMode`
 *   POST /apifront/     exchange_oauth_for_session (per `exchangeMode`), reconnect_by_wallet, and any other
 *                       command (200 for a live session, 401 AUTH_FAILED for any other)
 * and records every request. Nothing leaves the process; the tokens are fixtures.
 */
import http from 'node:http';

export async function startFakePlatform(opts = {}) {
  const st = {
    refreshDelayMs: opts.refreshDelayMs ?? 0,
    validRefresh: new Set(opts.refreshTokens ?? ['rt-0']),
    validAccess: new Set(opts.accessTokens ?? []),
    validSessions: new Set(opts.sessions ?? []),
    chainRevoked: false,
    refreshGrants: 0,
    refreshRefused: 0,
    exchanges: 0,
    sessionSeq: 0,
    refreshSeq: 0,
    requests: [],
    // (body) => { status, body, headers? } | undefined (default behaviour)
    exchangeMode: opts.exchangeMode || null,
    // [{ status, headers }] answered in turn by /oauth/revoke, then 200
    revokeScript: opts.revokeScript || [],
    // A session lasts as long as the access token it was exchanged for has left (the server's rule). A token this
    // fake issued knows its own end; one it did not issue (the wallet's at-0) lasts `sessionTtlSec`.
    sessionTtlSec: opts.sessionTtlSec ?? 3600,
    accessExpiry: new Map(),
    userId: opts.userId || 'user-fixture',
  };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      const send = (status, body, headers = {}) => {
        res.statusCode = status;
        res.setHeader('Content-Type', 'application/json');
        for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
        res.end(JSON.stringify(body));
      };
      const url = req.url.split('?')[0];
      if (url === '/oauth/token') {
        const form = Object.fromEntries(new URLSearchParams(raw));
        st.requests.push({ url, form });
        if (st.refreshDelayMs) await new Promise((r) => setTimeout(r, st.refreshDelayMs));
        if (st.chainRevoked || !st.validRefresh.has(form.refresh_token)) {
          st.chainRevoked = true; // a spent or unknown refresh token: reuse detection revokes the chain
          st.refreshRefused += 1;
          return send(400, { error: 'invalid_grant', error_description: 'refresh token reuse detected; chain revoked' });
        }
        st.validRefresh.delete(form.refresh_token);
        st.refreshGrants += 1;
        const n = ++st.refreshSeq;
        st.validRefresh.add(`rt-${n}`);
        st.validAccess.add(`at-${n}`);
        st.accessExpiry.set(`at-${n}`, Date.now() + 3600 * 1000);
        return send(200, { access_token: `at-${n}`, token_type: 'Bearer', expires_in: 3600, refresh_token: `rt-${n}`, scope: 'mcp:read mcp:tools mcp:write mcp:admin' });
      }
      if (url === '/oauth/revoke') {
        st.requests.push({ url, form: Object.fromEntries(new URLSearchParams(raw)) });
        const next = st.revokeScript.shift();
        return next ? send(next.status, { error: 'x' }, next.headers || {}) : send(200, {});
      }
      if (url === '/apifront/') {
        const body = JSON.parse(raw || '{}');
        st.requests.push({ url, body, authorization: req.headers.authorization || null });
        if (body.command === 'exchange_oauth_for_session') {
          st.exchanges += 1;
          if (st.exchangeMode) {
            const r = st.exchangeMode(body, st);
            if (r) return send(r.status, r.body, r.headers || {});
          }
          if (!st.validAccess.has(body.params?.oauth_access_token)) {
            return send(401, { status: 'ERROR', code: 'OAUTH_TOKEN_INVALID', message: 'The OAuth access token is not valid for this platform.' });
          }
          const token = `sess-${++st.sessionSeq}`;
          st.validSessions.add(token);
          const known = st.accessExpiry.get(body.params.oauth_access_token);
          const ttl = known ? Math.max(1, Math.floor((known - Date.now()) / 1000)) : st.sessionTtlSec;
          return send(200, { status: 'OK', message: { session_token: token, user_id: st.userId, expires_in: ttl, expires_at: new Date(Date.now() + ttl * 1000).toISOString(), scope: 'mcp:read mcp:tools mcp:write mcp:admin', provider: 'oauth' } });
        }
        if (body.command === 'reconnect_by_wallet') {
          const token = `svc-${++st.sessionSeq}`;
          st.validSessions.add(token);
          return send(200, { status: 'OK', message: { sessionInfo: { access_token: token, id: st.userId } } });
        }
        // device login without OAuth (`login --no-oauth --accept-no-renewal`): the device is approved at once
        if (body.command === 'device_request_login') {
          return send(200, { status: 'OK', message: { device_code: 'dc-fixture', user_code: 'UC-FIXTURE', verification_url: 'http://127.0.0.1:1/never' } });
        }
        if (body.command === 'device_check_status') {
          const token = `dev-sess-${++st.sessionSeq}`;
          st.validSessions.add(token);
          return send(200, { status: 'OK', message: { status: 'complete', user_id: st.userId, email: 'fixture@example.test', session_token: token, wallet_address: opts.deviceWalletAddress === undefined ? '0x' + 'ab'.repeat(20) : opts.deviceWalletAddress, community_id: 'comm', token_symbol: 'TOK' } });
        }
        // guest commands: answered for anyone (the real route admits them without a session)
        if (body.command === 'find_communities') return send(200, { status: 'OK', message: { communities: [] } });
        if (!st.validSessions.has(body.access_token)) {
          return send(401, { status: 'ERROR', auth_status: 'AUTH_FAILED', message: 'User session invalid or expired.' });
        }
        return send(200, { status: 'OK', message: { ok: true, command: body.command } });
      }
      send(404, { error: 'not found' });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    st,
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    exchangeRequests: () => st.requests.filter((r) => r.body?.command === 'exchange_oauth_for_session'),
    close: () => new Promise((r) => server.close(r)),
  };
}
