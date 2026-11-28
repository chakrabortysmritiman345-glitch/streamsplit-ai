import fs from 'node:fs';
import path from 'node:path';
import { getApps, initializeApp, type App } from 'firebase-admin/app';
import { getAuth, type Auth, type DecodedIdToken } from 'firebase-admin/auth';
import type { FirebaseAuthCapabilityStatus } from '../../src/types/streamsplit.ts';
import { isFirebaseAdminPrivilegedEnabled } from '../config.ts';
import { logStructured } from '../logger.ts';
import type { IdentityProviderAdapter, VerifiedExternalIdentity } from './identityProvider.ts';

interface FirebaseAppletConfig {
  projectId: string;
  authDomain?: string;
  appId?: string;
  apiKey?: string;
}

export type FirebaseTokenVerifierFn = (
  idToken: string,
  checkRevoked: boolean
) => Promise<VerifiedExternalIdentity>;

let cachedConfig: FirebaseAppletConfig | null | undefined;
let firebaseAdminApp: App | null = null;
let testVerifierOverride: FirebaseTokenVerifierFn | null = null;

export function loadFirebaseAppletConfig(): FirebaseAppletConfig | null {
  if (cachedConfig !== undefined) return cachedConfig;
  const configPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
  try {
    if (!fs.existsSync(configPath)) {
      cachedConfig = null;
      return null;
    }
    const raw = fs.readFileSync(configPath, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<FirebaseAppletConfig>;
    if (!parsed.projectId || typeof parsed.projectId !== 'string') {
      cachedConfig = null;
      return null;
    }
    cachedConfig = {
      projectId: parsed.projectId,
      authDomain: parsed.authDomain,
      appId: parsed.appId,
      apiKey: parsed.apiKey,
    };
    return cachedConfig;
  } catch (err) {
    logStructured('warn', 'firebase_config_read_failed', {
      error: (err as Error).message,
    });
    cachedConfig = null;
    return null;
  }
}

function getFirebaseAdminAuth(): Auth {
  const cfg = loadFirebaseAppletConfig();
  const projectId = process.env.FIREBASE_PROJECT_ID?.trim() || cfg?.projectId;
  if (!projectId) {
    throw new Error('Firebase Auth is not configured: missing firebase-applet-config.json or FIREBASE_PROJECT_ID.');
  }

  if (!firebaseAdminApp) {
    const existing = getApps();
    if (existing.length > 0) {
      firebaseAdminApp = existing[0];
    } else {
      // Safe non-privileged initialization: projectId alone is sufficient for
      // verifyIdToken(token, false) using Google public JWK certificates without IAM roles.
      firebaseAdminApp = initializeApp({ projectId });
    }
  }
  return getAuth(firebaseAdminApp);
}

function decodeToVerifiedIdentity(decoded: DecodedIdToken): VerifiedExternalIdentity {
  const email = (decoded.email || '').trim().toLowerCase();
  if (!email) {
    throw new Error('Verified Firebase identity token does not contain an email claim.');
  }
  const secondFactor =
    typeof decoded.firebase?.sign_in_second_factor === 'string' &&
    decoded.firebase.sign_in_second_factor.trim().length > 0
      ? decoded.firebase.sign_in_second_factor.trim()
      : null;

  return {
    provider: 'firebase',
    providerUid: decoded.uid,
    email,
    emailVerified: Boolean(decoded.email_verified),
    displayName:
      (typeof decoded.name === 'string' && decoded.name.trim()) ||
      email.split('@')[0] ||
      'Workspace User',
    signInProvider: decoded.firebase?.sign_in_provider || 'firebase',
    authTimeSec: typeof decoded.auth_time === 'number' ? decoded.auth_time : decoded.iat || Math.floor(Date.now() / 1000),
    issuedAtSec: typeof decoded.iat === 'number' ? decoded.iat : Math.floor(Date.now() / 1000),
    mfaVerified: Boolean(secondFactor),
    mfaFactors: secondFactor ? [secondFactor] : [],
  };
}

/**
 * Test-only hook for verifying Firebase auth flows in isolated test runs without live Google IAM calls.
 */
export function setFirebaseVerifierForTesting(verifier: FirebaseTokenVerifierFn | null): void {
  testVerifierOverride = verifier;
}

export class FirebaseIdentityProvider implements IdentityProviderAdapter {
  readonly providerType = 'firebase' as const;

  isConfigured(): boolean {
    return Boolean(process.env.FIREBASE_PROJECT_ID?.trim() || loadFirebaseAppletConfig()?.projectId);
  }

  /**
   * Verifies a Firebase ID token.
   * By default uses checkRevoked=false (signature, expiry, project audience via Google public keys —
   * zero IAM permissions required). Only enables checkRevoked=true when
   * STREAMSPLIT_FIREBASE_ADMIN_PRIVILEGED_MODE=true is explicitly opted in after IAM grants.
   */
  async verifyIdToken(
    idToken: string,
    options?: { checkRevoked?: boolean }
  ): Promise<VerifiedExternalIdentity> {
    const privilegedEnabled = isFirebaseAdminPrivilegedEnabled();
    const checkRevoked = Boolean(options?.checkRevoked) && privilegedEnabled;

    if (testVerifierOverride) {
      return testVerifierOverride(idToken, checkRevoked);
    }

    const auth = getFirebaseAdminAuth();
    const decoded = await auth.verifyIdToken(idToken, checkRevoked);
    return decodeToVerifiedIdentity(decoded);
  }

  /**
   * Prepared privileged hook: creates a Firebase Admin session cookie.
   * Gated behind STREAMSPLIT_FIREBASE_ADMIN_PRIVILEGED_MODE=true / STREAMSPLIT_FIREBASE_ADMIN_SESSION_COOKIES=true
   * so the application never attempts privileged IAM operations until roles/firebaseauth.admin is granted.
   */
  async createPrivilegedSessionCookie(idToken: string, expiresInMs: number): Promise<string> {
    if (!isFirebaseAdminPrivilegedEnabled()) {
      const err = new Error(
        'Firebase Admin session cookies are disabled until roles/firebaseauth.admin is granted and STREAMSPLIT_FIREBASE_ADMIN_PRIVILEGED_MODE=true is configured.'
      );
      (err as Error & { code?: string }).code = 'FIREBASE_ADMIN_IAM_NOT_ENABLED';
      throw err;
    }
    const auth = getFirebaseAdminAuth();
    return auth.createSessionCookie(idToken, { expiresIn: expiresInMs });
  }

  /**
   * Prepared privileged hook: verifies a Firebase Admin session cookie with revocation checking.
   */
  async verifyPrivilegedSessionCookie(sessionCookie: string): Promise<VerifiedExternalIdentity> {
    if (!isFirebaseAdminPrivilegedEnabled()) {
      const err = new Error(
        'Firebase Admin session cookie verification is disabled until roles/firebaseauth.viewer or roles/firebaseauth.admin is granted and STREAMSPLIT_FIREBASE_ADMIN_PRIVILEGED_MODE=true is configured.'
      );
      (err as Error & { code?: string }).code = 'FIREBASE_ADMIN_IAM_NOT_ENABLED';
      throw err;
    }
    const auth = getFirebaseAdminAuth();
    const decoded = await auth.verifySessionCookie(sessionCookie, true);
    return decodeToVerifiedIdentity(decoded);
  }

  /**
   * Prepared privileged hook: revokes Firebase refresh tokens for a UID across all devices.
   * Returns false (safe no-op) when privileged IAM mode is not enabled; StreamSplit's own
   * server-side session store still immediately revokes all active StreamSplit sessions.
   */
  async revokeExternalRefreshTokensIfEnabled(firebaseUid: string): Promise<boolean> {
    if (!isFirebaseAdminPrivilegedEnabled() || !firebaseUid) {
      return false;
    }
    const auth = getFirebaseAdminAuth();
    await auth.revokeRefreshTokens(firebaseUid);
    return true;
  }

  getCapabilityStatus(): FirebaseAuthCapabilityStatus {
    const cfg = loadFirebaseAppletConfig();
    const projectId = process.env.FIREBASE_PROJECT_ID?.trim() || cfg?.projectId || null;
    const privilegedEnabled = isFirebaseAdminPrivilegedEnabled();
    const adminSessionCookies =
      (process.env.STREAMSPLIT_FIREBASE_ADMIN_SESSION_COOKIES || '').trim().toLowerCase() === 'true';
    const mfaProviderReady =
      (process.env.STREAMSPLIT_FIREBASE_MFA_ENABLED || '').trim().toLowerCase() === 'true';

    return {
      configured: Boolean(projectId),
      project_id: projectId,
      auth_domain: cfg?.authDomain || (projectId ? `${projectId}.firebaseapp.com` : null),
      id_token_verification_ready: Boolean(projectId),
      admin_privileged_mode_enabled: privilegedEnabled,
      admin_session_cookies_enabled: privilegedEnabled && adminSessionCookies,
      token_revocation_check_enabled: privilegedEnabled,
      mfa_provider_ready: mfaProviderReady,
      required_iam_roles: [
        'roles/firebaseauth.viewer (for verifyIdToken(token, true) / verifySessionCookie(cookie, true) revocation checks)',
        'roles/firebaseauth.admin (for createSessionCookie, revokeRefreshTokens, and server-side user management)',
      ],
      notes: privilegedEnabled
        ? 'Privileged Firebase Admin mode is enabled. Ensure the runtime service account holds roles/firebaseauth.admin on the Firebase project.'
        : 'Operating in non-privileged IAM-safe mode: Firebase ID tokens are verified via public Google keys (checkRevoked=false) and sessions are enforced by StreamSplit HttpOnly server sessions with full server-side revocation. Grant roles/firebaseauth.admin and set STREAMSPLIT_FIREBASE_ADMIN_PRIVILEGED_MODE=true to activate Firebase Admin session cookies and external refresh-token revocation.',
    };
  }
}

export const firebaseIdentityProvider = new FirebaseIdentityProvider();
