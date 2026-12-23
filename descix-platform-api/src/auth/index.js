/**
 * @descix/platform-api - Auth module
 *
 * Session management, email verification, and user migration utilities.
 */

export { createUserSession, mintHostSession, deriveAppSession, revokeAppSession, AppSessionError, AppSessionRefusal, MAX_APP_SESSIONS_PER_ROOT, REVOKE_USER_SCAN_LIMIT } from './session.js';
export { sendEmailVerification, verifyEmailCode, assertEmailVerifiedFor, EmailVerificationRefusal } from './emailVerification.js';
export { migrateUserIfNeeded } from './migration.js';
