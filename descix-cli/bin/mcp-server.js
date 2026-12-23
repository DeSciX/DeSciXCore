#!/usr/bin/env node

/**
 * DeSciX MCP Server
 *
 * Thin HTTP relay: curated app-dev tools inline, all calls dispatch
 * to backend via DeSciXApiClient (POST /apifront/).
 *
 * descix_doctor is handled locally (no backend call needed).
 *
 * Uses official @modelcontextprotocol/sdk with stdio transport.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { WorkspaceConfig } from '../lib/workspace-config.js';
import { DeSciXApiClient } from '../lib/api-client.js';
import { WalletFileManager } from '../lib/wallet-file.js';
import { getCredentialBlock, loginCommandFor } from '../lib/wallet-environment.js';
import { CLI_VERSION } from '../lib/cli-version.js';
import { checkDevCert } from '@descix/app-sdk/dev';
import { resolveGatewayCertContext } from '../lib/dev-cert-resolver.js';
import { originStampFor, stampToolResult } from '../lib/mcp-origin-stamp.js';
import * as fs from 'fs/promises';
import * as path from 'path';
// the curated HTTP-valid core tools are the SINGLE SOURCE
// in @descix/platform-api/mcp-tools — shared with the Cloud HTTP MCP path (apiFront.js).
// This stdio server imports them and CONCATENATES its CLI-LOCAL diagnostics (descix_doctor,
// platform_health) which are NOT /apifront commands and are intentionally stdio-only.
// The previously hand-duplicated curated literal in this file is GONE.
import { toMcpToolList, NATIVE_MCP_TOOLS as SHARED_NATIVE_TOOLS, MCP_HANDSHAKE_INSTRUCTIONS, validateToolParams, toolAcceptsParam, VALIDATION_PHASE, isDiscoveryCoreTool } from '@descix/platform-api/mcp-tools';

// ---------------------------------------------------------------------------
// Tool definitions for the stdio MCP transport.
//
// CLI-LOCAL diagnostics (descix_doctor, platform_health) are defined here because they are
// LOCAL CLI operations, not /apifront commands — they must never be advertised over the HTTP
// path. Everything else comes from the shared SSOT (@descix/platform-api/mcp-tools), which is
// the same source the Cloud HTTP MCP path advertises. ONE curated list, two transports.
// ---------------------------------------------------------------------------

const CLI_LOCAL_TOOLS = [
  {
    name: 'descix_doctor',
    description:
      'Startup diagnostic: returns auth state, workspace context, active app/community, ' +
      'available MCP tools by category, and any mismatches between local config and platform. ' +
      'Call this FIRST when starting a new session to understand the environment.',
    inputSchema: {
      type: 'object',
      properties: {
        verify_remote: {
          type: 'boolean',
          description: 'Also verify app exists on the platform (requires network). Default: true',
        },
      },
    },
  },
  {
    name: 'platform_health',
    description:
      'Check platform health. Returns structured pass/fail JSON for core platform (Cloud) and ' +
      'an optional named microservice. The microservice is probed through the existing MCP proxy ' +
      'infrastructure — no direct HTTP or curl. If this command responds, Cloud is healthy.',
    inputSchema: {
      type: 'object',
      properties: {
        microservice: {
          type: 'string',
          description: 'Name of a registered microservice to check (e.g., "beast", "powch"). Omit to check core platform only.',
        },
      },
    },
  },
];

// Every tool this server can DESCRIBE: CLI-local diagnostics + the shared curated core. It seeds
// the schema-aware tools/call path below, and is NEVER advertised as a whole.
const TOOLS = [...CLI_LOCAL_TOOLS, ...toMcpToolList(SHARED_NATIVE_TOOLS)];

// What tools/list ADVERTISES when the backend cannot supply the caller's permission-filtered
// list — which is every UNAUTHENTICATED session, i.e. an outside developer's first contact.
// It is the ratified DISCOVERY-CORE floor (platform-api isDiscoveryCoreTool, the same floor the
// server serves a caller with no grant), never the whole static catalogue: advertising all of
// TOOLS showed 37 tools, 18 of them the internal coordination fabric's (measured 2026-09-19).
const FALLBACK_ADVERTISED_TOOLS = [
  ...CLI_LOCAL_TOOLS,
  ...toMcpToolList(SHARED_NATIVE_TOOLS.filter((t) => isDiscoveryCoreTool(t.name))),
];

// Live tool surface as last returned by tools/list (permission-filtered by the backend).
// Seeded with the static curated SSOT so the very first tools/call is schema-aware even if
// no tools/list preceded it. Consumed by tools/call for schema-aware context injection and
// local param pre-validation.
let knownTools = TOOLS;

// ---------------------------------------------------------------------------
// Server bootstrap
// ---------------------------------------------------------------------------

console.error('[MCP] Starting DeSciX MCP server...');

try {
  const workspaceRoot = process.cwd();
  console.error(`[MCP] Workspace root: ${workspaceRoot}`);

  // Load workspace config (optional — server works without it)
  let workspaceConfig = null;
  try {
    workspaceConfig = await WorkspaceConfig.load(workspaceRoot);
    console.error(`[MCP] Loaded config for community: ${workspaceConfig.primaryCommunity}`);
  } catch {
    console.error('[MCP] No workspace config found — using defaults');
  }

  // Create HTTP-only API client.
  //
  // serviceMode: true — THIS SERVER IS HEADLESS AND MUST DECLARE IT. Without it, a session
  // whose token has expired falls through api-client.js's refresh handling into the INTERACTIVE
  // device-login branch (:482-486): it logs to stdout and then `await`s `loginDevice`, opening a
  // browser and blocking — inside a JSON-RPC request, on a transport with no human attached. The
  // correct headless behaviour already existed one branch earlier at :474, which throws an error
  // naming the fix; this server simply never opted into it. Measured 2026-08-30: the branch is
  // reachable from here, and `serviceMode` was false because this construction site never set it.
  //
  // NO baseUrl HERE — and its absence is the fix, not an omission. This site used to pass
  // `baseUrl: workspaceConfig?.apiUrl || null`, reading the LEGACY top-level workspace key. That
  // is a second derivation of the origin, and worse than a preference: api-client.js:60 resolves
  // through the origin owner ONLY `if (!this.baseUrl)`, so supplying one here PREVENTED the owner
  // from ever running — no precedence, no DESCIX_API_URL, and no printed env line. Passing
  // nothing lets the one owner resolve and announce it. (Contract rev 9: ruled a defect against
  // I1 and folded into A1.)
  const apiClient = new DeSciXApiClient({
    projectRoot: workspaceRoot,
    serviceMode: true,
  });

  // Load wallet credentials. The login in a wallet belongs to ONE origin, so the origin is settled first (the one
  // owner resolves and announces it); the session, the OAuth chain and the user id are that origin's block.
  let walletInfo = null;
  let originSettled = true;
  try {
    await apiClient.ensureInitialized();
  } catch (e) {
    // A stdio server must start: a workspace file this CLI cannot read (a retired format) is reported on stderr here
    // and again, loudly, by every tool call that needs the origin (each one asks the same owner). No wallet is loaded
    // without an origin: a login belongs to one.
    originSettled = false;
    console.error(`[MCP] The API origin could not be settled at startup (${e.message}); tool calls that need it will report this.`);
  }
  const walletPath = originSettled ? await WalletFileManager.findWalletFile(workspaceRoot) : null;
  if (walletPath) {
    try {
      walletInfo = await WalletFileManager.loadWalletFile(walletPath);
    } catch (e) {
      // A corrupt wallet is its own cause, not an unsettled origin: said as such, and every tool call that needs a login fails with it.
      if (e.code !== 'WALLET_CORRUPT') throw e;
      console.error(`[MCP] ${e.message} Tools that need a login will fail until then.`);
    }
    if (walletInfo) {
      const block = getCredentialBlock(walletInfo, apiClient.baseUrl);
      console.error(`[MCP] ${block ? `Authenticated as: ${block.userId || 'unknown'}` : `No login for ${apiClient.baseUrl} in this wallet (${loginCommandFor(apiClient.baseUrl)})`}`);
      // The ONE mapping of a wallet file to credentials (session + OAuth chain + expiry), and the file the
      // renewal persists to: this headless server renews its session itself (it never opens a browser).
      apiClient.setCredentials(WalletFileManager.toCredentials(walletInfo, apiClient.baseUrl));
      apiClient.walletPath = walletPath;
    }
  } else if (originSettled) {
    console.error('[MCP] No wallet file — some tools may require authentication');
  }

  // Default context from workspace config — NO hardcoded fallbacks.
  // When workspace isn't configured, defaultContext stays null so tools
  // don't silently target the wrong app.
  const defaultContext = workspaceConfig?.defaultContext || null;

  // -------------------------------------------------------------------------
  // descix_doctor — local diagnostic (no backend call)
  // -------------------------------------------------------------------------

  async function runDoctor(args, originStamp) {
    const verifyRemote = args?.verify_remote !== false;
    const report = {
      auth: { connected: false },
      workspace: { configured: false },
      app_context: null,
      tools: {
        diagnostic: ['descix_doctor'],
        knowledge: ['ask_question_to_app', 'query_knowledge_base'],
        discovery: ['find_communities', 'list_apps_for_community', 'tell_me_how'],
      },
      warnings: [],
    };

    // Auth state
    if (walletInfo) {
      report.auth = {
        connected: true,
        user_id: getCredentialBlock(walletInfo, apiClient.baseUrl)?.userId || null,
        session_valid: WalletFileManager.hasValidSession(walletInfo, apiClient.baseUrl),
      };
    } else {
      report.warnings.push('Not authenticated. Run "DeSciX: Connect" or "descix login" to authenticate.');
    }

    // Workspace config — reload fresh so we pick up workspace.json created mid-session
    let freshConfig = null;
    let freshContext = null;
    try {
      freshConfig = await WorkspaceConfig.load(workspaceRoot || process.cwd());
      freshContext = freshConfig.defaultContext || null;
    } catch { /* no workspace.json present */ }

    if (freshConfig) {
      const platform = freshConfig.env?.platform || {};
      const products = freshConfig.env?.products || [];
      report.workspace = {
        configured: true,
        version: freshConfig.version || 'unknown',
        environment: freshConfig.env?.environment || 'unknown',
      };
      if (freshContext) {
        report.app_context = {
          app_id: freshContext.appId,
          community_id: freshContext.communityId,
          kb_id: freshContext.kbId,
          // ONE OWNER: `freshConfig.apiUrl` is a legacy top-level key WorkspaceConfig never
          // populates (the real value lives at `env.apiUrl`, read via `resolveOrigin()`) — the
          // `||` here was always falling through to `apiClient.baseUrl`. Read the resolved
          // origin stamp directly rather than keeping a dead alternative that looked like a
          // second source.
          api_url: originStamp?.origin ?? apiClient.baseUrl,
          local_apps: [
            platform.appId,
            ...products.map(p => p.appId),
          ].filter(Boolean),
        };
      }
    } else {
      report.workspace = { configured: false };
      report.setup_needed = true;
      report.next_steps = [
        'This project is not configured yet. Guide the user through setup:',
        '',
        '## Before asking questions, scan the repo',
        'List the working directory to detect existing content (docs/, src/, package.json, kb/, site/).',
        'Use findings to tailor your checkpoint questions.',
        '',
        '## Checkpoints (ask the user at each step)',
        '1. **Objective:** "Do you want to explore existing apps, or build something new?"',
        '2. **Community/App:** Use find_communities + list_apps_for_community, then ask: "Which community and app should this project target?"',
        '3. **Environment:** "Should this run against local dev backend (localhost:4000) or hosted API (descix.net)?"',
        '4. **Cloud Brain:** "Which knowledge bases should I always consult when helping you?"',
        '   Use the available_kbs field from this doctor report to show apps the user has access to.',
        '   Present each with its app_id and community.',
        '   User selects which ones to align to.',
        '   Write their selections to .descix/alignment.json:',
        '   { "version": "1.0", "apps": [{ "app_id": "...", "kb": "General", "role": "user\'s description" }],',
        '     "defaults": { "level": 3, "thinking": -1, "tokens": true } }',
        '   If user wants an app they don\'t have: guide them to join the community via find_communities.',
        '',
        '## Canonical setup commands (run in terminal)',
        '```',
        'descix whoami                              # confirm identity',
        'descix app list                            # see available apps',
        'descix init -c <community> -a <app> -p .   # create workspace.json',
        'descix app init -a <app> -c <community>    # register app on platform',
        '```',
        '',
        '## Important: use explicit flags',
        'Always use -c <community> -a <app> flags for all commands until workspace context is verified working.',
        '',
        '## Integrating existing content',
        'If the repo has existing content (HTML app, React app, SDK with docs):',
        '- Do NOT copy files into site/ or kb/. Integrate in place.',
        '- Existing HTML/JS: serve as-is, add DeSciXAppSDK.js for DeSciX integration.',
        '- React/Vite: wrap root in <AppShell appId="app_id"> from @descix/app-sdk/AppShell.',
        '- Existing docs: copy *.md to kb/General/ for sync pipeline. Keep originals as source of truth.',
        '',
        'DeSciX is like a virtual university: communities are departments, apps are courses/textbooks/services.',
      ];
    }

    // Check agent instruction files
    const checkRoot = freshConfig?.getWorkspaceRoot?.() || workspaceRoot || process.cwd();
    const agentFiles = ['CLAUDE.md', '.github/copilot-instructions.md', '.cursorrules', '.clinerules'];
    const foundFiles = [];
    for (const f of agentFiles) {
      try {
        await fs.access(path.join(checkRoot, f));
        foundFiles.push(f);
      } catch { /* not present */ }
    }
    report.agent_files = foundFiles.length > 0 ? foundFiles : null;
    if (!report.agent_files) {
      report.warnings.push('No agent instruction files found. Run "descix quickstart" to generate them.');
    }

    // Cloud brain alignment — read local alignment config
    const alignmentPath = path.join(checkRoot, '.descix', 'alignment.json');
    try {
      const raw = await fs.readFile(alignmentPath, 'utf-8');
      report.alignment = JSON.parse(raw);
    } catch {
      report.alignment = null;
    }

    // Detect Claude Code environment
    try {
      await fs.access(path.join(checkRoot, '.claude'));
      report.claude_code_detected = true;
    } catch {
      report.claude_code_detected = false;
    }

    // Discover available KBs when authenticated and alignment is needed
    if (walletInfo && (report.setup_needed || !report.alignment)) {
      try {
        const purchasesResult = await apiClient.invoke(
          'fetch_my_purchases',
          { product_type: 'APP' },
          { allowGuest: false }
        );
        const purchasedApps = purchasesResult?.message?.apps || [];
        const kbApps = purchasedApps.map(app => ({
          app_id: app.app_id || app.appId || app.id,
          community_id: app.community_id || app.communityId,
          name: app.name || app.app_id || app.appId || app.id,
        })).filter(a => a.app_id);
        report.available_kbs = kbApps;
      } catch {
        report.available_kbs = null;
      }
    }

    // Remote verification (if requested, authenticated, and workspace configured)
    if (verifyRemote && walletInfo && freshContext?.appId) {
      try {
        const apps = await apiClient.invoke('list_apps_for_community', {
          community_id: freshContext.communityId,
        });
        const appList = Array.isArray(apps) ? apps : (apps?.apps || apps?.products || []);
        const appIds = appList.map(a => a.app_id || a.appId || a.id).filter(Boolean);
        report.remote_apps = appIds;

        if (!appIds.includes(freshContext.appId)) {
          report.warnings.push(
            `Local app_id "${freshContext.appId}" not found on platform for community "${freshContext.communityId}". ` +
            `Available: ${appIds.join(', ') || 'none'}. Run "descix app init -a ${freshContext.appId}" to register it.`
          );
        }
      } catch (err) {
        report.warnings.push(`Could not verify remote state: ${err.message}`);
      }
    }

    // Dev certificate — the ONE owner (checkDevCert, shared with `descix
    // dev-certs`, `descix doctor` and the `descix serve` banner). An untrusted
    // cert is invisible from inside a WebAuthn ceremony: Chrome judges the
    // whole tab's TLS state and Powch only ever sees "User cancelled", so an
    // agent assisting a stuck developer needs this named explicitly, not
    // inferred from a login failure.
    try {
      const { certPath } = resolveGatewayCertContext(checkRoot);
      const certResult = checkDevCert({ certPath });
      report.dev_cert = { cert_path: certPath, ...certResult };
      if (certResult.status !== 'trusted') {
        report.warnings.push(
          'Dev certificate not trusted: passkey sign-in under descix serve will fail ' +
          '(Powch logs "User cancelled"; the console says "WebAuthn is not supported on sites ' +
          'with TLS certificate errors"). Ask the user to run exactly: descix dev-certs trust ' +
          '— then quit and reopen Chrome, and re-run descix dev-certs check.'
        );
      }
    } catch (err) {
      report.dev_cert = { status: 'unverifiable', detail: `Could not resolve dev cert: ${err.message}`, next: null };
    }

    // Suggest cloud brain alignment when workspace is configured but alignment is missing
    if (!report.alignment && report.workspace?.configured) {
      report.suggestions = report.suggestions || [];
      report.suggestions.push(
        'Cloud brain alignment not configured. Ask the user which knowledge bases to always consult. ' +
        'Write selections to .descix/alignment.json.'
      );
    }

    if (report.warnings.length === 0) {
      report.status = 'healthy';
    } else {
      report.status = 'warnings';
    }

    // The same origin stamp every other tool result carries (see mcp-origin-stamp.js) — doctor
    // is the diagnostic surface, so it states the fact explicitly rather than only via the
    // appended content block every tool gets.
    if (originStamp) {
      report.origin_stamp = originStamp;
    }

    return report;
  }

  // Create MCP server
  const server = new Server(
    { name: 'DeSciX MCP Server', version: CLI_VERSION },
    // the external-consumer operating manual rides the MCP
    // `initialize` result on BOTH transports. SSOT: @descix/platform-api/mcp-tools
    // handshake.js — do not hand-author a second copy here.
    { capabilities: { tools: {} }, instructions: MCP_HANDSHAKE_INSTRUCTIONS },
  );

  // tools/list — PERMISSION-FILTERED surface.
  //
  // The describe IS the permission gate. Rather than advertise a static curated list, the
  // stdio server asks the BACKEND's /mcp tools/list (authenticated with this operator's
  // credentials) so the advertised surface is filtered by the SAME server-side
  // checkCommandPermission gate as the HTTP transport — ONE filter, no parallel taxonomy.
  // `--admin` is simply the local operator's wallet carrying admin entitlements (cred-gated,
  // §9.1): a platform-admin wallet sees admin tools; a public wallet sees public-only.
  //
  // CLI-LOCAL diagnostics (descix_doctor, platform_health) are ALWAYS concatenated — they are
  // local CLI operations, never /apifront commands, so the backend never advertises them.
  //
  // Fallback: if the backend is unreachable, advertise the static curated SSOT core
  // (CLI_LOCAL_TOOLS + NATIVE_MCP_TOOLS) so the operator is never left with an empty toolbox.
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    try {
      const backendTools = await apiClient.mcpListTools();
      const tools = [...CLI_LOCAL_TOOLS, ...backendTools];
      // Remember the live, permission-filtered surface: tools/call uses it to decide which
      // workspace defaults a tool actually ACCEPTS, and to pre-validate params locally.
      knownTools = tools;
      console.error(`[MCP] tools/list — ${backendTools.length} permission-filtered backend tools + ${CLI_LOCAL_TOOLS.length} CLI-local = ${tools.length}`);
      return { tools };
    } catch (err) {
      console.error(`[MCP] tools/list — backend unreachable (${err.message}); advertising the discovery-core floor (${FALLBACK_ADVERTISED_TOOLS.length} tools)`);
      return { tools: FALLBACK_ADVERTISED_TOOLS };
    }
  });

  // tools/call — dispatch to backend via HTTP (except doctor which is local)
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    console.error(`[MCP] tools/call — ${name}`);

    // Resolve the origin stamp ONCE per call, from the one owner (api-client.js's own
    // resolution — the same baseUrl/originSource the CLI's `env:` line reports), and carry it
    // onto EVERY result this call returns, success or error. MEASURED 2026-09-17: two sessions
    // spent hours reading DEV through this connector while believing they were reading PROD
    // because no tool result said where it came from — see mcp-origin-stamp.js.
    let originStamp = null;
    let originStampError = null;
    try {
      await apiClient.ensureInitialized();
      originStamp = originStampFor(apiClient);
    } catch (err) {
      // The origin itself failed to resolve (e.g. a configured-but-invalid origin). There is
      // nothing valid to stamp — the error's own message already names the fix — so this call
      // fails loud below rather than stamping a guess.
      originStampError = err;
    }
    const withStamp = (result) => (originStamp ? stampToolResult(result, originStamp) : result);

    try {
      if (originStampError) {
        throw originStampError;
      }

      // descix_doctor is handled locally
      if (name === 'descix_doctor') {
        const report = await runDoctor(args, originStamp);
        return withStamp({
          content: [{ type: 'text', text: JSON.stringify(report, null, 2) }],
        });
      }

      // Merge default context for convenience (caller can override). Only auto-fill when the
      // workspace is configured — prevents silently targeting the wrong app/community.
      //
      // SCHEMA-AWARE injection. This block used to inject blindly into
      // EVERY tool, which had two failure modes: it pushed app_id into tools that declare no
      // app_id (find_communities), and it MANUFACTURED `kb_id: 'General'` — a param
      // ask_question_to_app does not accept — so the stdio path itself created the
      // silently-ignored parameter that this workstream exists to kill. A default is now only
      // filled in when the TARGET TOOL DECLARES that parameter. The hardcoded 'General'
      // fallback is DELETED (anti-pattern #7): when the workspace names no KB we send none and
      // let the server apply its own configured default.
      const params = { ...args };
      if (defaultContext) {
        const accepts = (p) => toolAcceptsParam(knownTools, name, p);
        if (!params.app_id && defaultContext.appId && accepts('app_id')) params.app_id = defaultContext.appId;
        if (!params.community_id && defaultContext.communityId && accepts('community_id')) params.community_id = defaultContext.communityId;
        if (!params.kb_id && defaultContext.kbId && accepts('kb_id')) params.kb_id = defaultContext.kbId;
        // The ask-family names the same concept knowledgebase_name; honor the workspace default
        // under the name the target tool actually publishes rather than under kb_id.
        if (!params.knowledgebase_name && defaultContext.kbId && accepts('knowledgebase_name')) {
          params.knowledgebase_name = defaultContext.kbId;
        }
      }

      // Fail loud LOCALLY on an unknown/missing param, before spending a round trip. The
      // backend re-validates at its own boundary — this is a fast mirror of the same SSOT
      // validator, never a second contract.
      //
      // PRE-INJECTION, measured: `args` is authored by the local MCP client and the only keys this
      // block adds are ones the TARGET TOOL DECLARES (toolAcceptsParam). Nothing platform-injected
      // has been written yet — apiFront's envelope/identity/context writes all happen server-side,
      // after apiClient.invoke leaves this process — so the strict view is the honest one and a
      // client-authored `_descix` is refused here, one round trip early.
      validateToolParams(knownTools, name, params, {
        surface: 'CLI stdio MCP tools/call',
        phase: VALIDATION_PHASE.PRE_INJECTION,
      });

      const result = await apiClient.invoke(name, params);
      return withStamp({
        content: [{
          type: 'text',
          text: typeof result === 'string' ? result : JSON.stringify(result, null, 2),
        }],
      });
    } catch (error) {
      console.error(`[MCP] Tool error: ${error.message}`);
      // when the backend attached structured error fields (code +
      // data — e.g. CREDITS_REQUIRED with its machine-readable purchasable action), ferry
      // them as JSON after the prose so an MCP client can render the action (balance
      // check via `get_credit_balance`, buy via `descix credits buy` / Powch's
      // create_checkout_session command) instead of parsing the message string.
      const structured = (error.code || error.data)
        ? `\n${JSON.stringify({ code: error.code, data: error.data }, null, 2)}`
        : '';
      return withStamp({
        content: [{ type: 'text', text: `Error: ${error.message}${structured}` }],
        isError: true,
      });
    }
  });

  // Connect stdio transport
  const transport = new StdioServerTransport();
  console.error('[MCP] Connecting stdio transport...');
  await server.connect(transport);
  console.error('[MCP] Server connected and running');
} catch (error) {
  console.error(`[MCP] Fatal error: ${error.message}`);
  console.error(error.stack);
  process.exit(1);
}
