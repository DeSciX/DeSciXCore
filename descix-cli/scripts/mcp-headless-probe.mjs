/**
 * The child half of check-mcp-headless-reachability.mjs — kept separate so the tripwire is
 * registered before api-client.js is ever imported.
 */
import { register } from 'node:module';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export async function runProbe(CLI, serviceMode) {
    register(new URL('./mcp-auth-tripwire.mjs', import.meta.url).href, import.meta.url);
    const srv = http.createServer((_q, res) => {
        // The platform's own auth refusal: HTTP 401 carrying AUTH_FAILED (the only shape that makes the client renew).
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ERROR', auth_status: 'AUTH_FAILED', message: 'User session invalid or expired.' }));
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reach-'));
    fs.mkdirSync(path.join(dir, '.descix'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.descix/workspace.json'), JSON.stringify({
        version: '3.0', type: 'workspace',
        env: { apiUrl: `http://127.0.0.1:${srv.address().port}` },
    }));
    process.chdir(dir);
    const { DeSciXApiClient } = await import(path.join(CLI, 'lib/api-client.js'));
    const c = new DeSciXApiClient({ projectRoot: dir, ...(serviceMode ? { serviceMode: true } : {}) });
    // A session the platform refuses and no OAuth login to renew it from: the dead-chain path, where the CLI used to
    // fall into an interactive device login. It must now say `descix login` and enter no login module.
    c.setCredentials({ userId: 'probe', accessToken: 'probe-refused-session', oauth: null });
    let headlessThrow = false, authEntered = false, other = null;
    try { await c.invoke('get_credit_balance', {}); }
    catch (e) {
        const msg = String((e && e.message) || e);
        if (e?.code === 'AUTH_MODULE_ENTERED' || /AUTH_MODULE_ENTERED/.test(msg)) authEntered = true;
        else if (e?.code === 'LOGIN_REQUIRED' && /descix login/.test(msg)) headlessThrow = true;
        else other = msg.slice(0, 120);
    }
    srv.close();
    console.log(JSON.stringify({ serviceMode, headlessThrow, authEntered, other }));
}
