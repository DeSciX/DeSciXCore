/**
 * Test-only preload: `node --import ./tests/tools/cli-mock-backend.mjs bin/descix.js <verb> …`
 * runs the REAL CLI with the backend mocked — no network, no wallet. bin/descix.js's imports of
 * lib/auth-guard.js and lib/api-client.js are redirected to the stubs below: requireAuth passes and
 * prints `MOCK requireAuth` to stderr (so a test can show a refusal came before sign-in), and
 * DeSciXApiClient.invoke answers from canned data and prints `MOCK invoke <command> <files>` and
 * `MOCK scope <command> app=<app_id> community=<community_id>` to stderr, so a test reads exactly
 * which files a site upload would send and which app/community a kb verb asked about:
 *   site upload — get_site_build_config, get_site_deploy_token
 *   kb verbs    — list_knowledge_bases (General registered), kb_list_file_ids (empty KB),
 *                 get_kb_rag_status (0 vectors)
 *   kb create   — init_git_mode_kb, answered by CLI_MOCK_INIT_KB: `created` (created: true),
 *                 `exists` (created: false), `app-not-found` (404 APP_NOT_FOUND) or `denied`
 *                 (403 PERMISSION_DENIED); unset, it is refused like any unexpected command.
 *                 Its params are printed as `MOCK params init_git_mode_kb <json>`.
 *   site upload, confirmed — with CLI_MOCK_CONFIRM set to the JSON of a confirm_site_deploy
 *                 `message`, get_site_deploy_token mints a signed URL per file (https://mock.invalid/put/…),
 *                 every PUT to mock.invalid answers 200 (no bytes leave the process), and
 *                 confirm_site_deploy answers that message — so a test drives the whole upload to
 *                 its receipt. CLI_MOCK_CONFIRM=lost makes confirm throw (HTTP 504) and get_site_manifest
 *                 serve this upload's token: the lost-response read-back path. Unset, the token has no
 *                 signed URLs and confirm is refused.
 *   referral create — generate_referral_code, answered by CLI_MOCK_REFERRAL: `created` (a new share
 *                 link, `<page>?ref=shr_mock`), `existing` (created: false), `no-share-url` (share_url null)
 *                 or `off-domain` (400 PROMOTION_TARGET_HOST). Its params are printed as
 *                 `MOCK params generate_referral_code <json>`.
 *   app sync-assets — sync_app_assets, answered by CLI_MOCK_SYNC_ASSETS: `ok` (every asset updated;
 *                 system_instructions lands in params.kb_name, or in the app's default KB `Corpus`
 *                 when none is sent, as the server resolves it), `kb-missing` (system_instructions
 *                 not updated, `KB '<name>' not found`) or `short` (no app_description result). Its params are printed as
 *                 `MOCK params sync_app_assets <json>` with the asset bodies replaced by their keys.
 *   app init, existing app — with CLI_MOCK_APP_INIT=adopt, get_product_context answers community
 *                 `mock-comm` and list_knowledge_bases answers the one KB `Corpus` (the shape
 *                 runAppInit reads); its params are printed as `MOCK params list_knowledge_bases <json>`.
 *   chat --apps — ask_multiple_apps, answered with CLI_MOCK_ASK_MULTI set; its `apps` param is
 *                 printed as `MOCK params ask_multiple_apps <json>`.
 *   any command — CLI_MOCK_ANSWERS, the JSON of { <command>: { message } | { error: { message, code,
 *                 status } } }: the named command answers that `message` (or throws that error), and its
 *                 params are printed as `MOCK params <command> <json>`.
 * Every other command is refused loudly (a test that reaches one is wrong) — get_product_context
 * included, so a kb verb that could not name the app's community from its repo fails the test.
 */
import { register } from 'node:module';

if (process.env.CLI_MOCK_CONFIRM) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith('https://mock.invalid/')) {
      process.stderr.write(`MOCK put ${String(url).slice('https://mock.invalid/put/'.length)}\n`);
      return new Response(null, { status: 200 });
    }
    return realFetch(url, init);
  };
}

const here = new URL('./', import.meta.url);

register('data:text/javascript,' + encodeURIComponent(`
  const STUB_AUTH = ${JSON.stringify(new URL('cli-mock-backend.mjs?stub=auth', here).href)};
  const STUB_API = ${JSON.stringify(new URL('cli-mock-backend.mjs?stub=api', here).href)};
  export async function resolve(specifier, context, next) {
    const fromCli = context.parentURL && context.parentURL.includes('/bin/descix.js');
    if (fromCli && specifier === '../lib/auth-guard.js') return { url: STUB_AUTH, shortCircuit: true };
    if (fromCli && specifier === '../lib/api-client.js') return { url: STUB_API, shortCircuit: true };
    return next(specifier, context);
  }
  export async function load(url, context, next) {
    if (url === STUB_AUTH) {
      return { format: 'module', shortCircuit: true, source: 'export async function requireAuth() { process.stderr.write("MOCK requireAuth\\\\n"); return { mock: true }; }\\nexport async function isAuthenticated() { return true; }' };
    }
    if (url === STUB_API) {
      const real = ${JSON.stringify(new URL('../../lib/api-client.js', here).href)};
      return { format: 'module', shortCircuit: true, source: [
        'import { DeSciXApiClient as Real } from ' + JSON.stringify(real) + ';',
        'export * from ' + JSON.stringify(real) + ';',
        'export class DeSciXApiClient extends Real {',
        '  async invoke(command, params = {}) {',
        '    process.stderr.write("MOCK invoke " + command + " " + JSON.stringify((params.files || []).map((f) => f.path)) + "\\\\n");',
        '    process.stderr.write("MOCK scope " + command + " app=" + params.app_id + " community=" + params.community_id + "\\\\n");',
        '    if (command === "get_site_build_config") return { status: "OK", message: { VITE_BASE_PATH: "/", VITE_GTM_ID: "" } };',
        '    if (command === "get_site_deploy_token") {',
        '      const signed_urls = process.env.CLI_MOCK_CONFIRM ? Object.fromEntries((params.files || []).map((f) => [f.path, "https://mock.invalid/put/" + f.path])) : {};',
        '      return { status: "OK", message: { signed_urls, upload_headers: {}, existing_manifest: null, token_id: "t", site_url: "https://mock.invalid/" } };',
        '    }',
        '    if (command === "confirm_site_deploy" && process.env.CLI_MOCK_CONFIRM === "lost") throw new Error("HTTP 504");',
        '    if (command === "get_site_manifest" && process.env.CLI_MOCK_CONFIRM === "lost") return { status: "OK", message: { exists: true, manifest: { deploy: { token_id: "t", deployed_at: "2026-10-22T00:00:00.000Z" } } } };',
        '    if (command === "confirm_site_deploy" && process.env.CLI_MOCK_CONFIRM) return { status: "OK", message: JSON.parse(process.env.CLI_MOCK_CONFIRM) };',
        '    if (command === "sync_app_assets" && process.env.CLI_MOCK_SYNC_ASSETS) {',
        '      const mode = process.env.CLI_MOCK_SYNC_ASSETS;',
        '      process.stderr.write("MOCK params sync_app_assets " + JSON.stringify({ ...params, assets: Object.keys(params.assets || {}) }) + "\\\\n");',
        '      const kb = params.kb_name || "Corpus";',
        '      const results = {};',
        '      const a = params.assets || {};',
        '      if (a.system_instructions !== undefined) results.system_instructions = mode === "kb-missing" ? { updated: false, error: "KB " + String.fromCharCode(39) + kb + String.fromCharCode(39) + " not found" } : { updated: true, kb };',
        '      if (a.app_description !== undefined && mode !== "short") results.app_description = { updated: true };',
        '      if (a.icon_base64) results.icon = { updated: true, url: "gs://mock/icon.png" };',
        '      return { status: "OK", message: { status: "OK", results } };',
        '    }',
        '    if (command === "get_product_context" && process.env.CLI_MOCK_APP_INIT === "adopt") return { status: "OK", message: { community_id: "mock-comm" } };',
        '    if (command === "list_knowledge_bases" && process.env.CLI_MOCK_APP_INIT === "adopt") {',
        '      process.stderr.write("MOCK params list_knowledge_bases " + JSON.stringify(params) + "\\\\n");',
        '      return { status: "OK", message: { knowledge_bases: [{ name: "Corpus" }] } };',
        '    }',
        '    if (command === "ask_multiple_apps" && process.env.CLI_MOCK_ASK_MULTI) {',
        '      process.stderr.write("MOCK params ask_multiple_apps " + JSON.stringify(params.apps) + "\\\\n");',
        '      return { status: "OK", message: { response: "mock answer", apps_queried: params.apps.map((x) => x.app_id), sources: [] } };',
        '    }',
        '    if (command === "list_knowledge_bases") return { status: "OK", message: { knowledgebases: [{ knowledgebase_name: "General" }] } };',
        '    if (command === "kb_list_file_ids") return { status: "OK", message: { file_ids: [], unique_count: 0, total_chunks: 0 } };',
        '    if (command === "get_kb_rag_status") return { status: "OK", message: { vectorCount: 0 } };',
        '    if (command === "init_git_mode_kb" && process.env.CLI_MOCK_INIT_KB) {',
        '      const mode = process.env.CLI_MOCK_INIT_KB;',
        '      process.stderr.write("MOCK params init_git_mode_kb " + JSON.stringify(params) + "\\\\n");',
        '      const bag = { community_id: "mock-comm", app_id: params.app_id, kb_name: params.kb_name };',
        '      if (mode === "created") return { status: "OK", message: { created: true, ...bag, message: "KB initialized for Git Mode" } };',
        '      if (mode === "exists") return { status: "OK", message: { created: false, ...bag, message: "KB already exists" } };',
        '      if (mode === "app-not-found") throw Object.assign(new Error("Could not resolve community for " + params.app_id + ". Run bootstrap first."), { code: "APP_NOT_FOUND", status: 404 });',
        '      if (mode === "denied") throw Object.assign(new Error("init_git_mode_kb requires the app owner or an app/community/platform admin"), { code: "PERMISSION_DENIED", status: 403 });',
        '      throw new Error("cli-mock-backend: unknown CLI_MOCK_INIT_KB " + mode);',
        '    }',
        '    if (command === "generate_referral_code" && process.env.CLI_MOCK_REFERRAL) {',
        '      const mode = process.env.CLI_MOCK_REFERRAL;',
        '      process.stderr.write("MOCK params generate_referral_code " + JSON.stringify(params) + "\\\\n");',
        '      const page = String(params.target_identifier).split("?")[0];',
        '      const bag = { custom_id: "shr_mock", share_url: page + "?ref=shr_mock", target_type: params.target_type, target_identifier: page, channel: params.channel, status: "OK" };',
        '      if (mode === "created") return { status: "OK", message: { ...bag, created: true } };',
        '      if (mode === "existing") return { status: "OK", message: { ...bag, created: false } };',
        '      if (mode === "no-share-url") return { status: "OK", message: { ...bag, created: true, share_url: null } };',
        '      if (mode === "off-domain") throw Object.assign(new Error("PROMOTION_TARGET_HOST: a WEB_PAGE target must be on descix.net or a subdomain of it (got example.com)."), { code: "PROMOTION_TARGET_HOST", status: 400 });',
        '      throw new Error("cli-mock-backend: unknown CLI_MOCK_REFERRAL " + mode);',
        '    }',
        '    if (process.env.CLI_MOCK_ANSWERS) {',
        '      const answers = JSON.parse(process.env.CLI_MOCK_ANSWERS);',
        '      if (Object.prototype.hasOwnProperty.call(answers, command)) {',
        '        process.stderr.write("MOCK params " + command + " " + JSON.stringify(params) + "\\\\n");',
        '        const a = answers[command];',
        '        if (a.error) throw Object.assign(new Error(a.error.message), { code: a.error.code, status: a.error.status });',
        '        return { status: "OK", message: a.message };',
        '      }',
        '    }',
        '    throw new Error("cli-mock-backend: unexpected command " + command);',
        '  }',
        '}',
        'export default DeSciXApiClient;',
      ].join("\\n") };
    }
    return next(url, context);
  }
`));
