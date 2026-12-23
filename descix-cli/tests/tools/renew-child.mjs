// Test-only child process: renew the session of the wallet in argv[3] against the fake platform at argv[2].
// Used by the two-process wallet-lock test. Prints one JSON line: { ok, code?, message? }.
import { DeSciXApiClient } from '../../lib/api-client.js';

const [, , baseUrl, workspaceRoot] = process.argv;
const client = new DeSciXApiClient({ baseUrl, workspaceRoot, headless: true });
client._initialized = true;
await client.loadCredentials();
try {
  await client.renewSession();
  console.log(JSON.stringify({ ok: true, accessToken: client.credentials.accessToken }));
} catch (e) {
  console.log(JSON.stringify({ ok: false, code: e.code || null, message: e.message }));
}
