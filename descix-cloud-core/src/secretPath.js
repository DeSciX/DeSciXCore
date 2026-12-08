/**
 * @descix/cloud-core/secret-path - THE public path of a document whose id is a credential.
 *
 * LEAF MODULE: imports only node:crypto, so a pure contract (platform-api's account-admin contract) and the
 * Firestore helpers (storageUtils) share ONE implementation.
 */
import { createHash } from 'node:crypto';

/**
 * `<collection>/redacted-<first 16 hex of sha256(id)>`: the only way a plan, receipt, log or error names a
 * document whose id is a credential (a session token, a device code, an auth code). The owner keeps the real
 * path privately.
 * @param {string} collection - the collection path (e.g. 'UserCache/<id>/Sessions', 'DeviceLoginRequests')
 * @param {string} id - the document id (the credential)
 */
export function secretPath(collection, id) {
    if (typeof collection !== 'string' || !collection || collection.startsWith('/') || collection.endsWith('/') || collection.split('/').length % 2 !== 1) {
        throw new TypeError(`secretPath: a collection path is required (got ${JSON.stringify(collection)})`);
    }
    if (typeof id !== 'string' || !id) throw new TypeError('secretPath: the document id is required');
    return `${collection}/redacted-${createHash('sha256').update(id).digest('hex').slice(0, 16)}`;
}
