import type { Express } from 'express';
import type {
  AuthSecurityStatus,
  Organisation,
} from '../../src/types/streamsplit.ts';
import {
  appendOrgActivity,
  attachPendingInvitesForUser,
  authenticateRequestDetailed,
  clearSessionCookie,
  enrichMemberships,
  getUserActiveSessions,
  issueServerSession,
  markSessionReauthenticated,
  requireAuth,
  requireOrgRole,
  revokeAllUserSessions,
  slugifyOrgName,
  toPublicUser,
  validateCsrfForCookieRequest,
  verifyPassword,
  type AuthenticatedRequest,
} from '../authService.ts';
import {
  isLegacyLocalAuthAllowed,
  isMigrationWindowActive,
  isProductionMode,
  isStandaloneModeAllowed,
} from '../config.ts';
import { logStructured } from '../logger.ts';
import { createRateLimiter } from '../middleware/hardening.ts';
import {
  generateId,
  readProductDbAsync,
  transactProductDb,
  type StoredUserRecord,
} from '../productStore.ts';
import { seedSandboxContractsForOrg } from '../sandboxSeeder.ts';
import { firebaseIdentityProvider } from './firebaseProvider.ts';
import { enterpriseOidcProvider } from './identityProvider.ts';

const VALID_ORG_TYPES: Organisation['org_type'][] = ['studio', 'creator', 'production', 'agency'];

const phase7AuthRateLimiter = createRateLimiter({
  name: 'phase7_auth',
  windowMs: 60_000,
  maxRequests: Number(process.env.STREAMSPLIT_AUTH_RATE_LIMIT_MAX || 25),
});

export function registerPhase7AuthRoutes(app: Express): void {
  // 1. Authenticated Security, Session & MFA Readiness Inspection
  app.get('/api/auth/security-status', requireAuth, async (req: AuthenticatedRequest, res, next) => {
    try {
      const auth = req.auth!;
      const firebaseCap = firebaseIdentityProvider.getCapabilityStatus();
      const status: AuthSecurityStatus = {
        user: auth.user,
        auth_method: auth.authMethod,
        session_mode: firebaseCap.admin_session_cookies_enabled
          ? 'firebase_admin_session_cookie'
          : 'server_httponly_session',
        legacy_local_auth_allowed: isLegacyLocalAuthAllowed(),
        standalone_mode_allowed: isStandaloneModeAllowed(),
        migration_window_active: isMigrationWindowActive(),
        firebase: firebaseCap,
        oidc_configured: enterpriseOidcProvider.isConfigured(),
        active_sessions: await getUserActiveSessions(auth.user.id, auth.sessionId),
      };
      res.json({
        ...status,
        csrfToken: auth.csrfToken,
      });
    } catch (err) {
      next(err);
    }
  });

  // 2. Firebase ID Token -> Server-Managed HttpOnly Session Cookie Exchange
  app.post('/api/auth/firebase/session', phase7AuthRateLimiter, async (req, res, next) => {
    try {
      const { idToken, orgName, orgType, isSandbox, seedSandbox } = (req.body || {}) as {
        idToken?: string;
        orgName?: string;
        orgType?: Organisation['org_type'];
        isSandbox?: boolean;
        seedSandbox?: boolean;
      };

      if (typeof idToken !== 'string' || idToken.trim().length < 20) {
        res.status(400).json({
          error: 'A valid Firebase ID token is required.',
          code: 'INVALID_ID_TOKEN',
        });
        return;
      }

      if (!firebaseIdentityProvider.isConfigured()) {
        res.status(503).json({
          error: 'Firebase Authentication is not configured on this server.',
          code: 'FIREBASE_AUTH_NOT_CONFIGURED',
        });
        return;
      }

      let identity;
      try {
        identity = await firebaseIdentityProvider.verifyIdToken(idToken.trim());
      } catch (err) {
        logStructured('warn', 'firebase_id_token_verification_failed', {
          error: (err as Error).message,
        });
        res.status(401).json({
          error: 'Firebase ID token verification failed. Please sign in again.',
          code: 'INVALID_FIREBASE_TOKEN',
        });
        return;
      }

      const db = await readProductDbAsync();
      const existingByUid = db.users.find((u) => u.firebase_uid === identity.providerUid);

      if (existingByUid) {
        const accountStatus = existingByUid.account_status || 'ACTIVE';
        if (accountStatus === 'DISABLED') {
          res.status(403).json({
            error: 'This user account has been disabled.',
            code: 'ACCOUNT_DISABLED',
          });
          return;
        }
        if (accountStatus === 'SUSPENDED') {
          res.status(403).json({
            error: 'This user account is suspended.',
            code: 'ACCOUNT_SUSPENDED',
          });
          return;
        }

        const updatedUser = await transactProductDb<StoredUserRecord>((mutable) => {
          const target = mutable.users.find((u) => u.id === existingByUid.id);
          if (!target) return existingByUid;
          target.email_verified = Boolean(target.email_verified || identity.emailVerified);
          if (identity.mfaVerified) {
            target.mfa_enrolled = true;
            const mergedFactors = Array.from(
              new Set([...(target.mfa_factors || []), ...identity.mfaFactors])
            );
            target.mfa_factors = mergedFactors;
          }
          target.last_login_at = new Date().toISOString();
          return { ...target };
        });

        // External identities only claim pending org invitations once email is verified
        await attachPendingInvitesForUser(updatedUser, { requireVerifiedEmail: true });

        const freshDb = await readProductDbAsync();
        const memberships = enrichMemberships(freshDb, updatedUser.id);
        const { session, csrfToken, bearerToken } = await issueServerSession(req, res, {
          user: updatedUser,
          provider: 'firebase',
          mfaVerified: identity.mfaVerified,
          mfaFactors: identity.mfaFactors,
        });

        res.json({
          user: toPublicUser(updatedUser),
          memberships,
          activeOrgId:
            memberships.find((m) => (m.membership_status || 'ACTIVE') === 'ACTIVE')?.org_id ||
            memberships[0]?.org_id ||
            null,
          csrfToken,
          sessionId: session.id,
          authMethod: 'cookie',
          ...(!isProductionMode() ? { token: bearerToken } : {}),
        });
        return;
      }

      // Check for an existing unlinked account with the same email -> NEVER auto-merge!
      const existingByEmail = db.users.find(
        (u) => u.email.toLowerCase() === identity.email.toLowerCase()
      );
      if (existingByEmail) {
        if (!identity.emailVerified) {
          res.status(403).json({
            error:
              'Verify your email address with Firebase before linking to an existing StreamSplit account.',
            code: 'EMAIL_VERIFICATION_REQUIRED',
          });
          return;
        }
        const status = existingByEmail.account_status || 'ACTIVE';
        if (status === 'DISABLED' || status === 'SUSPENDED') {
          res.status(403).json({
            error: `Existing account is ${status.toLowerCase()} and cannot be linked.`,
            code: status === 'DISABLED' ? 'ACCOUNT_DISABLED' : 'ACCOUNT_SUSPENDED',
          });
          return;
        }
        res.status(409).json({
          error:
            'An existing StreamSplit workspace account uses this email. Confirm ownership of your existing account to link it safely to Firebase Auth without losing your workspace history.',
          code: 'ACCOUNT_LINK_REQUIRED',
          email: identity.email,
          migrationWindowActive: isMigrationWindowActive(),
        });
        return;
      }

      // Create new native Firebase workspace user with internal USR-* ID
      const nowIso = new Date().toISOString();
      const userId = generateId('USR');
      const cleanOrgName = (typeof orgName === 'string' ? orgName : '').trim();

      const created = await transactProductDb((mutable) => {
        if (mutable.users.some((u) => u.email.toLowerCase() === identity.email.toLowerCase())) {
          throw new Error('EMAIL_CONFLICT');
        }
        if (mutable.users.some((u) => u.firebase_uid === identity.providerUid)) {
          throw new Error('UID_CONFLICT');
        }

        const userRecord: StoredUserRecord = {
          id: userId,
          email: identity.email,
          name: identity.displayName,
          password_hash: '',
          password_salt: '',
          created_at: nowIso,
          firebase_uid: identity.providerUid,
          oidc_subject: null,
          email_verified: identity.emailVerified,
          account_status: 'ACTIVE',
          auth_providers: ['firebase'],
          migration_status: 'NATIVE_FIREBASE',
          mfa_enrolled: identity.mfaVerified,
          mfa_factors: [...identity.mfaFactors],
          sessions_revoked_before: null,
          last_login_at: nowIso,
        };
        mutable.users.push(userRecord);

        let createdOrgId: string | null = null;
        if (cleanOrgName) {
          createdOrgId = generateId('ORG');
          const resolvedType = VALID_ORG_TYPES.includes(orgType as Organisation['org_type'])
            ? (orgType as Organisation['org_type'])
            : 'studio';
          mutable.organisations.push({
            id: createdOrgId,
            name: cleanOrgName,
            slug: slugifyOrgName(cleanOrgName),
            org_type: resolvedType,
            is_sandbox: Boolean(isSandbox),
            created_by: userId,
            created_at: nowIso,
          });
          mutable.memberships.push({
            id: generateId('MEM'),
            org_id: createdOrgId,
            user_id: userId,
            user_email: identity.email,
            user_name: identity.displayName,
            role: 'ADMIN',
            membership_status: 'ACTIVE',
            invited_by: userId,
            joined_at: nowIso,
          });
          appendOrgActivity(mutable, {
            org_id: createdOrgId,
            contract_record_id: null,
            contract_code: null,
            version_number: null,
            event_type: 'ORG_CREATED',
            actor_user_id: userId,
            actor_email: identity.email,
            actor_role: 'ADMIN',
            summary: `Created ${isSandbox ? 'Pilot Sandbox ' : ''}organisation "${cleanOrgName}" via Firebase Auth`,
            source_clauses: [],
            ledger_entry_hash: null,
          });
        }

        return { userRecord, createdOrgId };
      });

      // Only attach pending org invites if Firebase verified the user's email address
      await attachPendingInvitesForUser(created.userRecord, { requireVerifiedEmail: true });

      if (created.createdOrgId && isSandbox && seedSandbox) {
        await seedSandboxContractsForOrg({
          orgId: created.createdOrgId,
          actorUserId: userId,
          actorEmail: identity.email,
          actorRole: 'ADMIN',
        });
      }

      const freshDb = await readProductDbAsync();
      const memberships = enrichMemberships(freshDb, userId);
      const { session, csrfToken, bearerToken } = await issueServerSession(req, res, {
        user: created.userRecord,
        provider: 'firebase',
        mfaVerified: identity.mfaVerified,
        mfaFactors: identity.mfaFactors,
      });

      res.status(201).json({
        user: toPublicUser(created.userRecord),
        memberships,
        activeOrgId: created.createdOrgId || memberships[0]?.org_id || null,
        csrfToken,
        sessionId: session.id,
        authMethod: 'cookie',
        pendingInvitesHeldForVerification: !identity.emailVerified,
        ...(!isProductionMode() ? { token: bearerToken } : {}),
      });
    } catch (err) {
      const msg = (err as Error).message;
      if (msg === 'EMAIL_CONFLICT' || msg === 'UID_CONFLICT') {
        res.status(409).json({
          error: 'Account conflict detected during sign-in. Please retry.',
          code: 'ACCOUNT_CONFLICT',
        });
        return;
      }
      next(err);
    }
  });

  // 3. Safe Explicit Legacy-to-Firebase Account Linking (preserves USR-* ID & org memberships)
  app.post('/api/auth/migration/link-firebase', phase7AuthRateLimiter, async (req: AuthenticatedRequest, res, next) => {
    try {
      const { idToken, email, legacyPassword } = (req.body || {}) as {
        idToken?: string;
        email?: string;
        legacyPassword?: string;
      };

      if (typeof idToken !== 'string' || idToken.trim().length < 20) {
        res.status(400).json({
          error: 'A valid Firebase ID token is required to link your account.',
          code: 'INVALID_ID_TOKEN',
        });
        return;
      }

      if (!firebaseIdentityProvider.isConfigured()) {
        res.status(503).json({
          error: 'Firebase Authentication is not configured.',
          code: 'FIREBASE_AUTH_NOT_CONFIGURED',
        });
        return;
      }

      let identity;
      try {
        identity = await firebaseIdentityProvider.verifyIdToken(idToken.trim());
      } catch {
        res.status(401).json({
          error: 'Firebase ID token verification failed.',
          code: 'INVALID_FIREBASE_TOKEN',
        });
        return;
      }

      if (!identity.emailVerified) {
        res.status(403).json({
          error: 'Your Firebase email address must be verified before linking an existing account.',
          code: 'EMAIL_VERIFICATION_REQUIRED',
        });
        return;
      }

      const db = await readProductDbAsync();
      const uidInUse = db.users.find((u) => u.firebase_uid === identity.providerUid);
      if (uidInUse) {
        res.status(409).json({
          error: 'This Firebase identity is already linked to a StreamSplit account.',
          code: 'FIREBASE_UID_ALREADY_LINKED',
        });
        return;
      }

      // Ownership proof Path A: currently authenticated StreamSplit session
      const existingAuthCheck = await authenticateRequestDetailed(req, db);
      let targetUser: StoredUserRecord | undefined;

      if (existingAuthCheck.auth) {
        const csrfFailure = validateCsrfForCookieRequest(req, existingAuthCheck.auth);
        if (csrfFailure) {
          res.status(csrfFailure.status).json({ error: csrfFailure.error, code: csrfFailure.code });
          return;
        }
        const candidate = db.users.find((u) => u.id === existingAuthCheck.auth!.user.id);
        if (!candidate) {
          res.status(404).json({ error: 'Authenticated user not found.', code: 'USER_NOT_FOUND' });
          return;
        }
        if (candidate.email.toLowerCase() !== identity.email.toLowerCase()) {
          res.status(403).json({
            error:
              'Firebase account email does not match your signed-in StreamSplit workspace email.',
            code: 'LINK_EMAIL_MISMATCH',
          });
          return;
        }
        targetUser = candidate;
      } else {
        // Ownership proof Path B: unauthenticated migration link using existing legacy password
        if (!isMigrationWindowActive()) {
          res.status(403).json({
            error:
              'Self-service password-based account migration is closed. Contact your organisation administrator.',
            code: 'MIGRATION_WINDOW_CLOSED',
          });
          return;
        }
        const cleanEmail = (typeof email === 'string' ? email : identity.email).trim().toLowerCase();
        if (cleanEmail !== identity.email.toLowerCase()) {
          res.status(403).json({
            error: 'Supplied email does not match the verified Firebase identity.',
            code: 'LINK_EMAIL_MISMATCH',
          });
          return;
        }
        if (typeof legacyPassword !== 'string' || !legacyPassword) {
          res.status(400).json({
            error:
              'Provide your existing StreamSplit workspace password to confirm account ownership before linking.',
            code: 'OWNERSHIP_PROOF_REQUIRED',
          });
          return;
        }
        const candidate = db.users.find((u) => u.email.toLowerCase() === cleanEmail);
        if (!candidate || !verifyPassword(legacyPassword, candidate.password_hash, candidate.password_salt)) {
          res.status(401).json({
            error: 'Existing workspace password verification failed. Account linking denied.',
            code: 'INVALID_CREDENTIALS',
          });
          return;
        }
        const accStatus = candidate.account_status || 'ACTIVE';
        if (accStatus === 'DISABLED' || accStatus === 'SUSPENDED') {
          res.status(403).json({
            error: `Account is ${accStatus.toLowerCase()} and cannot be linked.`,
            code: accStatus === 'DISABLED' ? 'ACCOUNT_DISABLED' : 'ACCOUNT_SUSPENDED',
          });
          return;
        }
        targetUser = candidate;
      }

      if (targetUser.firebase_uid && targetUser.firebase_uid !== identity.providerUid) {
        res.status(409).json({
          error: 'This StreamSplit account is already linked to a different Firebase identity.',
          code: 'ACCOUNT_ALREADY_LINKED',
        });
        return;
      }

      type LinkOutcome =
        | { ok: true; user: StoredUserRecord }
        | { ok: false; status: number; code: string; error: string };

      const linkOutcome = await transactProductDb<LinkOutcome>((mutable) => {
        const uidConflict = mutable.users.find(
          (item) => item.firebase_uid === identity.providerUid && item.id !== targetUser!.id
        );
        if (uidConflict) {
          return {
            ok: false,
            status: 409,
            code: 'FIREBASE_UID_ALREADY_LINKED',
            error: 'This Firebase identity is already linked to a StreamSplit account.',
          };
        }

        const u = mutable.users.find((item) => item.id === targetUser!.id);
        if (!u) {
          return {
            ok: false,
            status: 404,
            code: 'USER_NOT_FOUND',
            error: 'Target StreamSplit user account not found.',
          };
        }

        const currentStatus = u.account_status || 'ACTIVE';
        if (currentStatus === 'DISABLED' || currentStatus === 'SUSPENDED') {
          return {
            ok: false,
            status: 403,
            code: currentStatus === 'DISABLED' ? 'ACCOUNT_DISABLED' : 'ACCOUNT_SUSPENDED',
            error: `Account is ${currentStatus.toLowerCase()} and cannot be linked.`,
          };
        }

        if (u.firebase_uid && u.firebase_uid !== identity.providerUid) {
          return {
            ok: false,
            status: 409,
            code: 'ACCOUNT_ALREADY_LINKED',
            error: 'This StreamSplit account is already linked to a different Firebase identity.',
          };
        }

        u.firebase_uid = identity.providerUid;
        u.email_verified = true;
        u.auth_providers = Array.from(new Set([...(u.auth_providers || ['local_legacy']), 'firebase']));
        u.migration_status = 'MIGRATED_FIREBASE';
        if (identity.mfaVerified) {
          u.mfa_enrolled = true;
          u.mfa_factors = Array.from(new Set([...(u.mfa_factors || []), ...identity.mfaFactors]));
        }
        u.last_login_at = new Date().toISOString();
        const linkedSnapshot = { ...u };

        const userOrgs = mutable.memberships.filter((m) => m.user_id === u.id);
        for (const mem of userOrgs) {
          appendOrgActivity(mutable, {
            org_id: mem.org_id,
            contract_record_id: null,
            contract_code: null,
            version_number: null,
            event_type: 'AUTH_ACCOUNT_LINKED',
            actor_user_id: u.id,
            actor_email: u.email,
            actor_role: mem.role,
            summary: `${u.email} migrated and linked account to Firebase Authentication`,
            source_clauses: [],
            ledger_entry_hash: null,
          });
        }

        return { ok: true, user: linkedSnapshot };
      });

      if (!linkOutcome.ok) {
        res.status(linkOutcome.status).json({
          error: linkOutcome.error,
          code: linkOutcome.code,
        });
        return;
      }

      const linkedUser = linkOutcome.user;
      await attachPendingInvitesForUser(linkedUser, { requireVerifiedEmail: true });

      const freshDb = await readProductDbAsync();
      const memberships = enrichMemberships(freshDb, linkedUser.id);
      const { session, csrfToken, bearerToken } = await issueServerSession(req, res, {
        user: linkedUser,
        provider: 'firebase',
        mfaVerified: identity.mfaVerified,
        mfaFactors: identity.mfaFactors,
      });

      res.json({
        linked: true,
        user: toPublicUser(linkedUser),
        memberships,
        activeOrgId: memberships[0]?.org_id || null,
        csrfToken,
        sessionId: session.id,
        authMethod: 'cookie',
        ...(!isProductionMode() ? { token: bearerToken } : {}),
      });
    } catch (err) {
      next(err);
    }
  });

  // 4. List Active Server Sessions for Current User
  app.get('/api/auth/sessions', requireAuth, async (req: AuthenticatedRequest, res, next) => {
    try {
      const auth = req.auth!;
      res.json({
        sessions: await getUserActiveSessions(auth.user.id, auth.sessionId),
        currentSessionId: auth.sessionId,
      });
    } catch (err) {
      next(err);
    }
  });

  // 5. Revoke All Active Sessions (Server-Side + Optional Privileged Firebase Refresh Token Revocation)
  app.post('/api/auth/sessions/revoke-all', requireAuth, async (req: AuthenticatedRequest, res, next) => {
    try {
      const auth = req.auth!;
      const revokedSessionsCount = await revokeAllUserSessions(auth.user.id);

      let firebaseRefreshTokensRevoked = false;
      if (auth.user.firebase_uid) {
        try {
          firebaseRefreshTokensRevoked =
            await firebaseIdentityProvider.revokeExternalRefreshTokensIfEnabled(
              auth.user.firebase_uid
            );
        } catch (err) {
          logStructured('warn', 'firebase_refresh_token_revocation_failed', {
            userId: auth.user.id,
            error: (err as Error).message,
          });
        }
      }

      await transactProductDb((db) => {
        const userMemberships = db.memberships.filter((m) => m.user_id === auth.user.id);
        for (const mem of userMemberships) {
          appendOrgActivity(db, {
            org_id: mem.org_id,
            contract_record_id: null,
            contract_code: null,
            version_number: null,
            event_type: 'AUTH_SESSIONS_REVOKED',
            actor_user_id: auth.user.id,
            actor_email: auth.user.email,
            actor_role: mem.role,
            summary: `${auth.user.email} revoked all active sessions (${revokedSessionsCount} session(s) invalidated)`,
            source_clauses: [],
            ledger_entry_hash: null,
          });
        }
      });

      clearSessionCookie(res);
      res.json({
        ok: true,
        revokedSessionsCount,
        firebaseRefreshTokensRevoked,
      });
    } catch (err) {
      next(err);
    }
  });

  // 6. Recent Reauthentication Endpoint for Sensitive Operations
  app.post('/api/auth/reauthenticate', requireAuth, phase7AuthRateLimiter, async (req: AuthenticatedRequest, res, next) => {
    try {
      const auth = req.auth!;
      const { idToken, password } = (req.body || {}) as { idToken?: string; password?: string };

      const db = await readProductDbAsync();
      const user = db.users.find((u) => u.id === auth.user.id);
      if (!user) {
        res.status(404).json({ error: 'User account not found.', code: 'USER_NOT_FOUND' });
        return;
      }

      let mfaVerified = auth.mfaVerified;
      let mfaFactors: string[] | undefined;

      if (typeof idToken === 'string' && idToken.trim().length > 0) {
        try {
          const identity = await firebaseIdentityProvider.verifyIdToken(idToken.trim());
          if (user.firebase_uid && identity.providerUid !== user.firebase_uid) {
            res.status(403).json({
              error: 'Firebase token does not belong to the signed-in user.',
              code: 'REAUTH_IDENTITY_MISMATCH',
            });
            return;
          }
          mfaVerified = identity.mfaVerified;
          mfaFactors = identity.mfaFactors;
        } catch {
          res.status(401).json({
            error: 'Firebase reauthentication token is invalid or expired.',
            code: 'INVALID_FIREBASE_TOKEN',
          });
          return;
        }
      } else if (typeof password === 'string' && password.length > 0) {
        if (
          !isLegacyLocalAuthAllowed() ||
          user.mfa_enrolled ||
          user.migration_status === 'MIGRATED_FIREBASE' ||
          user.migration_status === 'NATIVE_FIREBASE'
        ) {
          res.status(403).json({
            error:
              'Password reauthentication is disabled for Firebase-linked or MFA-enrolled accounts. Reauthenticate with Firebase Auth.',
            code: 'REAUTH_REQUIRES_FIREBASE',
          });
          return;
        }
        if (!verifyPassword(password, user.password_hash, user.password_salt)) {
          res.status(401).json({ error: 'Password verification failed.', code: 'INVALID_CREDENTIALS' });
          return;
        }
      } else {
        res.status(400).json({
          error: 'Provide a fresh Firebase idToken or legacy password to reauthenticate.',
          code: 'REAUTH_PROOF_REQUIRED',
        });
        return;
      }

      if (auth.sessionId) {
        await markSessionReauthenticated(auth.sessionId, { mfaVerified, mfaFactors });
      }

      res.json({
        ok: true,
        reauthenticatedAt: new Date().toISOString(),
        mfaVerified,
      });
    } catch (err) {
      next(err);
    }
  });

  // 7. Account Recovery / Password Reset Guidance (non-enumerating)
  app.post('/api/auth/password-reset/request', phase7AuthRateLimiter, (req, res) => {
    const { email } = (req.body || {}) as { email?: string };
    const cleanEmail = (typeof email === 'string' ? email : '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail) || cleanEmail.length > 254) {
      res.status(400).json({ error: 'Provide a valid email address.', code: 'INVALID_EMAIL' });
      return;
    }
    // Always return generic 200 response to avoid account enumeration
    res.json({
      ok: true,
      delivery: 'firebase_client_sdk',
      message:
        'If a Firebase Email/Password account exists for this address, a password reset link is dispatched via Firebase Authentication. For Google Sign-In accounts, manage recovery directly in your Google Account.',
    });
  });

  // 8. Admin Member Suspend / Reactivate Endpoint (Workstream 3 & 6)
  app.patch(
    '/api/orgs/:orgId/members/:memberId/status',
    requireOrgRole(['ADMIN']),
    async (req: AuthenticatedRequest, res, next) => {
      try {
        const { org, membership: actorMembership } = req.orgContext!;
        const { status } = (req.body || {}) as { status?: 'ACTIVE' | 'SUSPENDED' };

        if (status !== 'ACTIVE' && status !== 'SUSPENDED') {
          res.status(400).json({
            error: 'status must be either "ACTIVE" or "SUSPENDED".',
            code: 'INVALID_MEMBERSHIP_STATUS',
          });
          return;
        }

        type MemberStatusOutcome =
          | { ok: true; membership: typeof actorMembership }
          | { ok: false; status: number; code: string; error: string };

        const outcome = await transactProductDb<MemberStatusOutcome>((mutable) => {
          const currentOrg = mutable.organisations.find((o) => o.id === org.id);
          if (!currentOrg) {
            return {
              ok: false,
              status: 404,
              code: 'ORG_NOT_FOUND',
              error: 'Organisation not found.',
            };
          }

          const currentActor = mutable.memberships.find(
            (m) => m.org_id === org.id && m.user_id === actorMembership.user_id
          );
          if (
            !currentActor ||
            (currentActor.membership_status || 'ACTIVE') === 'SUSPENDED' ||
            currentActor.role !== 'ADMIN'
          ) {
            return {
              ok: false,
              status: 403,
              code: 'INSUFFICIENT_ORG_ROLE',
              error: 'Active ADMIN membership is required to update member status.',
            };
          }

          const found = mutable.memberships.find(
            (m) => m.id === req.params.memberId && m.org_id === org.id
          );
          if (!found) {
            return {
              ok: false,
              status: 404,
              code: 'MEMBER_NOT_FOUND',
              error: 'Member not found in this organisation.',
            };
          }

          if (status === 'SUSPENDED' && found.user_id === actorMembership.user_id) {
            return {
              ok: false,
              status: 400,
              code: 'CANNOT_SUSPEND_SELF',
              error: 'You cannot suspend your own organisation membership.',
            };
          }

          if (status === 'SUSPENDED' && found.role === 'ADMIN') {
            const remainingActiveAdmins = mutable.memberships.filter(
              (m) =>
                m.org_id === org.id &&
                m.role === 'ADMIN' &&
                m.id !== found.id &&
                (m.membership_status || 'ACTIVE') === 'ACTIVE'
            );
            if (remainingActiveAdmins.length < 1) {
              return {
                ok: false,
                status: 400,
                code: 'LAST_ADMIN_REQUIRED',
                error: 'Cannot suspend the last active ADMIN of an organisation.',
              };
            }
          }

          found.membership_status = status;
          const updatedMember = { ...found };
          appendOrgActivity(mutable, {
            org_id: org.id,
            contract_record_id: null,
            contract_code: null,
            version_number: null,
            event_type: 'MEMBER_STATUS_UPDATED',
            actor_user_id: req.auth!.user.id,
            actor_email: req.auth!.user.email,
            actor_role: currentActor.role,
            summary: `${status === 'SUSPENDED' ? 'Suspended' : 'Reactivated'} ${found.user_email} (${found.role})`,
            source_clauses: [],
            ledger_entry_hash: null,
          });

          return { ok: true, membership: updatedMember };
        });

        if (!outcome.ok) {
          res.status(outcome.status).json({
            error: outcome.error,
            code: outcome.code,
          });
          return;
        }

        res.json({ membership: outcome.membership });
      } catch (err) {
        next(err);
      }
    }
  );
}
