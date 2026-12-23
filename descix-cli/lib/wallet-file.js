/**
 * Wallet File Manager
 * 
 * Self-contained wallet file management for CLI/MCP.
 * No service imports - pure file system operations.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import os from 'os';
import crypto from 'crypto';
import { constants as fsConstants } from 'fs';
import { getCredentialBlock, setCredentialBlock, stripFlatLogin, credentialKey, loginCommandFor, hasOlderFields, hasCredentialsMap, isLegacyWallet, credentialOrigins, CREDENTIALS_FIELD } from './wallet-environment.js';

/** The wallet file exists but cannot be read as a wallet (torn write, hand edit): named as such, with its REAL path. */
export class WalletCorruptError extends Error {
  constructor(realPath, reason) {
    super(`the wallet file ${realPath} is corrupt (${reason}). Run 'descix login' to write a new one; the corrupt file is left as it is.`);
    this.name = 'WalletCorruptError';
    this.code = 'WALLET_CORRUPT';
    this.walletPath = realPath;
  }
}

/** Whether this process already said that login fields beside a `credentials` map are ignored. */
let BESIDE_REPORTED = false;

/** The wallet lock could not be taken in time. */
export class WalletLockTimeoutError extends Error {
  constructor(message) { super(message); this.name = 'WalletLockTimeoutError'; this.code = 'WALLET_LOCK_TIMEOUT'; }
}

/** The wallet cannot be written: refused before a refresh token is spent. */
export class WalletNotWritableError extends Error {
  constructor(message) { super(message); this.name = 'WalletNotWritableError'; this.code = 'WALLET_NOT_WRITABLE'; }
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

export class WalletFileManager {
  /**
   * Get default wallet file path
   * Stores in user's home directory under .descix/wallet.json
   */
  static getDefaultWalletPath() {
    const homeDir = os.homedir();
    const descixDir = path.join(homeDir, '.descix');
    return path.join(descixDir, 'wallet.json');
  }

  /**
   * Get wallet file path from project root
   * Checks for .descix/wallet.json in current working directory
   */
  static getProjectWalletPath(projectRoot = process.cwd()) {
    return path.join(projectRoot, '.descix', 'wallet.json');
  }

  /**
   * Load wallet file from path
   * @param {string} walletPath - Path to wallet file
   * @returns {Promise<Object|null>} Wallet data, or null when there is no file
   * @throws {WalletCorruptError} when the file exists but is not a readable wallet (named, with its real path)
   */
  static async loadWalletFile(walletPath) {
    let data;
    try {
      data = await fs.readFile(walletPath, 'utf-8');
    } catch (error) {
      if (error.code === 'ENOENT') return null; // File doesn't exist
      throw error;
    }
    let walletData;
    try {
      walletData = JSON.parse(data);
    } catch (e) {
      throw new WalletCorruptError(await this.realWalletPath(walletPath), `not valid JSON: ${e.message}`);
    }

    // API_KEY is the vocabulary-aligned
    // ALIAS of the wallet signature (the durable headless bearer credential). Alias-only
    // (CEO §7 Q4): `signature` stays canonical on disk; a file authored with only
    // API_KEY is normalized on read.
    if (walletData && walletData.API_KEY && !walletData.signature) {
      walletData.signature = walletData.API_KEY;
    }

    const problems = this.walletFileProblems(walletData);
    if (problems.length > 0) {
      throw new WalletCorruptError(await this.realWalletPath(walletPath), problems.join('; '));
    }
    // Login fields beside a `credentials` map were written by an older CLI after this one: ignored, never used or sent.
    if (hasCredentialsMap(walletData) && hasOlderFields(walletData) && !BESIDE_REPORTED) {
      BESIDE_REPORTED = true;
      console.error(`[WalletFile] ${await this.realWalletPath(walletPath)} has an older CLI's login or identity fields at its top level beside its per-environment logins (an older descix CLI wrote it again). They are ignored and never used or sent; do not share one wallet.json between this CLI and an older one.`);
    }
    return walletData;
  }

  /**
   * Read for a reader that holds no lock: the in-place write fallback (no rename possible) truncates then writes, so
   * a reader can meet a half-written file. A corrupt answer is therefore asked once more under the lock, which only
   * returns when no writer is mid-write; a file still corrupt then is corrupt.
   */
  static async loadWalletFileSettled(walletPath) {
    try {
      return await this.loadWalletFile(walletPath);
    } catch (e) {
      if (e.code !== 'WALLET_CORRUPT') throw e;
      return this.withLock(walletPath, () => this.loadWalletFile(walletPath));
    }
  }

  /**
   * Write a LOGIN for `origin`: the login and the identity it carries (address, signature if issued, community, token,
   * email) as `origin`'s block, every OTHER origin's block kept exactly as it is, whatever address logs in (each
   * origin is its own account). One locked read-modify-write, so a renewal in another process cannot interleave.
   * Whatever an older CLI left at the top level (its login, identity, stamp) is REPLACED by this login: it was never
   * adopted, and its refresh chain is not revoked here (its environment is unknown and it is not this CLI's). A
   * corrupt existing file is kept beside the new one (`<real path>.corrupt-<ms>`, mode 600), because a login is the
   * repair for it.
   * @param {string} walletPath
   * @param {{ identity: object, origin: string, login: { userId, sessionToken, oauth? } }} args
   * @returns {Promise<{ keptOrigins: string[], corruptBackup: string|null, replacedOlderWallet: boolean, olderBackup: string|null, olderAddress: string|null }>}
   */
  static async saveLogin(walletPath, { identity, origin, login }) {
    if (!identity?.walletAddress || typeof identity.walletAddress !== 'string') {
      throw Object.assign(new Error(`refusing to write ${walletPath}: walletAddress is empty`), { code: 'WALLET_FILE_INVALID' });
    }
    return this.withLock(walletPath, async () => {
      let current = null;
      let corruptBackup = null;
      try {
        current = await this.loadWalletFile(walletPath);
      } catch (e) {
        if (e.code !== 'WALLET_CORRUPT') throw e;
        const real = await this.realWalletPath(walletPath);
        corruptBackup = `${real}.corrupt-${Date.now()}`;
        await fs.rename(real, corruptBackup);
        await fs.chmod(corruptBackup, 0o600); // it may hold tokens: never more readable than the wallet itself
      }
      const base = current ? { ...current } : {};
      const replacedOlderWallet = hasOlderFields(base);
      // The older file is kept whole before it is replaced (its identity and signature are not carried into the new
      // block): one backup per replacement, never more readable than the wallet itself.
      let olderBackup = null;
      let olderAddress = null;
      if (replacedOlderWallet) {
        const real = await this.realWalletPath(walletPath);
        olderBackup = `${real}.pre-6.0-${Date.now()}`;
        // Created exclusively at 0600 (never readable, even briefly) and written whole; a partial copy is removed.
        const bytes = await fs.readFile(real);
        const fh = await fs.open(olderBackup, 'wx', 0o600);
        try {
          await fh.writeFile(bytes);
          await fh.sync();
        } catch (e) {
          await fh.close().catch(() => {});
          await fs.unlink(olderBackup).catch(() => {});
          throw e;
        }
        await fh.close();
        const was = typeof base.walletAddress === 'string' ? base.walletAddress : null;
        if (was && was.toLowerCase() !== identity.walletAddress.toLowerCase()) olderAddress = was;
      }
      stripFlatLogin(base);
      const next = { ...base };
      setCredentialBlock(next, origin, { ...identity, ...login });
      await this.saveWalletFile(walletPath, next);
      const mine = credentialKey(origin);
      return { keptOrigins: credentialOrigins(next).filter((o) => o !== mine), corruptBackup, replacedOlderWallet, olderBackup, olderAddress };
    });
  }

  /**
   * Save wallet file to path
   * @param {string} walletPath - Path to save wallet file
   * @param {Object} walletData - Wallet data to save
   * @returns {Promise<boolean>} Success status
   */
  static async saveWalletFile(walletPath, walletData) {
    // THROWS on any failure, never returns false. Every caller used to await this and ignore the
    // boolean, so `descix login` printed "Login successful!" and a "saved to" path for a file that
    // was never written (measured on PROD 2026-09-16). A save that did not happen must stop the
    // caller.
    const problems = this.walletFileProblems(walletData);
    if (problems.length > 0) {
      throw Object.assign(new Error(`refusing to write ${walletPath}: ${problems.join('; ')}`), { code: 'WALLET_FILE_INVALID' });
    }

    // keep the API_KEY alias mirrored to the canonical signature so the on-disk file self-documents
    // the alias (alias-only rename); a wallet with no signature carries no alias.
    if (walletData.signature) walletData.API_KEY = walletData.signature;
    else delete walletData.API_KEY;

    await fs.mkdir(path.dirname(walletPath), { recursive: true });
    await this.writeFileAtomic(walletPath, JSON.stringify(walletData, null, 2));
    return true;
  }

  /**
   * The REAL path of a wallet file: symlinks resolved. Several workspaces may share one wallet by symlink, and
   * every write and every lock must act on the one real file: renaming a temp file over a symlink would replace
   * the LINK with a regular file (un-sharing the wallet, so the other workspaces keep a refresh token the first
   * renewal has spent), and a lock keyed on the link path would not exclude a renewal through another link.
   * A path that does not exist yet resolves its directory and keeps the file name.
   * @param {string} walletPath
   * @returns {Promise<string>}
   */
  static async realWalletPath(walletPath, depth = 0) {
    try {
      return await fs.realpath(walletPath);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      // A DANGLING symlink (its target does not exist yet): the wallet is the target, never the link.
      try {
        const st = await fs.lstat(walletPath);
        if (st.isSymbolicLink() && depth < 8) {
          return this.realWalletPath(path.resolve(path.dirname(walletPath), await fs.readlink(walletPath)), depth + 1);
        }
      } catch (e3) { if (e3.code !== 'ENOENT') throw e3; }
      try {
        return path.join(await fs.realpath(path.dirname(walletPath)), path.basename(walletPath));
      } catch (e2) {
        if (e2.code === 'ENOENT') return walletPath; // not even the directory: nothing to resolve
        throw e2;
      }
    }
  }

  /**
   * Can a write to this wallet succeed? Checked BEFORE a refresh token is spent: a refresh consumes the token
   * at the server, and if the rotated pair then cannot be written the chain is lost. The real file must be
   * writable (the in-place fallback) or, for the atomic write, its directory must allow a temp file and a rename.
   * Throws WalletNotWritableError naming the path and the cause; a wallet that does not exist yet passes if its
   * directory is writable.
   */
  static async assertWritable(walletPath) {
    const real = await this.realWalletPath(walletPath);
    let fileWritable = false;
    try { await fs.access(real, fsConstants.W_OK); fileWritable = true; } catch (e) { if (e.code !== 'ENOENT' && e.code !== 'EACCES' && e.code !== 'EPERM' && e.code !== 'EROFS') throw e; }
    let dirWritable = false;
    try { await fs.access(path.dirname(real), fsConstants.W_OK); dirWritable = true; } catch { /* not writable */ }
    if (!fileWritable && !dirWritable) {
      throw new WalletNotWritableError(`the wallet ${real} cannot be written (neither the file nor its directory is writable); nothing was refreshed`);
    }
  }

  /**
   * Write `text` to the wallet at `filePath` so that a crash at ANY point leaves either the old file or the new
   * one, never a truncated one: the bytes go to a temp file BESIDE THE REAL FILE (symlinks resolved; the link
   * itself is never replaced), mode 600, fsynced, and renamed over it; then the directory is fsynced. A
   * wallet.json holds a rotating OAuth refresh token: a torn write loses it, and the next refresh is refused as
   * a reuse, which revokes the whole chain.
   *
   * Where a rename onto the file is impossible (a single-file bind mount: EBUSY; a different device: EXDEV;
   * filesystems that refuse it: EPERM, ENOTSUP) it falls back to an IN-PLACE write with fsync, under the same
   * lock: still consistent against other CLI processes, but NOT crash-atomic (a crash mid-write can leave a
   * truncated file). That reduced guarantee is the price of a file that cannot be renamed.
   */
  static async writeFileAtomic(filePath, text) {
    const real = await this.realWalletPath(filePath);
    const dir = path.dirname(real);
    const tmp = `${real}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    let handle;
    try {
      handle = await fs.open(tmp, 'wx', 0o600);
      await handle.writeFile(text);
      await handle.sync();
      await handle.close();
      handle = null;
      try {
        await fs.rename(tmp, real);
      } catch (e) {
        if (!['EBUSY', 'EXDEV', 'EPERM', 'ENOTSUP', 'EACCES'].includes(e.code)) throw e;
        await fs.unlink(tmp).catch(() => {});
        const h = await fs.open(real, 'w', 0o600);
        try { await h.writeFile(text); await h.sync(); } finally { await h.close(); }
        return;
      }
      await this._fsyncDir(dir);
    } catch (e) {
      if (handle) await handle.close().catch(() => {});
      await fs.unlink(tmp).catch(() => {});
      throw e;
    }
  }

  /** fsync a directory so a rename survives a crash. Platforms that cannot open a directory skip it. */
  static async _fsyncDir(dir) {
    let h;
    try {
      h = await fs.open(dir, 'r');
      await h.sync();
    } catch (e) {
      if (!['EISDIR', 'EINVAL', 'EPERM', 'ENOTSUP', 'EBADF'].includes(e.code)) throw e;
    } finally {
      if (h) await h.close().catch(() => {});
    }
  }

  /**
   * Run `fn` holding the wallet's lock: a lockfile `<REAL wallet path>.lock` created exclusively next to the
   * real file (so every path to one wallet, symlinks included, takes the same lock). The OAuth refresh token
   * rotates on use and a reused one revokes the chain, so every writer of one wallet.json (renewals, login,
   * logout) takes turns: whoever holds the lock acts, and the others re-read the file after they get it (fn
   * re-reads; the lock does not).
   *
   * THE LOCK IS NEVER BROKEN WHILE ITS HOLDER MAY BE ALIVE. It records the holder's pid and host, and its holder
   * touches it every `heartbeatMs` while it holds it. A waiter breaks a lock only when (a) the holder is on this
   * host and its pid is not alive, or (b) the holder is on another host (or unknown) and the lock has not been
   * touched for `staleMs` (many heartbeats). A live holder on this host is waited for however long it takes, up
   * to the waiter's `timeoutMs`, then WalletLockTimeoutError.
   * @param {string} walletPath
   * @param {() => Promise<T>} fn
   * @param {{ staleMs?: number, timeoutMs?: number, pollMs?: number, heartbeatMs?: number }} [opts]
   * @returns {Promise<T>}
   */
  static async withLock(walletPath, fn, { staleMs = 60000, timeoutMs = 150000, pollMs = 50, heartbeatMs = 5000 } = {}) {
    const real = await this.realWalletPath(walletPath);
    const lockPath = `${real}.lock`;
    const token = `${process.pid}:${crypto.randomBytes(8).toString('hex')}`;
    const started = Date.now();
    await fs.mkdir(path.dirname(real), { recursive: true });
    for (;;) {
      try {
        const h = await fs.open(lockPath, 'wx', 0o600);
        await h.writeFile(JSON.stringify({ pid: process.pid, host: os.hostname(), token, at: new Date().toISOString() }));
        await h.close();
        break;
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        if (await this._breakLockIfStale(lockPath, staleMs)) continue;
        if (Date.now() - started > timeoutMs) {
          throw new WalletLockTimeoutError(`the wallet lock ${lockPath} is held ${await this._describeHolder(lockPath)}; waited ${Math.round(timeoutMs / 1000)}s`);
        }
        await new Promise((r) => setTimeout(r, pollMs));
      }
    }
    const beat = setInterval(() => {
      const now = new Date();
      fs.utimes(lockPath, now, now).catch(() => {});
    }, heartbeatMs);
    beat.unref();
    try {
      return await fn();
    } finally {
      clearInterval(beat);
      try {
        const held = JSON.parse(await fs.readFile(lockPath, 'utf-8'));
        if (held.token === token) await fs.unlink(lockPath);
      } catch { /* already gone */ }
    }
  }

  /** "by pid N on HOST since Ns ago" for a lock file (what a person needs to decide whether to remove it). */
  static async _describeHolder(lockPath) {
    try {
      const held = JSON.parse(await fs.readFile(lockPath, 'utf-8'));
      const since = held.at ? Math.round((Date.now() - Date.parse(held.at)) / 1000) : null;
      return `by pid ${held.pid ?? 'unknown'} on ${held.host ?? 'an unknown host'}${since !== null && !Number.isNaN(since) ? `, taken ${since}s ago` : ''}`;
    } catch {
      return 'by a process whose details cannot be read';
    }
  }

  /**
   * True when the lock was judged dead and has been removed (see withLock for the rule). A lock whose holder is
   * alive on this host is never broken, whatever its age.
   */
  static async _breakLockIfStale(lockPath, staleMs) {
    let st;
    try { st = await fs.stat(lockPath); } catch (e) { return e.code === 'ENOENT'; } // gone: retry at once
    let held = null;
    try { held = JSON.parse(await fs.readFile(lockPath, 'utf-8')); } catch { /* half-written: judged by age */ }
    const sameHost = held?.host === os.hostname();
    const alive = Number.isInteger(held?.pid) && sameHost ? pidAlive(held.pid) : null; // null: cannot tell
    const old = Date.now() - st.mtimeMs > staleMs;
    const dead = alive === false || (alive === null && old);
    if (!dead) return false;
    // Remove only the file we judged: if it was replaced meanwhile the unlink would break a live lock, so re-stat first.
    try {
      const again = await fs.stat(lockPath);
      if (again.ino !== st.ino) return true; // replaced by a new holder: not ours to break, retry
      await fs.unlink(lockPath);
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
    return true;
  }

  /**
   * Validate wallet file structure
   * @param {Object} walletData - Wallet data to validate
   * @returns {boolean} True if valid
   */
  static validateWalletFile(walletData) {
    return this.walletFileProblems(walletData).length === 0;
  }

  /**
   * Every reason `walletData` is not a usable credential, named by FIELD, never by value — the
   * messages are printed, and a signature is a credential. Empty array = valid. The signature is optional; the
   * address and signature are validated in every per-origin block as well as at the top level.
   * tokenSymbol and communityId are optional (may be absent in multi-community mode).
   * @param {Object} walletData
   * @returns {string[]}
   */
  static walletFileProblems(walletData) {
    if (!walletData || typeof walletData !== 'object' || Array.isArray(walletData)) {
      return ['the credential is not an object'];
    }
    const problems = [];
    const checkIdentity = (where, o) => {
      if (o.walletAddress != null) {
        if (typeof o.walletAddress !== 'string' || !o.walletAddress) problems.push(`${where}walletAddress is empty`);
        else if (!/^0x[a-fA-F0-9]{40}$/.test(o.walletAddress)) problems.push(`${where}walletAddress is not a 0x-prefixed 40-hex-digit address`);
      }
      // `signature` is OPTIONAL: it was the credential a session was once minted from, and the platform no
      // longer delivers it to a login. A login that carries one keeps it (the local dev service reads it); a
      // present value must still be a string.
      if (o.signature != null && typeof o.signature !== 'string') problems.push(`${where}signature is not a string`);
    };
    const blocks = walletData[CREDENTIALS_FIELD];
    if (blocks !== undefined) {
      if (blocks === null || typeof blocks !== 'object' || Array.isArray(blocks)) {
        problems.push('credentials is not an object');
      } else {
        for (const [origin, block] of Object.entries(blocks)) {
          if (block === null || typeof block !== 'object' || Array.isArray(block)) problems.push(`credentials[${origin}] is not an object`);
          else checkIdentity(`credentials[${origin}].`, block);
        }
      }
    }
    // A wallet with no per-origin block (the pre-per-origin shape, or an identity-only file) is identified at the top level.
    const hasBlocks = blocks && typeof blocks === 'object' && !Array.isArray(blocks) && Object.keys(blocks).length > 0;
    if (!hasBlocks && walletData.walletAddress == null) problems.push('walletAddress is empty');
    checkIdentity('', walletData);
    return problems;
  }

  /**
   * Is the stored session known to be over? `expiresAt` is the SERVER's `expires_at` of the session
   * (written by a renewal); a login stores none (the device login does not report one), so a missing
   * `expiresAt` is UNKNOWN, not expired: the server answers 401 and the renewal takes over. An
   * unparseable one is expired.
   * @param {Object} walletData - Wallet data with expiresAt field
   * @returns {boolean} True if known to be expired
   */
  static isSessionExpired(walletData) {
    if (!walletData) return true;
    if (!walletData.expiresAt) return false; // unknown
    const expiresAt = new Date(walletData.expiresAt);
    if (Number.isNaN(expiresAt.getTime())) return true;
    return new Date() >= expiresAt;
  }

  /**
   * Does the wallet hold a session for `origin` that is not known to be over? Only that origin's block is looked at.
   * @param {Object} walletData - Wallet data
   * @param {string} origin - the origin the command resolved
   */
  static hasValidSession(walletData, origin) {
    const block = walletData ? getCredentialBlock(walletData, origin) : null;
    if (!block || !block.sessionToken || !block.userId) return false;
    return !this.isSessionExpired(block);
  }

  /**
   * The api-client's credentials object for a wallet file's data AT ONE ORIGIN: the ONE mapping from the stored
   * names to the in-memory ones. The session, its expiry, the OAuth chain and the user id come from `origin`'s
   * block only; a wallet with no block for it yields NO session and `login: { missing, legacy, origin }`, which the
   * renewal turns into "run descix login --env <env>". `walletAddress` and `signature` are identity facts (the
   * local dev service is handed them by `descix serve`); they are NOT a session credential and are never sent as one.
   * `sessionExpiresAt` is the SERVER's expires_at of the stored session, or null when a login stored none.
   */
  static toCredentials(walletData, origin) {
    const block = getCredentialBlock(walletData, origin);
    if (!block) {
      // No login for this origin: no session, no OAuth chain and NO identity either (a wallet address belongs to an
      // origin's account; nothing at the top level is authoritative).
      return {
        userId: null, accessToken: null, sessionExpiresAt: null, oauth: null,
        walletAddress: null, signature: null, communityId: null, tokenSymbol: null,
        login: { missing: true, legacy: isLegacyWallet(walletData), origin: credentialKey(origin), command: loginCommandFor(origin), otherOrigins: credentialOrigins(walletData) },
      };
    }
    return {
      userId: block.userId || null,
      accessToken: block.sessionToken || null,
      sessionExpiresAt: block.expiresAt || null,
      oauth: block.oauth || null,
      walletAddress: block.walletAddress || null,
      signature: block.signature || null,
      communityId: block.communityId || null,
      tokenSymbol: block.tokenSymbol || null,
      login: null,
    };
  }

  /**
   * Get wallet path for a workspace root
   * Wallet is ALWAYS at {workspaceRoot}/.descix/wallet.json
   * 
   * @param {string} workspaceRoot - Workspace root directory
   * @returns {string} Path to wallet file
   */
  static getWalletPath(workspaceRoot) {
    return path.join(workspaceRoot, '.descix', 'wallet.json');
  }

  /**
   * Load wallet from workspace root
   * This is the primary method - wallet is always at {workspaceRoot}/.descix/wallet.json
   * 
   * @param {string} workspaceRoot - Workspace root directory
   * @returns {Promise<Object|null>} Wallet data or null if not found
   */
  static async loadFromWorkspace(workspaceRoot) {
    const walletPath = this.getWalletPath(workspaceRoot);
    return await this.loadWalletFile(walletPath);
  }

  /**
   * Save wallet to workspace root
   * 
   * @param {string} workspaceRoot - Workspace root directory
   * @param {Object} walletData - Wallet data to save
   * @returns {Promise<boolean>} Success status
   */
  static async saveToWorkspace(workspaceRoot, walletData) {
    const walletPath = this.getWalletPath(workspaceRoot);
    return await this.saveWalletFile(walletPath, walletData);
  }

  /**
   * @deprecated Use loadFromWorkspace() instead
   * Find wallet file - now just checks workspace root and home directory
   * @param {string} workspaceRoot - Workspace root directory (required)
   * @returns {Promise<string|null>} Path to wallet file or null if not found
   */
  static async findWalletFile(workspaceRoot = null) {
    // If workspace root provided, use it
    if (workspaceRoot) {
      const walletPath = this.getWalletPath(workspaceRoot);
      try {
        await fs.access(walletPath);
        return walletPath;
      } catch (error) {
        // Not found in workspace
      }
    }

    // Fallback to home directory (for initial setup before workspace exists)
    const homePath = this.getDefaultWalletPath();
    try {
      await fs.access(homePath);
      return homePath;
    } catch (error) {
      // Not found in home
    }

    return null;
  }

  /**
   * Create wallet file from wallet data
   * @param {Object} walletData - Wallet data { walletAddress, signature, tokenSymbol, communityId }
   * @param {string} preferredPath - Preferred path (optional, will use default if not provided)
   * @returns {Promise<string|null>} Path to saved wallet file or null on error
   */
  static async createWalletFile(walletData, preferredPath = null) {
    const walletPath = preferredPath || this.getDefaultWalletPath();
    await this.saveWalletFile(walletPath, walletData);
    return walletPath;
  }
}

export default WalletFileManager;

