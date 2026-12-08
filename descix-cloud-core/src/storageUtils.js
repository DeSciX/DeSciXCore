/**
 * Universal Firestore access for DeSciX platform services.
 * Single source of Firestore, Timestamp, FieldValue - avoids "Timestamp doesn't match" errors
 * when multiple packages each have their own @google-cloud/firestore.
 */

import { createHash } from 'node:crypto';
import { secretPath } from './secretPath.js';
import { Firestore, FieldValue, Timestamp } from '@google-cloud/firestore';
import { getFirestoreInstance } from './firestore.js';
import { publishMessage } from './pubsub.js';
import { getCloudConfig } from './config.js';

// AuthProvider enum - supports all authentication methods (OAuth and native)
class AuthProvider {
    static DISCORD = 'discord';
    static GOOGLE = 'google';
    static GITHUB = 'github';
    static DESCIX = 'descix';      // Native email-based authentication
    static WALLET = 'wallet';       // Wallet signature authentication
    static POWCH = 'powch';        // Passkey (WebAuthn) authentication
    // A SESSION provider only: the provider of a session minted by an OAuth token exchange. It is not a sign-in
    // method an account can link or unlink (see SESSION_ONLY_PROVIDERS), so it never has a provider_links entry.
    static OAUTH = 'oauth';
}

/** The providers that exist only on a session, never as a linkable sign-in method of an account. */
const SESSION_ONLY_PROVIDERS = Object.freeze([AuthProvider.OAUTH]);

// Backward compatibility: OAuth2Provider is alias for AuthProvider
const OAuth2Provider = AuthProvider;

class BaseStoragePath {
    constructor(collection_path = null, document_type = "dict") {
        this.collection_path = collection_path;
        this.document_type = document_type;
        this._formatted_path = null;
        this._document_id_vars = null;
    }

    _stringifyVars(vars) {
        const stringified = {};
        for (const key in vars) {
            if (Object.prototype.hasOwnProperty.call(vars, key) && vars[key] !== null && vars[key] !== undefined) {
                stringified[key] = String(vars[key]);
            } else if (Object.prototype.hasOwnProperty.call(vars, key)) {
                 console.warn(`Path variable ${key} is null or undefined for path ${this.collection_path}`);
                 stringified[key] = '';
            }
        }
        return stringified;
    }

    getPath(document_id_vars = null) {
        if (document_id_vars === null) {
            if (this.collection_path && (this.collection_path.includes('{') || this.collection_path.includes('}'))) {
                 console.error(`Path template requires variables but none were provided: ${this.collection_path}`);
                 throw new Error(`Path template requires variables but none were provided`);
            }
            return this.collection_path;
        }
        const stringVars = this._stringifyVars(document_id_vars);
        this._document_id_vars = stringVars;
        try {
            let missingVar = null;
            this._formatted_path = this.collection_path.replace(/{(\w+)}/g, (_, key) => {
                 if (Object.prototype.hasOwnProperty.call(stringVars, key)) {
                     if (stringVars[key] === '') {
                         console.error(`Resolved variable '${key}' resulted in an empty string for path template: ${this.collection_path}`);
                         throw new Error(`Resolved variable '${key}' is empty, resulting in an invalid path segment`);
                     }
                     return stringVars[key];
                 }
                 if (missingVar === null) missingVar = key;
                 return `{${key}}`;
            });

             if (missingVar !== null || this._formatted_path.includes('{')) {
                 console.error(`Missing variable(s) like '${missingVar || 'unknown'}' for path template: ${this.collection_path}. Provided vars: ${JSON.stringify(document_id_vars)}`);
                 throw new Error(`Missing variable(s) for path template: ${this.collection_path}`);
             }

             if (this._formatted_path.includes('//')) {
                 console.error(`Generated path contains invalid empty segments ('//'): ${this._formatted_path}`);
                 throw new Error(`Generated path contains invalid empty segments ('//')`);
             }

        } catch (e) {
             console.error(`Error formatting path ${this.collection_path} with vars ${JSON.stringify(document_id_vars)}: ${e}`);
             throw e;
        }
        return this._formatted_path;
    }
}

// The sessions collection: its document id IS the live access token, so no log line or error text may carry it.
const SESSION_COLLECTION_RE = /^UserCache\/[^/]+\/Sessions$/;

/** The document's path as a log line may show it: a session doc is named by its secretPath digest. */
function docLabel(collectionPath, docId) {
    return SESSION_COLLECTION_RE.test(collectionPath) && typeof docId === 'string' && docId
        ? secretPath(collectionPath, docId)
        : `${collectionPath}/${docId}`;
}

/** An error's text as a log line may show it: a Firestore message names the document path, so a session token is scrubbed out of it. */
function errText(collectionPath, docId, e) {
    const text = String(e);
    return SESSION_COLLECTION_RE.test(collectionPath) && typeof docId === 'string' && docId
        ? text.split(docId).join('[redacted]')
        : text;
}

// --- FirestoreCollections ---
class FirestoreCollections {
    static COMMUNITY() { return new BaseStoragePath("Community", "dict").getPath(); }
    static COMMUNITY_TOPICS(topic_id, community_id) { return new BaseStoragePath("Community/{community_id}/Topics", "dict").getPath({ community_id, topic_id }); }
    static COMMUNITY_TUNING_INTERACTIONS(topic_id, community_id) { return new BaseStoragePath("Community/{community_id}/Topics/{topic_id}/TuningInteractions", "dict").getPath({ community_id, topic_id }); }
    static APPS(community_id) { return new BaseStoragePath("Community/{community_id}/Apps", "dict").getPath({ community_id }); }
    static APP_KNOWLEDGEBASES(community_id, app_id) { return new BaseStoragePath("Community/{community_id}/Apps/{app_id}/KnowledgeBases", "dict").getPath({ community_id, app_id }); }
    static APP_CODESITES(community_id, app_id) { return new BaseStoragePath("Community/{community_id}/Apps/{app_id}/CodeSites", "dict").getPath({ community_id, app_id }); }
    static USER_INTERACTIONS(user_id, community_id) { return new BaseStoragePath("UserCache/{user_id}/RoomConversation/{community_id}/Interactions", "dict").getPath({ user_id, community_id }); }
    static USER_CONVERSATION_STATE(user_id) { return new BaseStoragePath("UserCache/{user_id}/RoomConversation", "dict").getPath({ user_id }); }
    static USERS() { return new BaseStoragePath("UserCache", "dict").getPath(); }
    static USER_SESSIONS(user_id) { return new BaseStoragePath("UserCache/{user_id}/Sessions", "dict").getPath({ user_id }); }
    static USER_OAUTH_SESSIONS(user_id) { return FirestoreCollections.USER_SESSIONS(user_id); }
    static USER_PURCHASES(user_id) { return new BaseStoragePath("UserCache/{user_id}/Purchases", "dict").getPath({ user_id }); }
    static USER_COMMUNITY_STATS(user_id) { return new BaseStoragePath("UserCache/{user_id}/CommunityStats", "dict").getPath({ user_id }); }
    static PINECONE_CHUNKS(file_id = '{file_id}') {
        return new BaseStoragePath("IPDocs/{file_id}/PineconeChunks", "dict").getPath({ file_id });
    }
    static IP_DOCS() { return new BaseStoragePath("IPDocs", "dict").getPath(); }
    static SYSTEM_CONFIG() { return new BaseStoragePath("SystemConfig", "dict").getPath(); }
    static DISCORD_USERS() { return new BaseStoragePath("DiscordUsers", "dict").getPath(); }
    static GUILD_SETTINGS() { return new BaseStoragePath("GuildSettings", "dict").getPath(); }
    static PROMOTIONS() { return new BaseStoragePath("Promotions", "dict").getPath(); }
    static SHARED_ASSETS(community_id, app_id) { return new BaseStoragePath("Community/{community_id}/Apps/{app_id}/SharedAssets", "dict").getPath({ community_id, app_id }); }
    static PENDING_PAYMENTS() { return new BaseStoragePath("PendingPayments", "dict").getPath(); }
    static EMAIL_VERIFICATIONS() { return new BaseStoragePath("EmailVerifications", "dict").getPath(); }
    static POWCH_CREDENTIALS() { return new BaseStoragePath("PowchCredentials", "dict").getPath(); }
    static POWCH_CHALLENGES() { return new BaseStoragePath("PowchChallenges", "dict").getPath(); }
    static POWCH_WALLETS() { return new BaseStoragePath("PowchWallets", "dict").getPath(); }
    static POWCH_LEDGER() { return new BaseStoragePath("PowchLedger", "dict").getPath(); }
    static POWCH_VERIFICATION_CODES() { return new BaseStoragePath("PowchVerificationCodes", "dict").getPath(); }
    static SERVICE_MANIFESTS() { return new BaseStoragePath("ServiceManifests", "dict").getPath(); }
    static PROVIDER_INDEX() { return new BaseStoragePath("ProviderIndex", "dict").getPath(); }
    static WALLET_INDEX() { return new BaseStoragePath("WalletIndex", "dict").getPath(); }
    static DEVICE_LOGIN_REQUESTS() { return new BaseStoragePath("DeviceLoginRequests", "dict").getPath(); }
    static PWA_HANDOFF_REQUESTS() { return new BaseStoragePath("PWAHandoffRequests", "dict").getPath(); }
    static SIGNATURE_INDEX() { return new BaseStoragePath("SignatureIndex", "dict").getPath(); }
    static ROLES(scope, scope_id) {
        if (scope === 'PLATFORM') {
            return new BaseStoragePath("Community/daita/Roles", "dict").getPath();
        } else if (scope === 'COMMUNITY') {
            return new BaseStoragePath("Community/{community_id}/Roles", "dict").getPath({ community_id: scope_id });
        } else if (scope === 'APP') {
            const parts = String(scope_id).split('/');
            if (parts.length !== 2) throw new Error("Invalid scope_id format for APP scope. Expected 'community_id/app_id'.");
            const [community_id, app_id] = parts;
            return new BaseStoragePath("Community/{community_id}/Apps/{app_id}/Roles", "dict").getPath({ community_id, app_id });
        } else {
            throw new Error(`Invalid scope type for Roles collection: ${scope}`);
        }
    }
    static CONTENT_EVENT_DEDUP() { return new BaseStoragePath("ContentEventDedup", "dict").getPath(); }
    static CONTENT_STATS(entity_type, entity_id, day_bucket, shard) {
        const entityKey = `${entity_type}:${entity_id}`;
        return new BaseStoragePath("ContentStats/{entity_key}/Daily/{day_bucket}/Shards", "dict").getPath({
            entity_key: entityKey,
            day_bucket: day_bucket
        });
    }
    static KB_TUNING_DATA(community_id, app_id, knowledgebase_name) { return new BaseStoragePath("Community/{community_id}/Apps/{app_id}/KnowledgeBases/{knowledgebase_name}/TuningData", "dict").getPath({ community_id, app_id, knowledgebase_name }); }
    static KB_TUNING_JOBS(community_id, app_id, knowledgebase_name) { return new BaseStoragePath("Community/{community_id}/Apps/{app_id}/KnowledgeBases/{knowledgebase_name}/TuningJobs", "dict").getPath({ community_id, app_id, knowledgebase_name }); }
    static TOKEN_USAGE() { return new BaseStoragePath("TokenUsage", "dict").getPath(); }
    static IP_DOCS_VIEWS() { return new BaseStoragePath("IPDocsViews", "dict").getPath(); }
    static REP_VOTES() { return new BaseStoragePath("RepVotes", "dict").getPath(); }
    static MICRO_REP_VIEWS_CAP() { return new BaseStoragePath("MicroRepViewsCap", "dict").getPath(); }

    // Firestore schema additions (env-local DB, not descix-chain).
    // AirdropVerifications: EIP-191 challenge records (extended in B1 to carry email +
    // tokens_snapshot + batched/enqueued status — see stub-plan §5.2).
    static AIRDROP_VERIFICATIONS() { return new BaseStoragePath("AirdropVerifications", "dict").getPath(); }
    // pending_migrations: the batch-runner queue — NEW in B1 (stub-plan §5.1).
    static PENDING_MIGRATIONS() { return new BaseStoragePath("pending_migrations", "dict").getPath(); }
    // on_chain_log: mandatory audit row per CEO-D-ONCHAIN-POLICY for every on-chain write
    // emitted by the platform (stub-plan §5.3).
    static ON_CHAIN_LOG() { return new BaseStoragePath("on_chain_log", "dict").getPath(); }

    // platform-wide USD AI-credits ledger.
    // Credits/balance is the ONE balance doc per user (integer micro-USD fields);
    // CreditLedger holds append-only rows — debit rows are the D4 pro-rata attribution
    // signal, consumed by the buyback worker via collectionGroup('CreditLedger').
    // See V2_docs/services/ai-credits.md.
    static USER_CREDITS(user_id) { return new BaseStoragePath("UserCache/{user_id}/Credits", "dict").getPath({ user_id }); }
    static USER_CREDIT_LEDGER(user_id) { return new BaseStoragePath("UserCache/{user_id}/CreditLedger", "dict").getPath({ user_id }); }
    // per-UTC-day sponsored-grant
    // burn counters {granted_micro_total, grants_count, updated_at}, doc id 'YYYY-MM-DD'.
    // In practice only the sponsor-pool principal (creditsService.SPONSOR_POOL_USER_ID)
    // carries this subcollection — it enforces the POOL daily cap independently of pool
    // balance. See V2_docs/services/ai-credits.md §5a.
    static USER_SPONSORED_DAYS(user_id) { return new BaseStoragePath("UserCache/{user_id}/SponsoredDays", "dict").getPath({ user_id }); }
    // Per-caller MCP tool-visibility grant (one doc, id 'grant'). Owner module:
    // Cloud microservice services/toolVisibilityService.js — no other module reads or
    // writes this subtree (CEO-D-2026-07-09-USER-DOMAIN-OWNER-MODULES). The grant is a
    // SNAPSHOT {subject, commands[], expires_at} that widens which already-permitted tools
    // tools/list ADVERTISES; it is never an authorization grant.
    static USER_TOOL_VISIBILITY(user_id) { return new BaseStoragePath("UserCache/{user_id}/ToolVisibility", "dict").getPath({ user_id }); }
}

// --- FirestoreDocumentPath ---
class FirestoreDocumentPath {
    static COMMUNITY(community_id) { return `${FirestoreCollections.COMMUNITY()}/${community_id}`; }
    static APP(community_id, app_id) { return `${FirestoreCollections.APPS(community_id)}/${app_id}`; }
    static KNOWLEDGEBASE(community_id, app_id, knowledgebase_id) { return `${FirestoreCollections.APP_KNOWLEDGEBASES(community_id, app_id)}/${knowledgebase_id}`; }
    static CODESITE(community_id, app_id, codesite_id) { return `${FirestoreCollections.APP_CODESITES(community_id, app_id)}/${codesite_id}`; }
    static USER(user_id) { return `${FirestoreCollections.USERS()}/${user_id}`; }
    static USER_SESSION(user_id, access_token) { return `${FirestoreCollections.USER_SESSIONS(user_id)}/${access_token}`; }
    static USER_OAUTH_SESSION(user_id, access_token) { return FirestoreDocumentPath.USER_SESSION(user_id, access_token); }
    static USER_PURCHASE(user_id, purchase_id) { return `${FirestoreCollections.USER_PURCHASES(user_id)}/${purchase_id}`; }
    // the one credits balance doc per user (doc id is fixed: 'balance').
    static USER_CREDIT_BALANCE(user_id) { return `${FirestoreCollections.USER_CREDITS(user_id)}/balance`; }
    static USER_CREDIT_LEDGER_ENTRY(user_id, entry_id) { return `${FirestoreCollections.USER_CREDIT_LEDGER(user_id)}/${entry_id}`; }
    static USER_COMMUNITY_STAT(user_id, community_id) { return `${FirestoreCollections.USER_COMMUNITY_STATS(user_id)}/${community_id}`; }
    static IPDOC(file_id) { return `${FirestoreCollections.IP_DOCS()}/${file_id}`; }
    static GUILD_SETTING(guild_id) { return `${FirestoreCollections.GUILD_SETTINGS()}/${guild_id}`; }
    static PROMOTION(custom_id) { return `${FirestoreCollections.PROMOTIONS()}/${custom_id}`; }
    static SHARED_ASSET(community_id, app_id, asset_doc_id) { return `${FirestoreCollections.SHARED_ASSETS(community_id, app_id)}/${asset_doc_id}`; }
    static PROVIDER_INDEX_ENTRY(provider_type, provider_id) { return `${FirestoreCollections.PROVIDER_INDEX()}/${provider_type}/${provider_id}`; }
    static DEVICE_LOGIN_REQUEST(device_code) { return `${FirestoreCollections.DEVICE_LOGIN_REQUESTS()}/${device_code}`; }
    static PWA_HANDOFF_REQUEST(handoff_code) { return `${FirestoreCollections.PWA_HANDOFF_REQUESTS()}/${handoff_code}`; }
    static POWCH_CREDENTIAL(credential_id) { return `${FirestoreCollections.POWCH_CREDENTIALS()}/${credential_id}`; }
    static POWCH_CHALLENGE(challenge_id) { return `${FirestoreCollections.POWCH_CHALLENGES()}/${challenge_id}`; }
    static POWCH_WALLET(user_id) { return `${FirestoreCollections.POWCH_WALLETS()}/${user_id}`; }
    static POWCH_TX(tx_id) { return `${FirestoreCollections.POWCH_LEDGER()}/${tx_id}`; }
    static SERVICE_MANIFEST(service_name) { return `${FirestoreCollections.SERVICE_MANIFESTS()}/${service_name}`; }
    static ROLE(scope, scope_id, role_id) {
        const collectionPath = FirestoreCollections.ROLES(scope, scope_id);
        return `${collectionPath}/${role_id}`;
    }
}

class CacheFirestore {
    constructor(user_id = null) {
        this._db = null;
        this.user_id = user_id;
    }

    get db() {
        if (!this._db) {
            this._db = getFirestoreInstance();
        }
        return this._db;
    }

    _getDocRef(collectionPath, docId) {
        if (!collectionPath || !docId) {
            throw new Error("Collection path and document ID are required.");
        }
        return this.db.collection(collectionPath).doc(String(docId));
    }

    _getCollectionRef(collectionPath) {
        if (!collectionPath) {
            throw new Error("Collection path is required.");
        }
        return this.db.collection(collectionPath);
    }

    async put_doc(collectionPath, docId, docData) {
        try {
            const docRef = this._getDocRef(collectionPath, docId);
            await docRef.set(docData, { merge: true });
            return true;
        } catch (e) {
            console.error(`Error putting document ${docLabel(collectionPath, docId)}: ${errText(collectionPath, docId, e)}`);
            return false;
        }
    }

    async get_doc(collectionPath, docId) {
        try {
            const docRef = this._getDocRef(collectionPath, docId);
            const doc = await docRef.get();
            return doc.exists ? doc.data() : null;
        } catch (e) {
            console.error(`Error getting document ${docLabel(collectionPath, docId)}: ${errText(collectionPath, docId, e)}`);
            return null;
        }
    }

    async doc_exists(collectionPath, docId) {
         try {
            const docRef = this._getDocRef(collectionPath, docId);
            const doc = await docRef.get();
            return doc.exists;
        } catch (e) {
            console.error(`Error checking document existence ${docLabel(collectionPath, docId)}: ${errText(collectionPath, docId, e)}`);
            return false;
        }
    }

    async get_docs(collectionPath, documentIds = null, whereClause = null, orderBy = null, limit = null, sortDesc = true) {
        let query = this._getCollectionRef(collectionPath);

        if (documentIds && Array.isArray(documentIds) && documentIds.length > 0) {
            if (documentIds.length <= 30) {
                 query = query.where(Firestore.FieldPath.documentId(), 'in', documentIds);
            } else {
                console.warn(`Fetching ${documentIds.length} documents individually from ${collectionPath}. Consider limiting ID count or alternative strategies.`);
                 try {
                    const promises = documentIds.map(id => this.get_doc(collectionPath, id));
                    const docs = await Promise.all(promises);
                    return docs.filter(doc => doc !== null);
                } catch (e) {
                    console.error(`Error getting documents by multiple IDs from ${collectionPath}: ${e}`);
                    return null;
                }
            }
        } else {
            if (whereClause && Array.isArray(whereClause)) {
                whereClause.forEach(([field, operator, value]) => {
                    query = query.where(field, operator, value);
                });
            }
            if (orderBy) {
                query = query.orderBy(orderBy, sortDesc ? "desc" : "asc");
            }
            if (limit) {
                query = query.limit(limit);
            }
        }

        try {
            const snapshot = await query.get();
            if (snapshot.empty) {
                return [];
            }
            return snapshot.docs.map(doc => doc.data());
        } catch (e) {
            console.error(`Error getting documents from ${collectionPath}: ${e}`);
            return null;
        }
    }

    /**
     * Variant of get_docs that preserves the Firestore document ID by attaching it as `_id` on each returned object.
     * Use when the caller needs the doc ID as a recovery fallback (e.g., a missing or corrupt name field).
     * Same signature as get_docs; returned objects are { ...doc.data(), _id: doc.id }.
     */
    async get_docs_with_ids(collectionPath, documentIds = null, whereClause = null, orderBy = null, limit = null, sortDesc = true) {
        let query = this._getCollectionRef(collectionPath);

        if (documentIds && Array.isArray(documentIds) && documentIds.length > 0) {
            if (documentIds.length <= 30) {
                 query = query.where(Firestore.FieldPath.documentId(), 'in', documentIds);
            } else {
                try {
                    const promises = documentIds.map(async (id) => {
                        const data = await this.get_doc(collectionPath, id);
                        return data ? { ...data, _id: id } : null;
                    });
                    const docs = await Promise.all(promises);
                    return docs.filter(doc => doc !== null);
                } catch (e) {
                    console.error(`Error getting documents by multiple IDs from ${collectionPath}: ${e}`);
                    return null;
                }
            }
        } else {
            if (whereClause && Array.isArray(whereClause)) {
                whereClause.forEach(([field, operator, value]) => {
                    query = query.where(field, operator, value);
                });
            }
            if (orderBy) {
                query = query.orderBy(orderBy, sortDesc ? "desc" : "asc");
            }
            if (limit) {
                query = query.limit(limit);
            }
        }

        try {
            const snapshot = await query.get();
            if (snapshot.empty) {
                return [];
            }
            return snapshot.docs.map(doc => ({ ...doc.data(), _id: doc.id }));
        } catch (e) {
            console.error(`Error getting documents (with ids) from ${collectionPath}: ${e}`);
            return null;
        }
    }


    async put_docs(collectionPath, docIds, docsData) {
        if (!docIds || !docsData || docIds.length !== docsData.length) {
             console.error("Mismatched docIds and docsData arrays for batch put.");
             return false;
        }
        const batch = this.db.batch();
        let operationCount = 0;
        try {
            docIds.forEach((docId, index) => {
                const docRef = this._getDocRef(collectionPath, docId);
                let data = docsData[index];
                if (typeof data !== "object" || data === null) {
                    console.warn(`Invalid data type for doc ${docId} in batch put, wrapping:`, data);
                    data = { value: data };
                }
                batch.set(docRef, data, { merge: true });
                operationCount++;
                if (operationCount >= 499) {
                    console.warn("Batch size approaching limit, consider chunking for very large puts.");
                }
            });
            await batch.commit();
            return true;
        } catch (e) {
            console.error(`Error putting documents to ${collectionPath}: ${e}`);
            return false;
        }
    }

    async update_doc_field(collectionPath, docId, fieldName, newValue) {
        return this.update_doc_fields(collectionPath, docId, { [fieldName]: newValue });
    }

    async update_doc_fields(collectionPath, docId, updates) {
        if (typeof updates !== 'object' || updates === null || Object.keys(updates).length === 0) {
            console.error(`Invalid or empty updates object provided for ${docLabel(collectionPath, docId)}.`);
            return false;
        }
        try {
            const docRef = this._getDocRef(collectionPath, docId);
            await docRef.update(updates);
            return true;
        } catch (e) {
             if (e.code === 5) {
                 console.warn(`Document ${docLabel(collectionPath, docId)} not found for update. Cannot perform update.`);
                 return false;
             }
            console.error(`Error updating document fields for ${docLabel(collectionPath, docId)}: ${errText(collectionPath, docId, e)}`);
            return false;
        }
    }

    async get_doc_field(collectionPath, docId, fieldName) {
        try {
            const docRef = this._getDocRef(collectionPath, docId);
            const doc = await docRef.get();
            return doc.exists ? doc.get(fieldName) : undefined;
        } catch (e) {
            console.error(`Error getting document field ${fieldName} from ${docLabel(collectionPath, docId)}: ${errText(collectionPath, docId, e)}`);
            return undefined;
        }
    }

    async get_multiple_docs(collectionName, docIds) {
        if (!docIds || !Array.isArray(docIds) || docIds.length === 0) {
            return [];
        }
        const docs = await this.get_docs(collectionName, docIds);
        return docs || [];
    }

    async delete_doc(collectionPath, docId) {
        try {
            const docRef = this._getDocRef(collectionPath, docId);
            await docRef.delete();
            return true;
        } catch (e) {
            console.error(`Error deleting document ${docLabel(collectionPath, docId)}: ${errText(collectionPath, docId, e)}`);
            return false;
        }
    }

    async delete_docs(collectionPath, docIds) {
         if (!docIds || !Array.isArray(docIds) || docIds.length === 0) {
            return true;
        }
        try {
            const batchSize = 499;
            for (let i = 0; i < docIds.length; i += batchSize) {
                const batch = this.db.batch();
                const chunk = docIds.slice(i, i + batchSize);
                chunk.forEach(docId => {
                    const docRef = this._getDocRef(collectionPath, docId);
                    batch.delete(docRef);
                });
                await batch.commit();
                console.log(`Deleted batch of ${chunk.length} documents from ${collectionPath}.`);
            }
            return true;
        } catch (e) {
            console.error(`Error deleting documents from ${collectionPath}: ${e}`);
            return false;
        }
    }

    async list_document_ids(collectionPath) {
        try {
            const collectionRef = this._getCollectionRef(collectionPath);
            const docRefs = await collectionRef.listDocuments();
            return docRefs.map(ref => ref.id);
        } catch (e) {
            console.error(`Error listing documents from ${collectionPath}: ${e}`);
            return [];
        }
    }

    async recursive_delete_doc(collectionPath, docId) {
        try {
            const docRef = this._getDocRef(collectionPath, docId);
            await this.db.recursiveDelete(docRef);
            console.log(`Recursively deleted ${docLabel(collectionPath, docId)}`);
            return true;
        } catch (e) {
            console.error(`Error recursively deleting ${docLabel(collectionPath, docId)}: ${errText(collectionPath, docId, e)}`);
            return false;
        }
    }

    async delete_collection(collectionPath) {
        try {
            const collectionRef = this._getCollectionRef(collectionPath);
            await this.db.recursiveDelete(collectionRef);
            console.log(`Deleted collection ${collectionPath}`);
            return true;
        } catch (e) {
            console.error(`Error deleting collection ${collectionPath}: ${e}`);
            return false;
        }
    }

    async put_sub_doc(collectionNames, documentIds, finalCollectionName, finalDocId, docData) {
         try {
            let currentRef = this.db;
            for(let i = 0; i < collectionNames.length; i++){
                currentRef = currentRef.collection(collectionNames[i]).doc(String(documentIds[i]));
            }
            const finalDocRef = currentRef.collection(finalCollectionName).doc(String(finalDocId));
            await finalDocRef.set(docData, { merge: true });
            return true;
        } catch (e) {
            console.error(`Error putting sub-document: ${e}`);
            return false;
        }
    }

    async update_sub_doc_field(collectionNames, documentIds, finalCollectionName, finalDocId, fieldName, newValue) {
         try {
            let currentRef = this.db;
            for(let i = 0; i < collectionNames.length; i++){
                currentRef = currentRef.collection(collectionNames[i]).doc(String(documentIds[i]));
            }
            const finalDocRef = currentRef.collection(finalCollectionName).doc(String(finalDocId));
            await finalDocRef.update({ [fieldName]: newValue });
            return true;
        } catch (e) {
            console.error(`Error updating sub-document field: ${e}`);
            return false;
        }
    }

    async get_sub_doc_field(collectionNames, documentIds, finalCollectionName, finalDocId, fieldName) {
         try {
            let currentRef = this.db;
            for(let i = 0; i < collectionNames.length; i++){
                currentRef = currentRef.collection(collectionNames[i]).doc(String(documentIds[i]));
            }
            const finalDocRef = currentRef.collection(finalCollectionName).doc(String(finalDocId));
            const doc = await finalDocRef.get();
            return doc.exists ? doc.get(fieldName) : undefined;
        } catch (e) {
            console.error(`Error getting sub-document field: ${e}`);
            return undefined;
        }
    }

    async _modifyDocField(collectionPath, docId, fieldName, modificationValue) {
         try {
            const docRef = this._getDocRef(collectionPath, docId);
            await docRef.update({ [fieldName]: modificationValue });
            return true;
        } catch (e) {
            if (e.code === 5) {
                 console.warn(`Document ${docLabel(collectionPath, docId)} not found for field modification.`);
            } else {
                console.error(`Error modifying field ${fieldName} in ${docLabel(collectionPath, docId)}: ${errText(collectionPath, docId, e)}`);
            }
            return false;
        }
    }
    async append_to_array(collectionPath, docId, fieldName, newValue) {
        return this._modifyDocField(collectionPath, docId, fieldName, FieldValue.arrayUnion(newValue));
    }
    async remove_from_array(collectionPath, docId, fieldName, valueToRemove) {
         return this._modifyDocField(collectionPath, docId, fieldName, FieldValue.arrayRemove(valueToRemove));
    }
}

class Document {
    constructor(page_content = "", id = "", mime_type = "text", metadata = null) {
        this.page_content = page_content;
        this.id = id;
        this.mime_type = mime_type;
        this.metadata = metadata;
    }
}

function _generateGuid() {
    try {
        return getCloudConfig().generateGuid();
    } catch {
        return `${Date.now()}-${Math.random().toString(36).substring(2, 15)}`;
    }
}

class Purchase {
    constructor(product_path = null, project_token = null, amount = null, date = null, user_id = null, product_type = null, purchase_id = null, expires_at = null) {
        if (date === null) {
            date = new Date();
        } else if (!(date instanceof Date) && !(date instanceof Timestamp)) {
            try { date = new Date(date); } catch (e) { date = new Date(); }
        }
        if (expires_at !== null && !(expires_at instanceof Date) && !(expires_at instanceof Timestamp)) {
            try { expires_at = new Date(expires_at); } catch (e) { expires_at = null; }
        }
        if (purchase_id === null) {
            purchase_id = _generateGuid();
        }

        this.ProductPath = product_path;
        this.ProjectToken = project_token;
        this.Amount = amount;
        this.Date = date;
        this.UserId = user_id;
        this.ProductType = product_type;
        this.PurchaseId = purchase_id;
        this.ExpiresAt = expires_at;

        this.db = new CacheFirestore();
    }

    get collection_path() {
        if (!this.UserId) throw new Error("UserId is required to determine purchase collection path.");
        return FirestoreCollections.USER_PURCHASES(this.UserId);
    }
    get doc_id() {
        if (!this.PurchaseId) throw new Error("PurchaseId is required to determine purchase document ID.");
        return this.PurchaseId;
    }

    to_dict() {
        const result = {
            ProductPath: this.ProductPath,
            ProjectToken: this.ProjectToken,
            Amount: this.Amount,
            Date: this.Date instanceof Date ? Timestamp.fromDate(this.Date) : this.Date,
            UserId: this.UserId,
            ProductType: this.ProductType,
            PurchaseId: this.PurchaseId
        };
        if (this.ExpiresAt !== null && this.ExpiresAt !== undefined) {
            result.ExpiresAt = this.ExpiresAt instanceof Date ? Timestamp.fromDate(this.ExpiresAt) : this.ExpiresAt;
        }
        return result;
    }

    static from_dict(data, user_id_context = null) {
        if (!data) return null;
        const purchaseDate = data.Date instanceof Timestamp ? data.Date.toDate() : (data.Date instanceof Date ? data.Date : new Date(data.Date || Date.now()));
        let expiresAt = null;
        if (data.ExpiresAt !== null && data.ExpiresAt !== undefined) {
            expiresAt = data.ExpiresAt instanceof Timestamp ? data.ExpiresAt.toDate() : (data.ExpiresAt instanceof Date ? data.ExpiresAt : new Date(data.ExpiresAt));
        }

        return new Purchase(
            data.ProductPath,
            data.ProjectToken,
            data.Amount,
            purchaseDate,
            data.UserId || user_id_context,
            data.ProductType,
            data.PurchaseId,
            expiresAt
        );
    }


    async to_firestore() {
        if (!this.UserId || !this.PurchaseId) {
             console.error("Cannot save Purchase without UserId and PurchaseId.");
             return false;
        }
        return await this.db.put_doc(this.collection_path, this.doc_id, this.to_dict());
    }

    static async from_firestore(user_id, purchase_id) {
        const db = new CacheFirestore();
        const doc = await db.get_doc(FirestoreCollections.USER_PURCHASES(user_id), purchase_id);
        if (!doc) return null;
        return Purchase.from_dict(doc, user_id);
    }
}

/**
 * The session kinds. A ROOT session is what sign-in mints (the shell, the CLI, MCP). An APP session is derived
 * from a live root by the session owner's deriveAppSession (platform-api) for one app; it ends when its root does.
 * A stored session with no `kind` is a ROOT: sessions minted before kinds existed carry none, and there is no
 * migration (the platform had zero active users when kinds were introduced).
 */
const USER_SESSION_KIND = Object.freeze({ ROOT: 'root', APP: 'app' });

const USER_SESSION_APP_PARENT_RE = /^[0-9a-f]{64}$/;

/** sha256 hex of a session token: the one digest every `parent` / `token_hash` is, never the token itself. */
function hashSessionToken(token) {
    if (typeof token !== 'string' || token.length === 0) {
        throw new UserSessionShapeError('access_token', 'a session token must be a non-empty string to be hashed');
    }
    return createHash('sha256').update(token).digest('hex');
}

class UserSessionShapeError extends Error {
    constructor(field, reason) {
        super(`UserSession.${field}: ${reason}`);
        this.name = 'UserSessionShapeError';
        this.code = 'SESSION_SHAPE_INVALID';
        this.field = field;
    }
}

/**
 * A session-store operation failed for a reason other than "no such document". The message names the operation
 * and the store's error code, never a document path: a session doc's id IS the token, and a Firestore message
 * carries the path. There is no `cause`, for the same reason.
 */
class UserSessionStoreError extends Error {
    constructor(operation, storeCode) {
        super(`the session store ${operation} failed (store code ${storeCode ?? 'unknown'})`);
        this.name = 'UserSessionStoreError';
        this.code = 'SESSION_STORE_FAILED';
        this.statusCode = 503; // a store failure is the service's, not the caller's: retryable (a 4xx would say nothing was written and not to retry)
        this.operation = operation;
        this.storeCode = storeCode ?? null;
    }
}

/**
 * The stored session document's contract: every key a session doc carries, in storage order. This table is
 * the one owner of the shape: to_dict() emits exactly these keys, normalizeUserSession(partial) returns exactly
 * these keys, and consumers ferry the normalized bag instead of re-listing fields (conformance: tests assert
 * to_dict() keys equal Object.keys of this table).
 *   type      the value's type when present ('timestamp' = Date in memory, Timestamp in storage)
 *   nullable  whether null is a legal value
 *   strict    validated by normalize (the kind fields); the legacy fields are carried as stored
 *   kinds     which kinds may carry a non-null value
 */
const USER_SESSION_FIELDS = Object.freeze({
    provider:        Object.freeze({ type: 'string',    nullable: false, strict: false, kinds: 'both' }),
    access_token:    Object.freeze({ type: 'string',    nullable: false, strict: false, kinds: 'both' }),
    refresh_token:   Object.freeze({ type: 'string',    nullable: true,  strict: false, kinds: 'both' }),
    expires_in:      Object.freeze({ type: 'number',    nullable: true,  strict: false, kinds: 'both' }),
    scope:           Object.freeze({ type: 'string',    nullable: true,  strict: false, kinds: 'both' }),
    token_type:      Object.freeze({ type: 'string',    nullable: true,  strict: false, kinds: 'both' }),
    id_token:        Object.freeze({ type: 'string',    nullable: true,  strict: false, kinds: 'both' }),
    user_id:         Object.freeze({ type: 'string',    nullable: false, strict: false, kinds: 'both' }),
    create_datetime: Object.freeze({ type: 'timestamp', nullable: false, strict: false, kinds: 'both' }),
    // --- session kind (root | app) ---
    kind:            Object.freeze({ type: 'string',    nullable: false, strict: true,  kinds: 'both' }), // USER_SESSION_KIND; absent means root
    app_id:          Object.freeze({ type: 'string',    nullable: true,  strict: true,  kinds: 'app'  }), // the app the session is for
    parent:          Object.freeze({ type: 'string',    nullable: true,  strict: true,  kinds: 'app'  }), // sha256 of the root token
    issued_from:     Object.freeze({ type: 'object',    nullable: true,  strict: true,  kinds: 'both' }), // { provider, client_id?, chain_id? }: how the session came to be (a root: its sign-in; an app session: its root's)
    token_hash:      Object.freeze({ type: 'string',    nullable: true,  strict: true,  kinds: 'root' }), // sha256 of access_token, the key an app session's `parent` is looked up by
    ceiling:         Object.freeze({ type: 'string',    nullable: true,  strict: true,  kinds: 'both' }), // the write ceiling the session may never exceed (e.g. an MCP scope); null = none; an app session carries its root's
    app_epochs:      Object.freeze({ type: 'object',    nullable: true,  strict: true,  kinds: 'root' }), // { <app_id>: integer >= 1 }: how many times that app's session was revoked under this root; absent = 0
    app_epoch:       Object.freeze({ type: 'number',    nullable: true,  strict: true,  kinds: 'app'  }), // the epoch of (root, app) this app session was minted in
    minted_host:     Object.freeze({ type: 'string',    nullable: true,  strict: true,  kinds: 'both' }), // the exact origin (isExactOrigin) the session was issued to; null = no browser page, or minted before the field
});

const USER_SESSION_KEYS = Object.freeze(Object.keys(USER_SESSION_FIELDS));

/**
 * Whether `value` is an exact web origin: an https URL that is its own origin, so a scheme, a host and an
 * optional port, with no path (not even '/'), query, fragment or credentials, and in canonical form (lowercase
 * host, no default port). The one judge of what `minted_host` may hold.
 */
function isExactOrigin(value) {
    if (typeof value !== 'string' || value.length === 0) return false;
    let url;
    try {
        url = new URL(value);
    } catch {
        return false;
    }
    return url.protocol === 'https:' && url.origin === value;
}

/**
 * normalize(partial) -> full bag: every key of USER_SESSION_FIELDS, `undefined` becoming null, `kind` resolved
 * (absent = root), `token_hash` derived (root: sha256(access_token); app: null). Throws UserSessionShapeError
 * (code SESSION_SHAPE_INVALID, `.field`) when the kind fields are incoherent:
 *   root: app_id, parent, app_epoch must be null; token_hash, when given, must equal sha256(access_token)
 *   app:  app_id a non-empty string, parent 64 hex chars, issued_from required, app_epoch an integer >= 0,
 *         token_hash and app_epochs must be null
 *   both: issued_from, when present, { provider: string, client_id?: string, chain_id?: string };
 *         ceiling a non-empty string or null; minted_host an exact origin (isExactOrigin) or null
 * Unknown keys are dropped (the stored doc may carry other fields; the bag carries the contract's only).
 */
function normalizeUserSession(partial) {
    if (partial === null || typeof partial !== 'object') {
        throw new UserSessionShapeError('*', 'a session must be an object');
    }
    const bag = {};
    for (const key of USER_SESSION_KEYS) bag[key] = partial[key] === undefined ? null : partial[key];

    if (bag.kind === null) bag.kind = USER_SESSION_KIND.ROOT;
    if (bag.kind !== USER_SESSION_KIND.ROOT && bag.kind !== USER_SESSION_KIND.APP) {
        throw new UserSessionShapeError('kind', `must be '${USER_SESSION_KIND.ROOT}' or '${USER_SESSION_KIND.APP}'`);
    }

    // both kinds
    if (bag.issued_from !== null) {
        const from = bag.issued_from;
        const optionalString = (v) => v === undefined || v === null || (typeof v === 'string' && v.length > 0);
        if (typeof from !== 'object' || Array.isArray(from) || typeof from.provider !== 'string' || from.provider.length === 0
            || !optionalString(from.client_id) || !optionalString(from.chain_id)) {
            throw new UserSessionShapeError('issued_from', 'must be { provider: string, client_id?: string, chain_id?: string }');
        }
        bag.issued_from = {
            provider: from.provider,
            ...(from.client_id != null ? { client_id: from.client_id } : {}),
            ...(from.chain_id != null ? { chain_id: from.chain_id } : {}),
        };
    }
    if (bag.ceiling !== null && (typeof bag.ceiling !== 'string' || bag.ceiling.length === 0)) {
        throw new UserSessionShapeError('ceiling', 'must be a non-empty string or null');
    }
    if (bag.minted_host !== null && !isExactOrigin(bag.minted_host)) {
        throw new UserSessionShapeError('minted_host', 'must be an exact https origin (scheme and host, optional port, no path) or null');
    }

    if (bag.kind === USER_SESSION_KIND.ROOT) {
        for (const f of ['app_id', 'parent', 'app_epoch']) {
            if (bag[f] !== null) throw new UserSessionShapeError(f, `a root session carries no ${f}`);
        }
        const derived = typeof bag.access_token === 'string' && bag.access_token.length > 0 ? hashSessionToken(bag.access_token) : null;
        if (partial.token_hash != null && partial.token_hash !== derived) {
            throw new UserSessionShapeError('token_hash', 'does not match sha256(access_token)');
        }
        bag.token_hash = derived;
        if (bag.app_epochs !== null) {
            const e = bag.app_epochs;
            if (typeof e !== 'object' || Array.isArray(e) || !Object.values(e).every((n) => Number.isInteger(n) && n >= 1)) {
                throw new UserSessionShapeError('app_epochs', 'must be { <app_id>: integer >= 1 } or null');
            }
            bag.app_epochs = { ...e };
        }
        return bag;
    }

    if (typeof bag.app_id !== 'string' || bag.app_id.length === 0) {
        throw new UserSessionShapeError('app_id', 'an app session needs a non-empty app_id');
    }
    if (typeof bag.parent !== 'string' || !USER_SESSION_APP_PARENT_RE.test(bag.parent)) {
        throw new UserSessionShapeError('parent', 'an app session needs parent = sha256 hex of its root token');
    }
    if (bag.issued_from === null) {
        throw new UserSessionShapeError('issued_from', 'an app session needs issued_from');
    }
    if (!Number.isInteger(bag.app_epoch) || bag.app_epoch < 0) {
        throw new UserSessionShapeError('app_epoch', 'an app session needs app_epoch, an integer >= 0');
    }
    if (bag.token_hash !== null) throw new UserSessionShapeError('token_hash', 'an app session carries no token_hash');
    if (bag.app_epochs !== null) throw new UserSessionShapeError('app_epochs', 'an app session carries no app_epochs');
    return bag;
}

/**
 * The epoch a root holds for one app: how many times that app's session was revoked under it (0 = never).
 * The one reader of `app_epochs`.
 */
function appEpochOf(root, appId) {
    const epochs = root?.app_epochs;
    return epochs && Object.hasOwn(epochs, appId) ? epochs[appId] : 0;
}

const isSessionDigest = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);

/** Parse stored rows as sessions; a row that is not a valid session is a typed store error, never an untyped throw. */
function parseSessionRows(rows, operation) {
    return rows.map((r) => {
        try {
            return UserSession.from_dict(r);
        } catch (e) {
            if (e instanceof UserSessionShapeError) throw new UserSessionStoreError(operation, 'malformed-row');
            throw e;
        }
    });
}

class UserSession {
    /**
     * Positional as before; `kindFields` is the optional bag of the other USER_SESSION_FIELDS keys (kind,
     * app_id, parent, issued_from, token_hash, ceiling, app_epochs, app_epoch, minted_host; omitted = a plain
     * root session). The positional arguments win over the bag; everything is normalized through
     * USER_SESSION_FIELDS, which drops any key it does not list.
     */
    constructor(provider, access_token, refresh_token = null, expires_in = null, scope = null, token_type = null, id_token = null, user_id = null, create_datetime = null, kindFields = {}) {
        if (create_datetime === null) {
            create_datetime = new Date();
        } else if (!(create_datetime instanceof Date) && !(create_datetime instanceof Timestamp)) {
             try { create_datetime = new Date(create_datetime); } catch (e) { create_datetime = new Date(); }
        }
        Object.assign(this, normalizeUserSession({
            ...(kindFields || {}),
            provider, access_token, refresh_token, expires_in, scope, token_type, id_token, user_id, create_datetime,
        }));
    }

    to_dict() {
        const out = {};
        for (const key of USER_SESSION_KEYS) {
            out[key] = key === 'create_datetime' && this.create_datetime instanceof Date
                ? Timestamp.fromDate(this.create_datetime)
                : this[key];
        }
        return out;
    }

    static from_dict(data) {
        if (!data) return null;
        const provider = data.provider || AuthProvider.DISCORD;
        const create_datetime = data.create_datetime instanceof Timestamp ? data.create_datetime.toDate() : (data.create_datetime instanceof Date ? data.create_datetime : new Date(data.create_datetime || Date.now()));
        return new UserSession(
            provider,
            data.access_token,
            data.refresh_token,
            data.expires_in,
            data.scope,
            data.token_type,
            data.id_token,
            data.user_id,
            create_datetime,
            data // the other contract keys; normalizeUserSession keeps exactly USER_SESSION_FIELDS
        );
    }

    /** When the session ends: create_datetime + expires_in, or null when it carries no expiry. */
    static expires_at(session) {
        if (session.expires_in && session.create_datetime instanceof Date) {
            return new Date(session.create_datetime.getTime() + session.expires_in * 1000);
        }
        return null;
    }

    static is_expired(session, now = new Date()) {
        const at = UserSession.expires_at(session);
        return at !== null && now > at;
    }

    static async to_firestore(session) {
        if (!session?.user_id || !session?.access_token) {
             console.error("Cannot save UserSession without user_id and access_token.");
             return false;
        }
        const db = new CacheFirestore();
        return await db.put_doc(FirestoreCollections.USER_SESSIONS(session.user_id), session.access_token, session.to_dict());
    }

    /**
     * Write a session only if no document has its token: true when this call created it, false when one
     * already existed (the deterministic app-session token makes concurrent derivations converge here).
     * Any other failure throws UserSessionStoreError (no document path in it).
     */
    static async create_new_in_firestore(session) {
        if (!session?.user_id || !session?.access_token) {
            throw new UserSessionShapeError('*', 'cannot create a session without user_id and access_token');
        }
        const db = new CacheFirestore();
        try {
            await db.db.collection(FirestoreCollections.USER_SESSIONS(session.user_id)).doc(session.access_token).create(session.to_dict());
            return true;
        } catch (e) {
            if (e?.code === 6) return false; // ALREADY_EXISTS
            throw new UserSessionStoreError('create', e?.code);
        }
    }

    static async from_firestore(user_id, access_token) {
        const db = new CacheFirestore();
        const doc = await db.get_doc(FirestoreCollections.USER_SESSIONS(user_id), access_token);
        if (!doc) return null;
        return UserSession.from_dict(doc);
    }

    static async delete_from_firestore(user_id, access_token) {
        const db = new CacheFirestore();
        return await db.delete_doc(FirestoreCollections.USER_SESSIONS(user_id), access_token);
    }

    /**
     * Make a stored ROOT session findable by the digest an app session's `parent` holds: writes `token_hash`
     * onto the root's own document (idempotent; roots minted before the field existed get it here, on their
     * first derivation). Uses update, never set: a root deleted in the meantime must NOT be re-created as a
     * stub document. Returns false when the root document is gone (NOT_FOUND); any other store failure throws
     * UserSessionStoreError.
     */
    static async index_root(root) {
        if (root?.kind !== USER_SESSION_KIND.ROOT) throw new UserSessionShapeError('kind', 'only a root session is indexed');
        const db = new CacheFirestore();
        try {
            await db.db.collection(FirestoreCollections.USER_SESSIONS(root.user_id)).doc(root.access_token).update({ token_hash: root.token_hash });
            return true;
        } catch (e) {
            if (e?.code === 5) return false; // NOT_FOUND
            throw new UserSessionStoreError('index update', e?.code);
        }
    }

    /**
     * Revoke one app's session under a root: bump that app's epoch on the root's own document, in a transaction
     * (a vanished root is not re-created). The epoch is an input of the app-session token and is checked by
     * is_authenticated, so the revoked token can never come back, even if its document is rewritten.
     * Returns { previous, current } or null when the root document is gone.
     */
    static async rotate_app_epoch(root, appId) {
        if (root?.kind !== USER_SESSION_KIND.ROOT) throw new UserSessionShapeError('kind', 'only a root session holds app epochs');
        const db = new CacheFirestore();
        try {
            const ref = db.db.collection(FirestoreCollections.USER_SESSIONS(root.user_id)).doc(root.access_token);
            return await db.db.runTransaction(async (tx) => {
                const snap = await tx.get(ref);
                if (!snap.exists) return null;
                const epochs = { ...(snap.data().app_epochs || {}) };
                const previous = Object.hasOwn(epochs, appId) ? epochs[appId] : 0;
                epochs[appId] = previous + 1;
                tx.update(ref, { app_epochs: epochs });
                return { previous, current: previous + 1 };
            });
        } catch (e) {
            throw new UserSessionStoreError('epoch rotation', e?.code);
        }
    }

    /**
     * The root session an app session's `parent` names: ONE indexed query on `token_hash` in the user's
     * sessions. Returns null when none; throws when the query itself fails (the store is unreadable, which
     * is not the same as "no parent"). Only a root whose own token hashes to `digest` is ever returned.
     */
    static async find_root_by_digest(user_id, digest) {
        const db = new CacheFirestore();
        const rows = await db.get_docs(FirestoreCollections.USER_SESSIONS(user_id), null, [['token_hash', '==', digest]], null, 1);
        if (rows === null) throw new UserSessionStoreError('parent lookup', null);
        const root = rows.length ? UserSession.from_dict(rows[0]) : null;
        return root && root.kind === USER_SESSION_KIND.ROOT && root.token_hash === digest ? root : null;
    }

    /**
     * The app sessions whose `parent` is `digest` (at most `limit`). A `digest` that is not a 64-character
     * lowercase hex string names no parent and returns [] (a null or malformed value must never become a
     * `parent ==` query: roots store `parent: null`). A failing query, or a stored row that is not a valid
     * session, throws UserSessionStoreError (never an untyped error).
     */
    static async app_sessions_of_root(user_id, digest, limit) {
        if (!isSessionDigest(digest)) return [];
        const db = new CacheFirestore();
        const rows = await db.get_docs(FirestoreCollections.USER_SESSIONS(user_id), null, [['parent', '==', digest]], null, limit);
        if (rows === null) throw new UserSessionStoreError('app session lookup', null);
        return parseSessionRows(rows, 'app session lookup');
    }

    /** The app sessions of one user for one app (at most `limit`), across every root. Failures as app_sessions_of_root. */
    static async app_sessions_of_app(user_id, appId, limit) {
        if (typeof appId !== 'string' || appId.length === 0) return [];
        const db = new CacheFirestore();
        const rows = await db.get_docs(FirestoreCollections.USER_SESSIONS(user_id), null, [['app_id', '==', appId]], null, limit);
        if (rows === null) throw new UserSessionStoreError('app session lookup', null);
        return parseSessionRows(rows, 'app session lookup');
    }

    /**
     * Delete every app session of a root (by `parent`); returns how many it deleted. Nothing happens unless
     * `digest` is a 64-character lowercase hex string, and only rows that ARE app sessions of that parent are
     * deleted (kind 'app', parent === digest). A malformed row under this parent is deleted too (it can never
     * be read as a session), and logged by its secretPath.
     */
    static async delete_app_sessions_of_root(user_id, digest) {
        if (!isSessionDigest(digest)) return 0;
        const db = new CacheFirestore();
        const collection = FirestoreCollections.USER_SESSIONS(user_id);
        const rows = await db.get_docs_with_ids(collection, null, [['parent', '==', digest]], null, SESSION_SWEEP_LIMIT);
        if (rows === null) throw new UserSessionStoreError('app session sweep', null);
        let deleted = 0;
        for (const row of rows) {
            if (row.kind !== USER_SESSION_KIND.APP || row.parent !== digest || typeof row._id !== 'string' || !row._id) continue;
            try {
                UserSession.from_dict(row);
            } catch (e) {
                if (!(e instanceof UserSessionShapeError)) throw e;
                console.warn(`Deleting a malformed app session ${secretPath(collection, row._id)} (${e.message})`);
            }
            if (await UserSession.delete_from_firestore(user_id, row._id)) deleted += 1;
        }
        return deleted;
    }

    /**
     * The non-secret facts about a root that an app session needs: never its token. This is what
     * `parent_session` on a returned app session holds.
     */
    static root_facts(root) {
        return Object.freeze({
            token_hash: root.token_hash,
            expires_at: UserSession.expires_at(root),
            provider: root.provider,
            user_id: root.user_id,
            ceiling: root.ceiling,
            issued_from: root.issued_from,
        });
    }

    /**
     * Resolve the request's session. Returns the UserSession (its `kind` says root or app) or false.
     * An app session also loads its parent root and is valid only while that root is live and the app's epoch
     * under it is the one the app session was minted in, and its ceiling is the root's: otherwise it is
     * invalid and deleted, with its siblings when the root is gone. A returned app session carries
     * `parent_session`, the root's non-secret facts (UserSession.root_facts), in memory only; a root carries
     * null. The root TOKEN is never on an app session.
     */
     static async is_authenticated(req) {
        try {
            const access_token = req.body?.access_token || req.headers?.authorization?.split(' ')[1];
            const user_id = req.body?.user_id;

            if (!user_id || !access_token) {
                return false;
            }

            const session = await UserSession.from_firestore(user_id, access_token);

            if (!session) {
                return false;
            }

            if (UserSession.is_expired(session)) {
                // The token is the credential itself: logging it puts a live session in Cloud Logging,
                // which is readable far more widely than the session store. Identify it, never print it.
                console.log(`Session for user ${user_id} expired. Deleting.`);
                UserSession.delete_from_firestore(user_id, access_token).catch(e => console.error("Error deleting expired session:", e));
                if (session.kind === USER_SESSION_KIND.ROOT) {
                    UserSession.delete_app_sessions_of_root(user_id, session.token_hash).catch(e => console.error("Error sweeping app sessions of an expired root:", e?.message));
                }

                if (session.kind === USER_SESSION_KIND.ROOT && req.body?.command === 'reconnect_by_wallet') {
                    console.log(`Allowing reconnect_by_wallet to proceed for expired session.`);
                    return session;
                }

                return false;
            }

            if (session.kind === USER_SESSION_KIND.ROOT) {
                session.parent_session = null;
                return session;
            }

            const parent = await UserSession.find_root_by_digest(user_id, session.parent);
            if (!parent || UserSession.is_expired(parent)) {
                console.log(`App session of user ${user_id} for app ${session.app_id}: its root session is ${parent ? 'expired' : 'gone'}. Deleting it and its siblings.`);
                UserSession.delete_app_sessions_of_root(user_id, session.parent).catch(e => console.error("Error sweeping orphaned app sessions:", e?.message));
                return false;
            }
            if (session.app_epoch !== appEpochOf(parent, session.app_id) || session.ceiling !== parent.ceiling) {
                console.log(`App session of user ${user_id} for app ${session.app_id}: revoked, or its ceiling differs from its root's. Deleting.`);
                UserSession.delete_from_firestore(user_id, access_token).catch(e => console.error("Error deleting revoked app session:", e));
                return false;
            }
            session.parent_session = UserSession.root_facts(parent);
            return session;

        } catch (e) {
            console.error("Error during authentication check:", e);
            return false;
        }
    }

    /**
     * End EVERY session of one user: the one owner of "log this account out everywhere". The sessions live at
     * FirestoreCollections.USER_SESSIONS(user_id) (UserOauthSession is the same collection), one doc per access token.
     * Deletes in batches until the collection is empty and returns how many docs it deleted. A store error propagates
     * (never a partial success reported as a count); a collection that never empties (something keeps minting) throws.
     * Irreversible: a deleted session cannot be restored.
     * @param {string} user_id
     * @returns {Promise<number>} sessions deleted
     */
    static async revoke_all_for_user(user_id) {
        if (!user_id || typeof user_id !== 'string') {
            throw new Error('UserSession.revoke_all_for_user: user_id is required.');
        }
        const db = new CacheFirestore();
        const collection = FirestoreCollections.USER_SESSIONS(user_id);
        let deleted = 0;
        for (let round = 0; round < SESSION_REVOKE_MAX_ROUNDS; round++) {
            const snap = await db._getCollectionRef(collection).limit(SESSION_REVOKE_BATCH).get();
            if (snap.empty) return deleted;
            const batch = db.db.batch();
            snap.docs.forEach((d) => batch.delete(d.ref));
            await batch.commit();
            deleted += snap.docs.length;
        }
        throw new Error(`UserSession.revoke_all_for_user: sessions of the account were still being created after ${SESSION_REVOKE_MAX_ROUNDS} delete rounds (${deleted} deleted); stop the minter and run it again.`);
    }

    /**
     * How many session docs one user holds (expired ones included, until something deletes them). Read-only.
     * @param {string} user_id
     * @returns {Promise<number>}
     */
    static async count_for_user(user_id) {
        if (!user_id || typeof user_id !== 'string') {
            throw new Error('UserSession.count_for_user: user_id is required.');
        }
        const snap = await new CacheFirestore()._getCollectionRef(FirestoreCollections.USER_SESSIONS(user_id)).get();
        return snap.docs.length;
    }

    /**
     * End one OAuth chain of one user: delete the user's ROOT sessions whose `issued_from.chain_id` is
     * `chain_id`, and their app sessions (the guarded sweep by `parent`; an app session of that chain whose
     * root is already gone is deleted too). One single-field equality query on the nested field per round (the
     * automatic single-field index covers a map subfield: no composite index, no exemption). Returns
     * { revoked: roots deleted, app_sessions: app sessions deleted }. A store error, or a delete that did not
     * happen, throws UserSessionStoreError (no document path, no token in it or in any log).
     * @param {string} user_id
     * @param {string} chain_id  1-128 of A-Z a-z 0-9 . _ : -
     */
    static async revoke_by_chain(user_id, chain_id) {
        if (typeof user_id !== 'string' || user_id.length === 0) {
            throw new UserSessionShapeError('user_id', 'revoke_by_chain needs a non-empty user_id');
        }
        if (typeof chain_id !== 'string' || !SESSION_CHAIN_ID_RE.test(chain_id)) {
            throw new UserSessionShapeError('chain_id', `revoke_by_chain needs a chain_id of 1-128 of [A-Za-z0-9._:-]`);
        }
        const db = new CacheFirestore();
        const collection = FirestoreCollections.USER_SESSIONS(user_id);
        let revoked = 0;
        let appSessions = 0;
        for (let round = 0; round < SESSION_CHAIN_MAX_ROUNDS; round++) {
            const rows = await db.get_docs_with_ids(collection, null, [['issued_from.chain_id', '==', chain_id]], null, SESSION_SWEEP_LIMIT);
            if (rows === null) throw new UserSessionStoreError('chain lookup', null);
            if (rows.length === 0) return { revoked, app_sessions: appSessions };
            const sweptParents = new Set();
            let progress = 0;
            for (const row of rows) {
                if (typeof row._id !== 'string' || !row._id || row.issued_from?.chain_id !== chain_id) continue;
                if (row.kind === USER_SESSION_KIND.ROOT) {
                    if (!(await UserSession.delete_from_firestore(user_id, row._id))) throw new UserSessionStoreError('chain revoke delete', null);
                    revoked += 1; progress += 1;
                    const digest = hashSessionToken(row._id);
                    sweptParents.add(digest);
                    appSessions += await UserSession.delete_app_sessions_of_root(user_id, digest);
                }
            }
            for (const row of rows) {
                if (row.kind !== USER_SESSION_KIND.APP || typeof row._id !== 'string' || !row._id || row.issued_from?.chain_id !== chain_id) continue;
                if (sweptParents.has(row.parent)) continue; // its root was swept above
                if (!(await UserSession.delete_from_firestore(user_id, row._id))) throw new UserSessionStoreError('chain revoke delete', null);
                appSessions += 1; progress += 1;
            }
            if (progress === 0) throw new UserSessionStoreError('chain revoke', 'no-progress'); // rows matched that cannot be deleted as sessions
        }
        throw new UserSessionStoreError('chain revoke', 'still-matching');
    }

    /**
     * The sessions one user holds by the provider that minted them: { total, by_provider: { <provider>: n } }.
     * Counts only (no token, no id). Read-only; a store error propagates.
     * @param {string} user_id
     */
    static async summarize_for_user(user_id) {
        if (!user_id || typeof user_id !== 'string') {
            throw new Error('UserSession.summarize_for_user: user_id is required.');
        }
        const snap = await new CacheFirestore()._getCollectionRef(FirestoreCollections.USER_SESSIONS(user_id)).get();
        const by_provider = {};
        for (const d of snap.docs) {
            const provider = d.data()?.provider || 'unknown';
            by_provider[provider] = (by_provider[provider] || 0) + 1;
        }
        return { total: snap.docs.length, by_provider };
    }
}

const SESSION_SWEEP_LIMIT = 500;
const SESSION_CHAIN_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const SESSION_CHAIN_MAX_ROUNDS = 100;
const SESSION_REVOKE_BATCH = 400;
const SESSION_REVOKE_MAX_ROUNDS = 1000;

async function get_results_from_bigquery(query, project_id) { return []; }

export {
    Firestore,
    FieldValue,
    Timestamp,
    publishMessage,
    UserSession,
    UserSessionShapeError,
    UserSessionStoreError,
    SESSION_ONLY_PROVIDERS,
    USER_SESSION_KIND,
    appEpochOf,
    USER_SESSION_FIELDS,
    normalizeUserSession,
    hashSessionToken,
    AuthProvider,
    OAuth2Provider,
    CacheFirestore,
    FirestoreCollections,
    FirestoreDocumentPath,
    Document,
    get_results_from_bigquery,
    Purchase
};
export { UserSession as UserOauthSession };
