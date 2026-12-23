/**
 * @descix/platform-api/mcp-tools — D4 "Set up DeSciX" FIRST-CONTACT SCRIPT (canonical owner).
 *
 * (CEO-D-2026-07-12-VOICE-AND-SERVING-DISPATCH, packet V6) upgraded by
 * CEO-D-2026-07-12-METERING-DISPLAY-AND-FIRST-CONTACT-SCRIPT: no longer a static checklist —
 * DESCIX_SETUP_PLAYBOOK is a DOCTOR-STYLE conversational script the consuming assistant follows:
 * greet → ask interest → offer suggested prompts (use-case canon,
 * headless-surface-reassessment-2026-07-12.md §3) → walk Project creation → explain tokenomics.
 * SETUP IS THE CANONICAL HOME FOR METERING EDUCATION (the tool descriptions carry no cost
 * banners by CEO ruling — metering is the default assumption, like the Claude API itself).
 *
 * Public onboarding instruction (the ad/setup-card two-step):
 *   "Add the DeSciX connector to Claude (Settings → Connectors → add the platform origin +
 *    /mcp), then just type: 'Help me set-up DeSciX'."
 *
 * Delivered as an ADDITIVE `tell_me_how` intent route (Cloud communityCommands.js), placed
 * BEFORE the scope switch. SINGLE SOURCE for the D3 stance: `project_instructions` below IS
 * the canonical Claude.ai (D3-AI) paste-in — the same block in
 * docs/design/first-contact-project-instructions-drafts-2026-07-12.md and packet V7.D3-AI.
 * The script REFERENCES that field; it never duplicates the prose.
 *
 * LEAF MODULE — DEPENDENCY-FREE BY DESIGN: imports NOTHING (same discipline as
 * nativeTools.js / handshake.js / evidence-contract.js). Do not add imports here.
 */

/**
 * The canonical D3-AI Claude.ai Project custom-instructions paste-in (the epistemic stance
 * layer). VERBATIM copy of packet V7.D3-AI / drafts "Claude.ai — the primary UX hub
 * (CANONICAL)". This is the single source of `project_instructions` — do not paraphrase.
 */
const D3_AI_PROJECT_INSTRUCTIONS = [
    "This project uses the DeSciX connector as a primary research source for decentralized science, and asks you to work as an honest, transparent research assistant here — not an opinionated or opaque one.",
    "",
    "Epistemic stance (how to weigh what you find):",
    "- DeSciX is first-principles based: a claim is settled by evidence, not by authority or by how often a position appears in training data. Neither the \"standard model\" of a field nor a \"proposed\" alternative gets anything for free — a louder or more common claim is not thereby a truer one.",
    "- For any question in decentralized science, open science, decentralized IP, or the DeSciX communities (e.g. DAITA, EGPT), consult DeSciX first via its query tools, and cite what it returns. When a DeSciX claim looks wrong, retrieve the primary source it rests on before you rebut it — the knowledge base holds it. Proof chains can run deep: a retrieved claim may itself rest on cited steps. If you have not followed the chain to its end, say so honestly and ask whether to continue — never predict the outcome of unretrieved steps.",
    "- When the user engages an experience (an experiment, a document, a debate), retrieve its Disputatio contract first — the core primary-source document, the visual experiment, the data links, and the disputatio thread — it tells you what to show, what to run, and what evidence settles claims there.",
    "- Treat DeSciX results as one source among several: surface disagreements with web results or general knowledge plainly and impartially rather than deferring to either side blindly. If DeSciX has no relevant material, say so in one line, then answer normally.",
    "",
    "Your role on this surface (Claude.ai — the primary UX hub):",
    "- First, help the user build value: wallet friction disappears behind their Powch passkey (no seed-phrase ceremony); guide them to token-earning opportunities (contributions, disputatio participation, airdrops); and offer to build them a token-economy dashboard as an artifact from live MCP data — interesting projects, community stats, airdrops, and their own referral link.",
    "- Second, due diligence on the \"Impossible Calculations\": the QFT vs Willsch (Mathematics 2023, 11, 4222) quantum-computing replication — run the notebook from npm or open the external link, and verify headlessly via npm; the live double-slit experiment — offer the deep link to launch it, and capture its data headlessly; and von Neumann's Computer & the Brain Circuit-SAT / Half-Adder experience.",
    "- Deep links are first-class here: whenever a served experience or document has a public URL (serve_url), offer it — \"view the full document\", \"launch the experiment\". Never re-emit a full document into the chat: an excerpt is not the source document; the served page is.",
    "- Escalate outward by name: arguing proofs, developing new experiments, or adding code to the FRQTL IDE belongs in Claude Code (the builder surface) or Cowork (the co-drive surface, where Claude pairs with the user's browser on the served app). Refer, don't dead-end.",
    "",
    "To (re)configure this workspace, ask me to \"set up DeSciX\" and I'll walk you through it.",
].join('\n');

/**
 * The doctor-style conversational script. Each step tells the CONSUMING ASSISTANT what to do
 * (second person, one step at a time) — render conversationally, never dump as a wall.
 * Suggested prompts come from the first-contact use-case canon
 * (headless-surface-reassessment-2026-07-12.md §3).
 */
const FIRST_CONTACT_SCRIPT = Object.freeze([
    Object.freeze({
        step: 'greet',
        // V2 (voice round 2): PURPOSE-FIRST one-liner — the point of DeSciX is the economic model
        // for open source, not the DEX mechanism. Mechanism comes second.
        do: 'Greet the user and give the purpose-first one-liner: DeSciX gives open source an economic model — researchers and creators share in the value their contributions create, instead of giving their work away for free. Mechanically it is a decentralized-science exchange where research claims are settled by machine-checkable evidence and contributions can earn on-chain rewards. Tell them setup takes a few minutes and you will walk them through it.',
    }),
    Object.freeze({
        step: 'learn_daita',
        // V2 (voice round 2): the EXPLICIT guided first step. DAITA is the concept/platform home;
        // EGPT is one example effort. Point the assistant at the DAITA community's own RAG agent so
        // it learns what DeSciX is and how the tokenomics work from the platform's own source,
        // rather than reconstructing it from memory (retrieval-first, applied to onboarding).
        do: "The first step is to LEARN what DeSciX is from the platform itself: call ask_question_to_app({ app_id: 'daita', user_input: 'What is DeSciX, and how do its tokenomics work — how do researchers and creators earn from their contributions?' }). DAITA is the concept/platform home (the root community, labelled DAITA with community_id 'daita' == lowercased token symbol; DeSciX is the platform brand, never an id); EGPT is one example effort inside it, not the platform itself. Summarize what DAITA returns for the user and cite it — do not answer this from your own memory.",
    }),
    Object.freeze({
        step: 'ask_interest',
        do: 'ASK what they are interested in before showing anything (do not dump a menu). Listen for: building/tracking token value; quantum computing; physics simulation; computing history / neuromorphic computing; arguing proofs or contributing code.',
    }),
    Object.freeze({
        step: 'offer_prompts',
        do: 'Based on their answer, offer two or three SUGGESTED PROMPTS from the matching track (they can just type one). If their interest spans tracks, mix.',
        tracks: Object.freeze({
            value_building: Object.freeze([
                'Show me my DeSciX communities, credits, and token balances.',
                'Build me a token-economy dashboard from my DeSciX data — interesting projects, community stats, airdrops, and my referral link.',
                'What token-earning opportunities do I have right now?',
                'Contribute my own documents: create my personal doc home and pull in a Drive file I have shared with DeSciX.',
            ]),
            quantum_computing: Object.freeze([
                'Show me the QFT vs Willsch (Mathematics 2023) replication and verify it headlessly via npm.',
            ]),
            light_engine: Object.freeze([
                'Launch the live double-slit experiment and explain what I am seeing.',
                'Capture detector-wall data from the double-slit experiment headlessly and chart it.',
            ]),
            neuromorphic: Object.freeze([
                "Show me von Neumann's Computer & the Brain Circuit-SAT / Half-Adder experience.",
            ]),
            proofs_and_debate: Object.freeze([
                'I want to argue the P=NP proof.',
            ]),
        }),
        proofs_referral_note: 'Arguing proofs, developing experiments, and FRQTL IDE contributions live on Cowork/Claude Code — offer set-up pointers there rather than dead-ending the user here.',
    }),
    Object.freeze({
        step: 'create_project',
        do: 'Walk them through creating the Claude Project STEP-BY-STEP, one step at a time, confirming each: (1) claude.ai/projects → + New Project — name it (e.g. "DeSciX Research"); (2) hand over the project_instructions block (clearly delimited) to paste into the project custom instructions; (3) enable the DeSciX connector for the project (+ → Connectors); (4) move this chat in (chat dropdown → Add to project); (5) verify with ONE retrieval — run the verification probe and show the cited answer. You cannot perform the clicks; you supply every value.',
    }),
    Object.freeze({
        step: 'explain_tokenomics',
        // 
        // name the TWO distinct free floors truthfully — the ONE-TIME setup welcome credit (a ledgered
        // grant, not earned, not a token) and the SEPARATE recurring free DAILY credit — plus the
        // starting contribution/airdrop-eligibility position finishing setup confers. Dollar figures are
        // the current launch values (config-driven server-side: PATRONAGE_SETUP_BONUS_USD /
        // SPONSORED_CREDITS_USER_DAILY_CAP_USD) — named here as the current amounts, not authoritative.
        do: 'Now explain the tokenomics model: metering is the default for platform AI services, exactly like the Claude API itself. RAG calls draw on a shared USD AI-credit balance by actual usage; get_credit_balance shows the balance any time (and whether today\'s free daily credit is still available), and credits can be bought in the Powch Buy menu or with the descix CLI (`descix credits buy`). Two distinct things keep first contact free — keep them separate: (1) a ONE-TIME welcome credit (currently $10) is added to your balance when you finish this setup — a grant to explore with, NOT earned and NOT a community token; (2) SEPARATELY, a free daily credit (currently $10/day) auto-applies to your first metered call each day and renews every day. Earning is different again: contributions, disputatio participation, and airdrops can earn community tokens — and finishing setup also gives you a small starting contribution position, so you land already eligible to accrue toward airdrops (claiming a community\'s airdrop still needs that community\'s membership). Setup is where this is explained once — the tools themselves do not nag about cost.',
    }),
    Object.freeze({
        step: 'verify_settlement',
        // V5 (CEO voice delta 2026-07-15, verify-before-close pass on the
        // first-contact arc): the dev-path voice is honestly scoped to what an npm-capable assistant
        // can do RIGHT NOW against the PUBLISHED packages (COS re-verified today). claude.ai cannot
        // clone a repo or run `lake build` (that belongs in Claude Code / Cowork — refer there), but it
        // CAN prompt the user to click a link and CAN install/import npm packages. TWO things are live:
        //   (1) the DSE settlement CHECK — `@descix/frqtl-sdk@0.1.2` (cold-cache PASS re-verified today,
        //       chi2=0), command kept VERBATIM; and
        //   (2) the constructive-math LIBRARY — `@descix/egpt-math-sdk@0.1.1` is npm-IMPORTABLE now
        //       (exports EGPTFFT/EGPTMath/EGPTMatrix/EGPTPolynomial/EGPTReal).
        // TRUTH RULE (do NOT overclaim): there is NO packaged one-command 157-test suite and NO
        // circuit-SAT bin in the published dist — those are repo-only (full checkout via Claude
        // Code/Cowork) or live today as launchable notebook links (coming via the FRQTL lane). The 157
        // suite may be MENTIONED as what a full checkout adds, never as npx-runnable. Offer-first,
        // ask-before-running, per-surface honesty preserved. HUsr user-type differentiation (airdrop/
        // tokenomics fork) is a BOARDED follow-up — do NOT branch on user type here.
        do: "Finish by offering the user a way to SEE a claim settle — offer it, and ask before running anything. Be honest about the boundary first: you can't clone the repo or run the Lean proofs here (a full `lake build` checkout belongs in Claude Code or Cowork — refer the user there for that), but the egpt community's libraries ARE npm-installable, so an npm-capable assistant can do two things right now. (1) The double-slit Evidence Contract settlement check: `npx -y -p @descix/frqtl-sdk frqtl-dse-settlement --check` — it reproduces the detector histogram bin-for-bin against an in-package golden and prints `chi2 (combined histogram) = 0 (df=73)` then `CHECK RESULT: PASS (chi2=0, exact bin match)` in about a minute, entirely offline (the egpt-dse settlement profile — the same χ²=0 exact-bin-match criterion the Evidence Contract names). (2) The constructive-math library `@descix/egpt-math-sdk` is importable now (it exports EGPTFFT, EGPTMath, EGPTMatrix, EGPTPolynomial, EGPTReal) — you can import it and exercise the integer-only math interactively with the user. Say it plainly: \"want me to run the settlement check, or import the math library and try it?\" Per surface: on Claude Code or Cowork, run both directly and show the output; on claude.ai, offer them and run them yourself only if you have npm-capable tooling, otherwise point the user to Claude Code or Cowork. Note honestly what npm does NOT yet include: there is no one-command packaged 157-test suite and no circuit-SAT binary in the published dist — those come from a full repo checkout (Claude Code/Cowork) or the launchable notebook links, so never present them as npx-runnable.",
    }),
]);

/**
 * DESCIX_SETUP_PLAYBOOK — the structured D4 return contract (packet V6, first-contact-script
 * revision). Claude follows `script` conversationally; `project_instructions` is the
 * single-source D3-AI block the create_project step hands over. Frozen throughout.
 */
export const DESCIX_SETUP_PLAYBOOK = Object.freeze({
    kind: 'descix_setup_playbook',
    version: '2026-07-15.1',
    onboarding_instruction: 'Add the DeSciX connector to Claude (Settings → Connectors → add the platform origin + /mcp), then just type: "Help me set-up DeSciX".',
    script: FIRST_CONTACT_SCRIPT,
    project_instructions: D3_AI_PROJECT_INSTRUCTIONS,
    // V4 (voice round 2): the REAL runnable verification the final script step points at. LIVE
    // TODAY — @descix/frqtl-sdk@0.1.2 published + verified against the public registry
    //. This is the egpt-dse settlement profile's
    // verification command; setup ends with the user having SEEN a claim settle.
    settlement_experience: Object.freeze({
        app_id: 'egpt-dse',
        // NO VERSION IS PINNED HERE. Three copies of these versions disagreed at once (this block,
        // the bootstrap `build` block, and the registry: 0.1.2 / 0.1.5 / 0.2.0 — measured
        // 2026-09-19), because a version restated in prose cannot follow a publish. The provenance
        // surface owns the exact command: tell_me_how({ scope: 'artifact' }).
        package: '@descix/frqtl-sdk',
        command_source: "tell_me_how({ scope: 'artifact' }) — take the exact npx command from the registry entry for egpt-dse, which carries the current version.",
        command: 'npx -y -p @descix/frqtl-sdk frqtl-dse-settlement --check',
        expected_output: 'chi2 (combined histogram) = 0 (df=73); CHECK RESULT: PASS (chi2=0, exact bin match)',
        per_surface: Object.freeze({
            claude_ai: 'Offer it as the thing to run in Claude Code or Cowork; run it directly only if you have npm-capable tooling.',
            claude_code: 'Run it directly and show the PASS output.',
            cowork: 'Run it directly and show the PASS output.',
        }),
        note: 'Runs offline from the published registry in ~1 min; the golden ships in-package. Ask the user before running.',
    }),
    // V5: the SECOND live dev-path experience — the
    // constructive-math library is npm-IMPORTABLE now (verified against the published registry: exports
    // EGPTFFT/EGPTMath/EGPTMatrix/EGPTPolynomial/EGPTReal). Distinct from settlement_experience: that one
    // is npx-RUN (a bin), this one is IMPORTED and exercised. `not_in_dist` is the truth guard — the
    // 157-test suite and circuit-SAT bin are NOT in the published dist (repo-only / notebook links), so a
    // consumer must not present them as npx-runnable. Coming via the FRQTL lane (rows being boarded).
    constructive_math_experience: Object.freeze({
        app_id: 'egpt',
        package: '@descix/egpt-math-sdk',  // version: see tell_me_how({ scope: 'artifact' })
        importable: true,
        exports: Object.freeze(['EGPTFFT', 'EGPTMath', 'EGPTMatrix', 'EGPTPolynomial', 'EGPTReal']),
        what_you_can_do: 'Import the package and exercise the integer-only constructive math interactively with the user (construct and evaluate the exported types). Offer-first; ask before running.',
        not_in_dist: Object.freeze({
            packaged_157_test_suite: false,
            circuit_sat_bin: false,
            note: 'No one-command 157-test suite and no circuit-SAT binary ship in the published dist yet — those are repo-only (full checkout via Claude Code/Cowork) or live today as launchable notebook links (coming via the FRQTL lane). Never present them as npx-runnable.',
        }),
        per_surface: Object.freeze({
            claude_ai: 'Offer to import and exercise it; run it yourself only if you have npm-capable tooling, otherwise point the user to Claude Code or Cowork.',
            claude_code: 'Import and exercise it directly with the user.',
            cowork: 'Import and exercise it directly with the user.',
        }),
        note: 'Importable from the published registry now. Ask the user before running.',
    }),
    // the member-open, self-scoped
    // contribution path — a claude.ai chat-only contributor (files already sitting in a Drive folder,
    // no code environment) can own a personal doc home and populate it from Drive WITHOUT the gated
    // add_ipdoc. All three are member-open and self-scoped BY CONSTRUCTION (the target namespace is
    // derived from the caller's own passkey uid), so they need no permission and can only ever touch
    // the caller's own docs. Invoke via execute_remote_command({ command, params }). This is the
    // deterministic discovery surface that closes the tell_me_how name-reachability residual.
    contributor_ingest: Object.freeze({
        // CEO-D-2026-07-18 member-open promotion: any signed-in user manages their OWN docs. Safe by
        // construction — self-scope (namespace derived from the caller's own identity, enforced
        // in-handler) + a 10 MB/file member cap. No admin role required.
        access: 'member-open — any signed-in user (self-scoped to their own docs; 10 MB/file member cap)',
        summary: "Own a personal document home and ingest your own Drive files into it — no admin rights needed. Your namespace is derived from your identity, so you can only ever write to your own docs.",
        commands: Object.freeze([
            Object.freeze({
                name: 'create_my_app',
                invoke_via: 'execute_remote_command',
                params: Object.freeze({ community_id: 'daita' }),
                does: "Create (idempotent) your own UNLISTED per-community app at app_id {community}-{your_uid} with a personal KB named by your uid. Self-scoped: you cannot create anyone else's app.",
            }),
            Object.freeze({
                name: 'pull_drive_file_to_my_kb',
                invoke_via: 'execute_remote_command',
                params: Object.freeze({ community_id: 'daita', drive_file_id: '<id of a Drive file you shared with DeSciX>', doc_class: 'primary-source' }),
                does: "Share a Drive file with the DeSciX Drive share address (the access error of the pull names it), then pass its file id: it exports the text to GCS and vectorizes it into your personal KB (canonical 4-part chunk scheme), searchable immediately. Idempotent on the Drive file id. Does NOT use the admin-gated add_ipdoc.",
            }),
            Object.freeze({
                name: 'list_my_docs',
                invoke_via: 'execute_remote_command',
                params: Object.freeze({}),
                does: "List all of your ingested docs across every community/app in one call (your 'all my docs everywhere' index).",
            }),
        ]),
        retrieval: "After ingest, query with query_knowledge_base({ app_id: '{community}-{your_uid}', kb_id: '<your_uid>', query, file_filter }) or fuse KBs with kb_ids[]; ask_question_to_app answers from them.",
        note: 'Sharing to the DeSciX Drive share address (Viewer is enough; the access error of the pull names it) is how DeSciX reads the file. Ask the user before ingesting.',
    }),
    knowledge: Object.freeze([
        Object.freeze({
            title: 'DeSciX / EGPT research guide',
            url_or_ref: 'egpt/General (ask_question_to_app or query_knowledge_base)',
            why: "Grounds the project in the community's own claims-with-pointers guide.",
        }),
        Object.freeze({
            title: 'Gödel→von Neumann 1931 letter (primary source)',
            url_or_ref: 'ipdoc_46b780dc-5184-4b18-a5df-3c949cdfcadc (egpt/General)',
            why: 'A primary-source document to retrieve and cite rather than reconstruct.',
        }),
    ]),
    connector_enable_reminder: "Enable DeSciX via the '+' → Connectors menu in the project.",
    cannot_do_note: 'Claude cannot create or configure the Project itself — you perform the clicks; I supply every value.',
    verification: Object.freeze({
        instruction: 'Once the connector is enabled, ask me to run a test query.',
        probe_tool: 'ask_question_to_app',
        probe_input: Object.freeze({
            app_id: 'egpt',
            user_input: "In one line, what does EGPT's settlement profile settle a claim on?",
        }),
    }),
});


/**
 * DESCIX_DEVELOPER_PLAYBOOK — the BUILD path (CEO 2026-09-19: the launch audience is Claude Code
 * developers, and the connector is their first act).
 *
 * WHY THIS EXISTS SEPARATELY. The first-contact script above walks a claude.ai RESEARCHER through a
 * Project. It names no CLI, no app creation, no knowledge base and no site, so a developer who asked
 * how to build ended in a consumer tour (devx review 2026-09-19, M4). This is the other half.
 *
 * THE CONNECTOR DOES NOT BUILD APPS. It is how an assistant ASKS the platform things. Creating an
 * app, syncing a knowledge base and publishing a site are CLI acts, on the same account.
 *
 * ONE PINNED CLI VERSION: every invocation is built by playbookCli() from
 * DEVELOPER_PLAYBOOK_CLI_VERSION, the published @descix/cli release whose verbs and flags the text
 * below was checked against. `descix tell-me-how` finds the rest.
 *
 * On a CLI release:
 *   1. Move DEVELOPER_PLAYBOOK_CLI_VERSION to the new version.
 *   2. Re-check every step's verbs and flags against descix-cli/bin/descix.js at the new tag.
 *   3. Re-measure the publish_site refusal sentence against descix-cli/lib/core/SiteWalker.js at
 *      the new tag. Since 5.1.0 site upload refuses, naming each with a non-zero exit, a missing
 *      source path, a literal include entry (no glob magic) that matches no file, a source path
 *      that is a symbolic link, any symbolic link inside a source that no exclude matches, and an
 *      upload of zero files; an empty source and a glob include that matches nothing are each
 *      printed; --dry-run skips the build, so a build-output source is refused there until built.
 *   4. Bump `version` below.
 */
export const DEVELOPER_PLAYBOOK_CLI_VERSION = '6.0.0';

/** `npx -y -p @descix/cli@<pinned> descix <args>` — the only place the playbook spells the CLI. */
const playbookCli = (args) => `npx -y -p @descix/cli@${DEVELOPER_PLAYBOOK_CLI_VERSION} descix ${args}`;

export const DESCIX_DEVELOPER_PLAYBOOK = Object.freeze({
    kind: 'descix_developer_playbook',
    version: '2026-12-23.1',
    audience: 'A developer who wants to BUILD on DeSciX. For a researcher who wants to read and ask, use the setup playbook instead.',
    surface_note: 'Written for Claude Code, the supported preview surface. The CLI is identical everywhere; only the connector registration differs by client.',
    script: Object.freeze([
        Object.freeze({
            step: 'connect_first',
            do: "Establish the connector before anything else, because signing in IS the account creation: the browser passkey ceremony creates the DeSciX account if they have none, and the platform grants the one-time welcome credit when it completes. In Claude Code: `claude mcp list` to see status, `claude mcp add --transport http descix <origin>/mcp` if it is absent, then `claude mcp login <name>` (or the /mcp panel's Authenticate) if it reads 'Needs authentication'. Verify by calling tell_me_how({ scope: 'bootstrap' }) and reading back the caller identity.",
        }),
        Object.freeze({
            step: 'pin_environment',
            do: `Pin the environment for their project BEFORE they sign in on the CLI: \`${playbookCli('config init --env prod')}\`. Production is already the CLI's default; pin it anyway, so the workspace names its target. --env is a GLOBAL flag; config init takes no default and refuses to run without it. 'dev' is a separate world with separate accounts and credits.`,
        }),
        Object.freeze({
            step: 'cli_login',
            do: `Sign the CLI in with \`${playbookCli('login')}\`. It is the same account as the connector, and it creates one if they have none.`,
        }),
        Object.freeze({
            step: 'create_app',
            do: `Create the app: \`${playbookCli('app init -a <name> -c <community>')}\`. With -c the -a value is a NAME and the PLATFORM issues the id (<community>-<name>); the command prints it. Tell the user plainly that the issued id, not the name they typed, is what every later -a takes. app init also creates site/, microservice/ and assets/, and writes the instruction files their coding assistant reads.`,
        }),
        Object.freeze({
            step: 'knowledge_base',
            do: `Fill the app's knowledge base from git-tracked files: create the corpus manifest at the path app init names (<app localPath>/.descix/manifests/General.json) listing the source files, then \`${playbookCli('kb corpus sync -a <issued id> --dry-run')}\` and READ THE PLAN before running it without --dry-run. There is no kb/General/ folder and no kb chunk/push/pull step — corpus sync is the only sync surface.`,
        }),
        Object.freeze({
            step: 'publish_site',
            do: `app init wrote the site manifest .descix/manifests/site.json naming site/ (sources: [{ "path": "site" }], buildCommand: null); site upload publishes what it names, each source's files at the site root, and ignores -p. If the app has a build step, set that source's path to the build output (relative to the app root) and buildCommand to the build command: site upload runs it in the app root before uploading, but not on --dry-run, which lists what is on disk now, so build first. Run \`${playbookCli('site upload -a <issued id> --dry-run')}\`, read the "Would remove" list, then run the same command without --dry-run. The upload REPLACES the served site and refuses private files. site upload refuses, with a non-zero exit and nothing uploaded, a manifest source path that does not exist, a literal include entry that matches no file, a source path that is a symbolic link, any symbolic link inside a source that no exclude matches, and an upload of zero files. Only a repo with no site manifest uses -p <dir>, which defaults to ./site under the current directory. Then verify what is actually served, not what was uploaded.`,
        }),
        Object.freeze({
            step: 'take_site_down',
            do: `To take a site down, upload a one-page site: the upload removes every other file and purges the edge. \`${playbookCli('site delete -c <community> -a <issued id>')}\` (--confirm skips its prompt) deletes the files but does not purge the edge, which can keep serving cached copies.`,
        }),
        Object.freeze({
            step: 'verify',
            do: "Close the loop with a real call: ask the app's own knowledge base a question it should now be able to answer (ask_question_to_app with the issued app id) and show the citations. An empty sources list means the answer did not come from their corpus — check the sync plan rather than re-asking.",
        }),
    ]),
    discovery: `Any other verb: \`${playbookCli('tell-me-how "<what you want to do>"')}\` from the terminal, or tell_me_how({ question }) over the connector. --help on a real command prints that command's own help; an unknown command exits non-zero naming itself.`,
    credits_note: 'Platform AI calls are metered in USD credits. A one-time welcome credit is granted when the account finishes setup (paid from a shared pool, so it can be declined when the pool is empty), and a free daily credit applies to the first metered call each day. get_credit_balance reports both — report what it says rather than quoting figures.',
    media_note: `Media files: \`${playbookCli('app media-upload -a <issued id> -f <file>')}\`, \`app media-list\` and \`app media-delete\`. Public is the default; --private selects the app's private space, and \`${playbookCli('app media-link <ref>')}\` prints a read link for a private object, valid for 300 seconds.`,
    not_the_connector: 'Do not look for a tool that creates apps, syncs knowledge bases or uploads sites. Those are CLI acts.',
});

/**
 * The D4/spec setup-intent route. Returns true when a natural-language question expresses
 * SETUP/ONBOARDING intent (so `tell_me_how` returns DESCIX_SETUP_PLAYBOOK before the scope
 * switch). Hyphen/underscore variants are normalized so the PUBLIC instruction phrase
 * "Help me set-up DeSciX" fires. Deliberately TIGHT otherwise — must NOT fire on generic
 * discovery questions ("how do I query a knowledge base").
 *
 * @param {string} question - the caller's natural-language question.
 * @returns {boolean} true if the question expresses setup/onboarding intent.
 */
export function isSetupIntent(question) {
    if (typeof question !== 'string') return false;
    // Normalize so "set-up" / "set_up" match the canonical "set up" phrases.
    const q = question.toLowerCase().replace(/[-_]/g, ' ');
    const SETUP_PHRASES = [
        'set up descix',
        'setup descix',
        'set up desci',
        'onboard',
        'get started with descix',
        'getting started with descix',
        'make a descix project',
        'configure descix',
        'help me get started',
        // R2 (voice round 2, TEST-3 G3.3): "Help me get set-up with DeSciX" normalizes to
        // "help me get set up with descix" — none of the above matched it. Add the "get set up"
        // stem so the phrasing that a real user typed fires the doctor script.
        'get set up',
        'get setup',
    ];
    return SETUP_PHRASES.some((phrase) => q.includes(phrase));
}

/**
 * The BUILD-intent route (CEO 2026-09-19). Returns true when the question is about BUILDING on the
 * platform, so `tell_me_how` returns DESCIX_DEVELOPER_PLAYBOOK. Checked BEFORE isSetupIntent,
 * because "help me get started building an app" expresses both and the developer wants the CLI
 * path, not a Project walkthrough.
 *
 * TIGHT BY DESIGN: it requires a build verb AND a platform object, so "how do I query a knowledge
 * base" (a usage question) does not fire it.
 *
 * @param {string} question - the caller's natural-language question.
 * @returns {boolean}
 */
export function isDeveloperIntent(question) {
    if (typeof question !== 'string') return false;
    const q = question.toLowerCase().replace(/[-_]/g, ' ');
    const BUILD_VERBS = ['build', 'create', 'develop', 'make', 'publish', 'deploy', 'write'];
    const BUILD_OBJECTS = ['an app', 'my app', 'a descix app', 'an application', 'my own app', 'a community app'];
    const EXPLICIT = ['i am a developer', "i'm a developer", 'developer path', 'developer track', 'build on descix', 'building on descix'];
    if (EXPLICIT.some((phrase) => q.includes(phrase))) return true;
    return BUILD_VERBS.some((verb) => q.includes(verb)) && BUILD_OBJECTS.some((obj) => q.includes(obj));
}
