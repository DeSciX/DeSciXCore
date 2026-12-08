/**
 * @descix/platform-api/manifest
 *
 * Shared manifest generation, validation, and middleware for DeSciX microservices.
 * Every service exposes a /manifest endpoint; this module provides the building blocks.
 *
 * Two manifest sources:
 *   1. Static manifest.json (BEAST, Powch) — read via buildManifestFromStatic()
 *   2. Dynamic from JSDoc + registry (Cloud) — built via buildManifestFromHandlers()
 *
 * manifestMiddleware() is an Express GET handler that tries static first, falls back
 * to dynamic, caches the result, and serves it at /manifest.
 */

import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';

// ─── Command entry key table ─────────────────────────────────────────────────

/**
 * THE typed key table of a manifest command entry: every key the platform reads from one, with the type
 * each obeys. The one owner. validateManifest checks every entry against it, buildManifestFromHandlers
 * builds an entry only from it, and Cloud's registration builder (buildExternalCommandEntry) reads the
 * keys it lists; a key a consumer starts reading joins this table first. The conformance test is driven
 * off it and fails when the builder carries a key the table lacks.
 *
 *   type 'string' | 'boolean' | 'object' | 'string[]' | { oneOf: [...] }   a wrong type is refused loudly
 *   meta true: a service's per-command meta (commandMeta) may set the key through metaOverlay
 */
export const MANIFEST_COMMAND_KEY_TABLE = Object.freeze({
    description:         Object.freeze({ type: 'string', meta: true }),    // what the command does (required, non-empty)
    guestAllowed:        Object.freeze({ type: 'boolean' }),               // callable without a session
    visibility:          Object.freeze({ type: Object.freeze({ oneOf: Object.freeze(['public', 'admin']) }) }),
    inputSchema:         Object.freeze({ type: 'object', meta: true }),    // JSON-schema of the params
    mcp:                 Object.freeze({ type: 'boolean', meta: true }),   // advertised as an MCP tool
    mutating:            Object.freeze({ type: 'boolean', meta: true }),   // only an explicit false is read-only
    ownerOperable:       Object.freeze({ type: 'boolean', meta: true }),   // the app's owner may run it through a connector inside a write window; valid only on a mutating command
    requiredPermissions: Object.freeze({ type: 'string[]' }),              // permissions the platform gate checks
    serviceAccountOnly:  Object.freeze({ type: 'boolean' }),               // OIDC service-account callers only
    handler:             Object.freeze({ type: 'string' }),                // the service's handler name
    isProxy:             Object.freeze({ type: 'boolean' }),               // registration default true
});

/** Every key a command entry may carry, from the table. */
export const MANIFEST_COMMAND_KEYS = Object.freeze(Object.keys(MANIFEST_COMMAND_KEY_TABLE));

/** The keys of MANIFEST_COMMAND_KEYS whose value must be a boolean. */
export const MANIFEST_COMMAND_BOOLEAN_KEYS = Object.freeze(
    MANIFEST_COMMAND_KEYS.filter((k) => MANIFEST_COMMAND_KEY_TABLE[k].type === 'boolean'));

/** The keys a service's per-command meta (metaOverlay) may set. */
export const MANIFEST_COMMAND_META_KEYS = Object.freeze(
    MANIFEST_COMMAND_KEYS.filter((k) => MANIFEST_COMMAND_KEY_TABLE[k].meta === true));

function keyTypeError(command, key, value) {
    const { type } = MANIFEST_COMMAND_KEY_TABLE[key];
    const got = JSON.stringify(value);
    const bad = (want) => `command '${command}': ${key} must be ${want}, got ${got}`;
    if (type === 'string') return typeof value === 'string' ? null : bad('a string');
    if (type === 'boolean') return typeof value === 'boolean' ? null : bad('a boolean');
    if (type === 'object') return value && typeof value === 'object' && !Array.isArray(value) ? null : bad('an object');
    if (type === 'string[]') return Array.isArray(value) && value.every((v) => typeof v === 'string') ? null : bad('an array of strings');
    return type.oneOf.includes(value) ? null : bad(`one of ${type.oneOf.join(', ')}`);
}

/**
 * Every problem with one command entry, each naming the command: a key of the table with a value of the
 * wrong type (a boolean key given "false" is refused, never coerced), and ownerOperable: true on a command
 * declared mutating:false (read-only), because a read needs no write window and the flag would opt a
 * read-only command into the connector write path. Keys outside the table are not this function's concern.
 * @param {string} command
 * @param {Object} entry
 * @returns {string[]}
 */
export function manifestCommandErrors(command, entry) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        return [`command '${command}': the entry must be an object, got ${JSON.stringify(entry)}`];
    }
    const errors = [];
    for (const key of MANIFEST_COMMAND_KEYS) {
        if (entry[key] === undefined) continue;
        const error = keyTypeError(command, key, entry[key]);
        if (error) errors.push(error);
    }
    if (entry.ownerOperable === true && entry.mutating === false) {
        errors.push(`command '${command}': ownerOperable is valid only on a mutating command, but it is declared mutating:false (read-only)`);
    }
    return errors;
}

// ─── JSDoc Parsing ───────────────────────────────────────────────────────────

/**
 * Parse a JSDoc comment block for the command's description and @param hints. Every other tag is
 * skipped. A command's visibility is not read from JSDoc: the service states it (visibilityOf).
 *
 * @param {string} jsdoc — raw JSDoc string (with leading * stripped)
 * @returns {{ description: string, params: Array }}
 */
function parseJSDoc(jsdoc) {
    if (!jsdoc) return { description: '', params: [] };

    const lines = jsdoc
        .split('\n')
        .map(l => l.replace(/^\s*\*\s?/, '').trim())
        .filter(Boolean);

    let description = '';
    const params = [];

    for (const line of lines) {
        // @param {Type} name - description
        const paramMatch = line.match(/^@param\s+\{(\w+)\}\s+(\w+)\s*-?\s*(.*)/);
        if (paramMatch) {
            params.push({
                type: paramMatch[1],
                name: paramMatch[2],
                description: paramMatch[3]?.trim() || ''
            });
            continue;
        }
        // @returns — skip
        if (/^@returns?\b/.test(line)) continue;
        // @throws — skip
        if (/^@throws?\b/.test(line)) continue;

        // Everything else before tags is description
        if (!line.startsWith('@') && !description) {
            description = line;
        } else if (!line.startsWith('@') && description) {
            // Append additional description lines
            description += ' ' + line;
        }
    }

    return { description: description.trim(), params };
}

/**
 * Extract the JSDoc comment immediately preceding a given function name in source text.
 *
 * Strategy: find the function declaration, then look backwards for the nearest
 * closing JSDoc marker. If found, extract the full JSDoc block.
 *
 * @param {string} source — full file source
 * @param {string} fnName — function name to find JSDoc for
 * @returns {string|null} — raw JSDoc body (without the opening / closing markers), or null
 */
function extractJSDocForFunction(source, fnName) {
    // Find the function declaration
    const fnPattern = new RegExp(
        `(?:async\\s+)?function\\s+${escapeRegExp(fnName)}\\s*\\(`
    );
    const fnMatch = fnPattern.exec(source);
    if (!fnMatch) return null;

    // Look at the text before the function declaration
    const textBefore = source.substring(0, fnMatch.index);

    // Find the last */ before the function (must be within ~200 chars of whitespace/newlines)
    const closingIdx = textBefore.lastIndexOf('*/');
    if (closingIdx === -1) return null;

    // Check that between */ and the function there's only whitespace
    const between = textBefore.substring(closingIdx + 2);
    if (between.trim() !== '') return null;

    // Find the matching /** opening
    const openingIdx = textBefore.lastIndexOf('/**', closingIdx);
    if (openingIdx === -1) return null;

    // Extract the JSDoc body (between /** and */)
    return textBefore.substring(openingIdx + 3, closingIdx);
}

function escapeRegExp(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ─── Manifest Builders ───────────────────────────────────────────────────────

/**
 * Build a manifest by parsing JSDoc from handler files referenced by a command registry.
 *
 * @param {Object} config
 * @param {string} config.name          — service name (e.g., 'cloud')
 * @param {string} config.version       — semver version
 * @param {string} config.description   — human-readable service description
 * @param {string} [config.domain]      — explicit domain for a PLATFORM service registered
 *        through the Admin branch (e.g., 'api.descix.net'). An APP-BOUND service does not
 *        declare a domain: the platform derives it (naming/resolveServiceDomain).
 * @param {string} [config.healthEndpoint='/health'] — health check path
 * @param {number} [config.debugPort]   — local dev port
 * @param {string} [config.community_id] — owning community
 * @param {string} [config.app_id]       — owning app
 * @param {Object} config.handlers      — { command_name: 'handlerFile.js', ... } from registry.js
 * @param {string} config.handlerDir    — absolute path to commandHandlers/ directory
 * @param {Set<string>} [config.guestCommands] — set of guest-allowed command names
 * @param {(command: string) => 'public'|'admin'} config.visibilityOf — REQUIRED. The service's
 *        own answer to "may an ordinary caller use this command": 'admin' when only community or
 *        platform administrators are admitted, else 'public'. Discovery (tell_me_how) hides
 *        'admin' commands from non-admins. Derived by the service from its permission owner;
 *        a value outside the two is refused.
 * @param {Object} [config.metaOverlay] — { command: { description, inputSchema, mcp, mutating, ownerOperable } }
 *        per-command meta (from handler commandMeta exports). Authoritative over JSDoc.
 * @returns {Promise<Object>} — standard manifest object
 */
export async function buildManifestFromHandlers(config) {
    const {
        name, version, description, domain,
        healthEndpoint = '/health',
        debugPort, community_id, app_id,
        handlers, handlerDir,
        guestCommands = new Set(),
        visibilityOf,
        // per-command meta from each handler's commandMeta export
        // (aggregated by the consuming service). When a command has meta, its
        // description + inputSchema are AUTHORITATIVE over the JSDoc-parsed values, and
        // mcp/mutating are surfaced into the manifest entry. Commands without meta fall
        // back to JSDoc (incremental migration — audit §5.B-3).
        metaOverlay = {}
    } = config;

    if (typeof visibilityOf !== 'function') {
        throw new Error(`buildManifestFromHandlers(${name}): config.visibilityOf is required — the service states each command's visibility from its permission owner.`);
    }
    const visibilityFor = (cmd) => {
        const v = visibilityOf(cmd);
        if (v !== 'public' && v !== 'admin') {
            throw new Error(`buildManifestFromHandlers(${name}): visibilityOf('${cmd}') returned ${JSON.stringify(v)}; expected 'public' or 'admin'.`);
        }
        return v;
    };

    // Group commands by handler file to minimize file reads
    const fileCommands = {};
    for (const [cmd, file] of Object.entries(handlers)) {
        if (!fileCommands[file]) fileCommands[file] = [];
        fileCommands[file].push(cmd);
    }

    const commands = {};
    const parseWarnings = [];

    // Read each handler file once and extract JSDoc for all its commands
    for (const [file, cmds] of Object.entries(fileCommands)) {
        const filePath = path.join(handlerDir, file);
        let source;
        try {
            source = fs.readFileSync(filePath, 'utf8');
        } catch (err) {
            parseWarnings.push(`Cannot read ${file}: ${err.message}`);
            // Still register commands with empty description
            for (const cmd of cmds) {
                commands[cmd] = {
                    description: '',
                    guestAllowed: guestCommands.has(cmd),
                    visibility: visibilityFor(cmd)
                };
            }
            continue;
        }

        for (const cmd of cmds) {
            const rawDoc = extractJSDocForFunction(source, cmd);
            const parsed = parseJSDoc(rawDoc);

            const entry = {
                description: parsed.description || '',
                guestAllowed: guestCommands.has(cmd),
                visibility: visibilityFor(cmd)
            };

            // Build a minimal inputSchema from @param annotations if present
            if (parsed.params.length > 0) {
                const properties = {};
                for (const p of parsed.params) {
                    properties[p.name] = {
                        type: p.type.toLowerCase() === 'object' ? 'object' :
                              p.type.toLowerCase() === 'string' ? 'string' :
                              p.type.toLowerCase() === 'number' ? 'number' :
                              p.type.toLowerCase() === 'boolean' ? 'boolean' : 'string',
                        description: p.description
                    };
                }
                entry.inputSchema = { type: 'object', properties };
            }

            // meta wins over JSDoc where a command self-describes. Only the table's meta keys may be set; an
            // empty description or inputSchema leaves the JSDoc value (classification-only meta).
            const meta = metaOverlay[cmd];
            if (meta) {
                const unknown = Object.keys(meta).filter((k) => !MANIFEST_COMMAND_META_KEYS.includes(k));
                if (unknown.length) {
                    throw new Error(`buildManifestFromHandlers(${name}): command '${cmd}' meta carries ${unknown.join(', ')}; a command meta may set ${MANIFEST_COMMAND_META_KEYS.join(', ')}`);
                }
                for (const key of MANIFEST_COMMAND_META_KEYS) {
                    if (meta[key] === undefined) continue;
                    if ((key === 'description' || key === 'inputSchema') && !meta[key]) continue;
                    entry[key] = meta[key];
                }
            }
            const entryErrors = manifestCommandErrors(cmd, entry);
            if (entryErrors.length) {
                throw new Error(`buildManifestFromHandlers(${name}): ${entryErrors.join('; ')}`);
            }

            commands[cmd] = entry;
        }
    }

    const manifest = {
        service: {
            name,
            version,
            description,
            domain,
            healthEndpoint,
            ...(debugPort != null && { debugPort }),
            ...(community_id && { community_id }),
            ...(app_id && { app_id })
        },
        commands
    };

    if (parseWarnings.length > 0) {
        manifest._parseWarnings = parseWarnings;
    }

    return manifest;
}

/**
 * Build a manifest from a static manifest.json file.
 *
 * @param {string} manifestPath — absolute path to manifest.json
 * @returns {Object} — parsed manifest object
 * @throws {Error} if file cannot be read or parsed
 */
export function buildManifestFromStatic(manifestPath) {
    const raw = fs.readFileSync(manifestPath, 'utf8');
    return JSON.parse(raw);
}

// ─── Validation ──────────────────────────────────────────────────────────────

/**
 * service.runtime — THE ONE OWNER of the runtime vocabulary an app may declare in its manifest:
 *
 *   "service": { ..., "runtime": { "profile": "media", "system_packages": ["ffmpeg"] } }
 *
 * The Cloud deploy lane consumes resolveServiceRuntime(); it keeps no list of its own.
 * SERVICE_RUNTIME_PROFILES: the Cloud Run --memory/--cpu/--timeout and the image's V8 heap.
 *   default — control-plane services whose requests return well under a minute.
 *   media   — a synchronous request that fetches a large asset, runs an ffmpeg loudnorm + libmp3lame
 *             transcode of a long lecture and embeds ID3 over the whole MP3 in memory.
 * SERVICE_SYSTEM_PACKAGES: apt packages an app may request (curl is always installed).
 *   ffmpeg — provides ffmpeg and ffprobe; node:24-slim ships neither.
 */
export const SERVICE_RUNTIME_PROFILES = Object.freeze({
    default: Object.freeze({ memory: '1Gi', cpu: '1', timeout: '60s', maxOldSpaceMb: 900 }),
    media: Object.freeze({ memory: '2Gi', cpu: '2', timeout: '3600s', maxOldSpaceMb: 1536 }),
});
export const SERVICE_SYSTEM_PACKAGES = Object.freeze(['ffmpeg']);
const SERVICE_RUNTIME_KEYS = Object.freeze(['profile', 'system_packages']);

/** Every problem with a declared service.runtime, each naming the offending value. Empty when valid. */
function serviceRuntimeErrors(runtime) {
    if (runtime === undefined) return [];
    if (!runtime || typeof runtime !== 'object' || Array.isArray(runtime)) {
        return [`service.runtime must be an object, got ${JSON.stringify(runtime)}`];
    }
    const errors = [];
    const unknownKeys = Object.keys(runtime).filter((k) => !SERVICE_RUNTIME_KEYS.includes(k));
    if (unknownKeys.length) {
        errors.push(`unknown service.runtime key(s) ${unknownKeys.join(', ')} (known: ${SERVICE_RUNTIME_KEYS.join(', ')})`);
    }
    if (runtime.profile !== undefined && !Object.hasOwn(SERVICE_RUNTIME_PROFILES, runtime.profile)) {
        errors.push(`unknown service.runtime.profile '${runtime.profile}' (known: ${Object.keys(SERVICE_RUNTIME_PROFILES).join(', ')})`);
    }
    const packages = runtime.system_packages;
    if (packages !== undefined && !Array.isArray(packages)) {
        errors.push(`service.runtime.system_packages must be an array, got ${JSON.stringify(packages)}`);
    } else if (packages) {
        const unknown = packages.filter((p) => !SERVICE_SYSTEM_PACKAGES.includes(p));
        if (unknown.length) {
            errors.push(`unknown service.runtime.system_packages ${unknown.join(', ')} (known: ${SERVICE_SYSTEM_PACKAGES.join(', ')})`);
        }
    }
    return errors;
}

/**
 * The runtime a manifest declares. No declaration -> the default profile and no extra packages.
 * Anything outside the vocabulary throws, naming it.
 * @param {Object} manifest
 * @returns {{ profileName: string, profile: Object, systemPackages: string[] }}
 */
export function resolveServiceRuntime(manifest) {
    const runtime = manifest?.service?.runtime;
    const errors = serviceRuntimeErrors(runtime);
    if (errors.length) throw new Error(`service runtime: ${errors.join('; ')}`);
    const profileName = runtime?.profile ?? 'default';
    return {
        profileName,
        profile: SERVICE_RUNTIME_PROFILES[profileName],
        systemPackages: [...new Set(runtime?.system_packages ?? [])],
    };
}

/**
 * Validate a manifest object for completeness.
 *
 * Rules:
 *   - service.name is required
 *   - Every command must have a non-empty description
 *   - every key of MANIFEST_COMMAND_KEY_TABLE has its declared type; ownerOperable only on a mutating command
 *   - service.runtime, when declared, uses only the SERVICE_RUNTIME_* vocabulary
 *
 * service.domain is NOT checked here. A service does not declare its own domain — the platform
 * derives it from app_id + env (naming/resolveServiceDomain, the ONE owner, called by both
 * registration doors). Re-checking it here would be a second place that decides the same fact.
 *
 * @param {Object} manifest
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateManifest(manifest) {
    const errors = [];

    if (!manifest?.service?.name) {
        errors.push('Missing service.name');
    }
    const commands = manifest?.commands || {};
    if (Object.keys(commands).length === 0) {
        errors.push('No commands defined');
    }

    let missingDescriptions = 0;
    for (const [cmd, config] of Object.entries(commands)) {
        const entryErrors = manifestCommandErrors(cmd, config);
        errors.push(...entryErrors);
        if (entryErrors.some((e) => e.includes('the entry must be an object'))) continue;
        // a non-string description is reported by its type error above, not counted as missing
        if (!config.description || (typeof config.description === 'string' && config.description.trim() === '')) {
            missingDescriptions++;
            // Don't list every one — just count
        }
    }
    if (missingDescriptions > 0) {
        errors.push(`${missingDescriptions} command(s) missing description`);
    }
    errors.push(...serviceRuntimeErrors(manifest?.service?.runtime));

    return { valid: errors.length === 0, errors };
}

// ─── Middleware ───────────────────────────────────────────────────────────────

/**
 * Express middleware factory for /manifest endpoint.
 *
 * Attempts to load a static manifest.json first (if manifestPath is provided).
 * Falls back to buildManifestFromHandlers if available.
 * Caches the result until process restart (dev: could add file-watch invalidation).
 *
 * @param {Object} config
 * @param {string} [config.manifestPath]   — path to static manifest.json (optional)
 * @param {Object} [config.handlerConfig]  — config for buildManifestFromHandlers (optional)
 * @returns {Function} Express (req, res) handler for GET /manifest
 */
export function manifestMiddleware(config = {}) {
    let cachedManifest = null;

    return async (req, res) => {
        try {
            if (cachedManifest) {
                return res.json(cachedManifest);
            }

            // Try static manifest first
            if (config.manifestPath && fs.existsSync(config.manifestPath)) {
                cachedManifest = buildManifestFromStatic(config.manifestPath);
                return res.json(cachedManifest);
            }

            // Fall back to handler-based generation
            if (config.handlerConfig) {
                cachedManifest = await buildManifestFromHandlers(config.handlerConfig);
                return res.json(cachedManifest);
            }

            return res.status(500).json({ error: 'No manifest source configured' });
        } catch (err) {
            console.error('[Manifest] Error serving manifest:', err.message);
            return res.status(500).json({ error: 'Could not generate manifest' });
        }
    };
}

// ─── Hash Utility ────────────────────────────────────────────────────────────

/**
 * Compute a SHA-256 hash of the commands section for change detection.
 *
 * @param {Object} manifest — manifest with commands property
 * @returns {string} hex digest
 */
export function computeManifestHash(manifest) {
    return createHash('sha256')
        .update(JSON.stringify(manifest.commands || {}))
        .digest('hex');
}

/**
 * Compute a SHA-256 hash of the WHOLE manifest object, key-order independent.
 *
 * Distinct from `computeManifestHash`, which hashes ONLY `manifest.commands`. Two different
 * questions live here deliberately: `computeManifestHash` answers "has the command set changed"
 * (change detection for registration); this one answers "is the object being served the object
 * being reported/registered" (identity across call sites).
 *
 * CAVEAT — this is a SNAPSHOT, not a guarantee. A hash taken at one moment describes the object
 * as it was at that moment. `manifestMiddleware` and `service-bootstrap`'s `serveManifest` both
 * serve the LIVE object by reference, so a later mutation of that object changes what is served
 * without changing a hash computed earlier. The protection against drift is that there is ONE
 * object, not that the hash is immutable: a caller that mutates its manifest after hashing it has
 * invalidated the hash, not the object. `service-bootstrap` deliberately does NOT freeze the
 * caller's manifest — see the note at its `manifestHash`.
 *
 * @param {Object} manifest
 * @returns {string} hex digest
 */
export function computeManifestObjectHash(manifest) {
    const canonical = JSON.stringify(manifest, Object.keys(collectKeys(manifest)).sort());
    return createHash('sha256').update(canonical).digest('hex');
}

/**
 * Collect every key name appearing anywhere in the object, for a stable JSON.stringify replacer.
 * An array replacer emits keys in ARRAY order at every level, so a sorted list of all keys makes
 * the serialization canonical without dropping anything.
 */
function collectKeys(value, acc = {}) {
    if (Array.isArray(value)) {
        for (const v of value) collectKeys(v, acc);
    } else if (value && typeof value === 'object') {
        for (const [k, v] of Object.entries(value)) {
            acc[k] = true;
            collectKeys(v, acc);
        }
    }
    return acc;
}
