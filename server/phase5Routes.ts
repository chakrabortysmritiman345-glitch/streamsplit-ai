import crypto from 'node:crypto';
import type { Express, Response } from 'express';
import {
  appendOrgActivity,
  attachPendingInvitesForUser,
  authenticateRequestDetailed,
  clearSessionCookie,
  enrichMemberships,
  hashPassword,
  isSessionSecretPersistent,
  issueServerSession,
  requireAuth,
  requireOrgRole,
  revokeSessionById,
  slugifyOrgName,
  toPublicUser,
  validateCsrfForCookieRequest,
  verifyPassword,
  type AuthenticatedRequest,
} from './authService.ts';
import { firebaseIdentityProvider } from './auth/firebaseProvider.ts';
import { enterpriseOidcProvider } from './auth/identityProvider.ts';
import {
  isLegacyLocalAuthAllowed,
  isMigrationWindowActive,
  isProductionMode,
  isStandaloneModeAllowed,
} from './config.ts';
import { computeVersionDiff } from './contractDiff.ts';
import { auditWebhookWithHydrogen } from './geminiAuditor.ts';
import { compileContractWithNeon } from './geminiCompiler.ts';
import {
  computeCanonicalHash,
  executeWithIdempotency,
  withContractLock,
  withOperationLock,
} from './idempotency.ts';
import { appendLedgerEntry } from './ledgerStore.ts';
import { createRateLimiter } from './middleware/hardening.ts';
import {
  generateId,
  getOrgScopedContract,
  getOrgScopedContracts,
  readProductDbAsync,
  transactProductDb,
} from './productStore.ts';
import { runPythonWaterfall } from './pythonRunner.ts';
import {
  aggregateFinancialSummaries,
  buildFinancialReportCsv,
  buildPayoutStatementPdfBuffer,
} from './reportService.ts';
import { computeRulesHash, validateRulesGraph } from './ruleValidator.ts';
import { seedSandboxContractsForOrg } from './sandboxSeeder.ts';
import type {
  CalculationInput,
  ContractLifecycleStatus,
  ContractRecord,
  ContractVersion,
  DashboardSummary,
  OrgRole,
  Organisation,
  PersistedCalculationRecord,
  PersistedWebhookAuditRecord,
  PayoutStatus,
  WaterfallRulesGraph,
  WebhookPayload,
} from '../src/types/streamsplit.ts';

const VALID_ROLES: OrgRole[] = ['ADMIN', 'FINANCE', 'REVIEWER', 'READ_ONLY'];
const VALID_ORG_TYPES: Organisation['org_type'][] = ['studio', 'creator', 'production', 'agency'];
const VALID_CONTRACT_TYPES: ContractRecord['contract_type'][] = [
  'creator_studio',
  'saas_partnership',
  'affiliate',
  'other',
];

const authRateLimiter = createRateLimiter({
  name: 'authentication',
  windowMs: 60_000,
  maxRequests: Number(process.env.STREAMSPLIT_AUTH_RATE_LIMIT_MAX || 25),
});

const aiComputeRateLimiter = createRateLimiter({
  name: 'ai_compute',
  windowMs: 60_000,
  maxRequests: Number(process.env.STREAMSPLIT_AI_RATE_LIMIT_MAX || 25),
});

function applyApprovalResolutions(
  rulesGraph: WaterfallRulesGraph,
  resolutions?: {
    threshold_basis?: 'gross' | 'net';
    deduction_order_status?: 'explicit';
    ambiguity_resolutions?: Record<string, string>;
  }
): { ok: true; lockedGraph: WaterfallRulesGraph } | { ok: false; error: string; rulesGraph?: WaterfallRulesGraph } {
  const resolvedBasis = resolutions?.threshold_basis || rulesGraph.threshold_basis;
  const resolvedOrder = resolutions?.deduction_order_status || rulesGraph.deduction_order_status;
  const ambResMap = resolutions?.ambiguity_resolutions || {};

  const updatedAmbiguities = (rulesGraph.ambiguities || []).map((amb) => {
    const chosen = ambResMap[amb.id];
    if (chosen) return { ...amb, resolved_value: chosen };
    if (amb.field === 'threshold_basis' && resolutions?.threshold_basis) {
      return { ...amb, resolved_value: resolutions.threshold_basis };
    }
    if (
      (amb.field === 'deduction_order' || amb.field === 'recoupment_priority') &&
      resolutions?.deduction_order_status === 'explicit'
    ) {
      return { ...amb, resolved_value: 'confirmed_explicit' };
    }
    return amb;
  });

  const hasResolvedField = (field: string) =>
    updatedAmbiguities.some((a) => a.field === field && Boolean(a.resolved_value));
  const hasUnresolvedBlockingAmbiguity = updatedAmbiguities.some(
    (a) => a.severity === 'blocking' && !a.resolved_value
  );
  const hasExplicitConflictResolution =
    (rulesGraph.deduction_order_status === 'requires_confirmation' &&
      resolutions?.deduction_order_status === 'explicit') ||
    hasResolvedField('deduction_order') ||
    hasResolvedField('revenue_definition') ||
    hasResolvedField('conflicting_amendment');
  const hasUnresolvedConflict =
    (rulesGraph.conflicting_clauses || []).length > 0 && !hasExplicitConflictResolution;

  const updated: WaterfallRulesGraph = {
    ...rulesGraph,
    threshold_basis: resolvedBasis,
    deduction_order_status: resolvedOrder,
    rules: (rulesGraph.rules || []).map((r) => {
      const nextBasis =
        r.type === 'tiered_split' && resolvedBasis !== 'requires_confirmation'
          ? resolvedBasis
          : r.threshold_basis;
      const canClearRuleReview =
        resolvedBasis !== 'requires_confirmation' &&
        resolvedOrder === 'explicit' &&
        !hasUnresolvedBlockingAmbiguity &&
        !hasUnresolvedConflict &&
        r.requires_human_review;
      return {
        ...r,
        threshold_basis: nextBasis,
        requires_human_review: canClearRuleReview ? false : r.requires_human_review,
      };
    }),
    amendments_and_overrides: (rulesGraph.amendments_and_overrides || []).map((a) =>
      Object.keys(ambResMap).length > 0 && a.resolution_status === 'conflicting'
        ? { ...a, resolution_status: 'applied' }
        : a
    ),
    ambiguities: updatedAmbiguities,
  };

  updated.validation_warnings = (updated.validation_warnings || []).filter((w) => {
    if (w.code === 'AMBIGUOUS_THRESHOLD_BASIS' && updated.threshold_basis !== 'requires_confirmation') {
      return false;
    }
    if (w.code === 'AMBIGUOUS_DEDUCTION_ORDER' && updated.deduction_order_status === 'explicit') {
      return false;
    }
    if (w.code === 'UNSPECIFIED_RECOUPMENT_PRIORITY' && updated.deduction_order_status === 'explicit') {
      return false;
    }
    if (w.code === 'CONFLICTING_CLAUSES' && hasExplicitConflictResolution) {
      return false;
    }
    if (w.code === 'CONFLICTING_AMENDMENT' && hasResolvedField('conflicting_amendment')) {
      return false;
    }
    return true;
  });

  if (updated.threshold_basis === 'requires_confirmation') {
    return {
      ok: false,
      error: 'Cannot approve rules graph: select either Gross Revenue or Net Revenue threshold basis.',
    };
  }
  if (updated.deduction_order_status === 'requires_confirmation') {
    return {
      ok: false,
      error: 'Cannot approve rules graph: confirm the deduction priority order first.',
    };
  }

  const revalidated = validateRulesGraph(updated);
  if (revalidated.needs_human_review) {
    return {
      ok: false,
      error: 'Blocking validation errors remain unresolved. Resolve all blocking items before locking.',
      rulesGraph: revalidated,
    };
  }

  return {
    ok: true,
    lockedGraph: {
      ...revalidated,
      approved: true,
      approved_at: new Date().toISOString(),
      rules_hash: computeRulesHash(revalidated),
    },
  };
}

function getLatestVersion(contract: ContractRecord): ContractVersion | undefined {
  return contract.versions.find((v) => v.version_number === contract.current_version_number) ||
    contract.versions[contract.versions.length - 1];
}

function formatSafeCsvAttachmentHeader(res: Response, filename: string) {
  const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, '_');
  res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
}

export function registerPhase5Routes(app: Express): void {
  // --- 1. Authentication & Session Routes ---
  app.get('/api/auth/session', async (req: AuthenticatedRequest, res, next) => {
    try {
      const db = await readProductDbAsync();
      const { auth } = await authenticateRequestDetailed(req, db);
      const firebaseCap = firebaseIdentityProvider.getCapabilityStatus();
      res.json({
        authMode: firebaseCap.configured
          ? 'firebase_primary_httponly_session'
          : 'local_httponly_session',
        persistentSessionSecretConfigured: isSessionSecretPersistent(),
        legacyLocalAuthAllowed: isLegacyLocalAuthAllowed(),
        standaloneModeAllowed: isStandaloneModeAllowed(),
        migrationWindowActive: isMigrationWindowActive(),
        firebase: firebaseCap,
        oidcConfigured: enterpriseOidcProvider.isConfigured(),
        hasUsers: db.users.length > 0,
        user: auth ? auth.user : null,
        memberships: auth ? auth.memberships : [],
        activeOrgId:
          auth?.memberships.find((m) => (m.membership_status || 'ACTIVE') === 'ACTIVE')?.org_id ||
          auth?.memberships[0]?.org_id ||
          null,
        authMethod: auth ? auth.authMethod : null,
        sessionId: auth ? auth.sessionId : null,
        csrfToken: auth ? auth.csrfToken : null,
      });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/auth/register', authRateLimiter, async (req, res, next) => {
    try {
      if (!isLegacyLocalAuthAllowed()) {
        res.status(403).json({
          error:
            'Legacy local email/password registration is disabled in production. Sign in using Firebase Authentication.',
          code: 'LEGACY_LOCAL_AUTH_DISABLED',
        });
        return;
      }

      const { email, name, password, orgName, orgType, isSandbox, seedSandbox } = (req.body || {}) as {
        email?: string;
        name?: string;
        password?: string;
        orgName?: string;
        orgType?: Organisation['org_type'];
        isSandbox?: boolean;
        seedSandbox?: boolean;
      };

      const cleanEmail = (typeof email === 'string' ? email : '').trim().toLowerCase();
      const cleanName = (typeof name === 'string' ? name : '').trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail) || cleanEmail.length > 254) {
        res.status(400).json({ error: 'Provide a valid email address.', code: 'INVALID_EMAIL' });
        return;
      }
      if (!cleanName || cleanName.length < 2 || cleanName.length > 120) {
        res.status(400).json({
          error: 'Provide your full name (2-120 characters).',
          code: 'INVALID_NAME',
        });
        return;
      }
      if (typeof password !== 'string' || password.length < 8 || password.length > 256) {
        res.status(400).json({
          error: 'Password must be between 8 and 256 characters.',
          code: 'INVALID_PASSWORD',
        });
        return;
      }

      const existing = (await readProductDbAsync()).users.find(
        (u) => u.email.toLowerCase() === cleanEmail
      );
      if (existing) {
        res.status(409).json({
          error: 'An account with this email already exists. Please sign in.',
          code: 'EMAIL_EXISTS',
        });
        return;
      }

      const { hash, salt } = hashPassword(password);
      const userId = generateId('USR');
      const nowIso = new Date().toISOString();
      const cleanOrgName = (typeof orgName === 'string' ? orgName : '').trim();

      const created = await transactProductDb((db) => {
        if (db.users.some((u) => u.email.toLowerCase() === cleanEmail)) {
          throw new Error('DUPLICATE_EMAIL');
        }
        const userRecord = {
          id: userId,
          email: cleanEmail,
          name: cleanName,
          password_hash: hash,
          password_salt: salt,
          created_at: nowIso,
          firebase_uid: null,
          oidc_subject: null,
          email_verified: false,
          account_status: 'ACTIVE' as const,
          auth_providers: ['local_legacy' as const],
          migration_status: 'LEGACY_LOCAL' as const,
          mfa_enrolled: false,
          mfa_factors: [],
          sessions_revoked_before: null,
          last_login_at: nowIso,
        };
        db.users.push(userRecord);

        let createdOrgId: string | null = null;
        if (cleanOrgName) {
          createdOrgId = generateId('ORG');
          const resolvedType = VALID_ORG_TYPES.includes(orgType as Organisation['org_type'])
            ? (orgType as Organisation['org_type'])
            : 'studio';
          db.organisations.push({
            id: createdOrgId,
            name: cleanOrgName,
            slug: slugifyOrgName(cleanOrgName),
            org_type: resolvedType,
            is_sandbox: Boolean(isSandbox),
            created_by: userId,
            created_at: nowIso,
          });
          db.memberships.push({
            id: generateId('MEM'),
            org_id: createdOrgId,
            user_id: userId,
            user_email: cleanEmail,
            user_name: cleanName,
            role: 'ADMIN',
            membership_status: 'ACTIVE',
            invited_by: userId,
            joined_at: nowIso,
          });
          appendOrgActivity(db, {
            org_id: createdOrgId,
            contract_record_id: null,
            contract_code: null,
            version_number: null,
            event_type: 'ORG_CREATED',
            actor_user_id: userId,
            actor_email: cleanEmail,
            actor_role: 'ADMIN',
            summary: `Created ${isSandbox ? 'Pilot Sandbox ' : ''}organisation "${cleanOrgName}"`,
            source_clauses: [],
            ledger_entry_hash: null,
          });
        }
        return { userRecord, createdOrgId };
      });

      await attachPendingInvitesForUser(created.userRecord);

      if (created.createdOrgId && isSandbox && seedSandbox) {
        await seedSandboxContractsForOrg({
          orgId: created.createdOrgId,
          actorUserId: userId,
          actorEmail: cleanEmail,
          actorRole: 'ADMIN',
        });
      }

      const freshDb = await readProductDbAsync();
      const memberships = enrichMemberships(freshDb, userId);
      const { session, csrfToken, bearerToken } = await issueServerSession(req, res, {
        user: created.userRecord,
        provider: 'local_legacy',
      });

      res.status(201).json({
        ...(!isProductionMode() ? { token: bearerToken } : {}),
        csrfToken,
        sessionId: session.id,
        authMethod: 'cookie',
        user: toPublicUser(created.userRecord),
        memberships,
        activeOrgId: created.createdOrgId || memberships[0]?.org_id || null,
      });
    } catch (err) {
      if ((err as Error).message === 'DUPLICATE_EMAIL') {
        res.status(409).json({
          error: 'An account with this email already exists. Please sign in.',
          code: 'EMAIL_EXISTS',
        });
        return;
      }
      next(err);
    }
  });

  app.post('/api/auth/login', authRateLimiter, async (req, res, next) => {
    try {
      if (!isLegacyLocalAuthAllowed()) {
        res.status(403).json({
          error:
            'Legacy local email/password login is disabled in production. Sign in using Firebase Authentication.',
          code: 'LEGACY_LOCAL_AUTH_DISABLED',
        });
        return;
      }

      const { email, password } = (req.body || {}) as { email?: string; password?: string };
      const cleanEmail = (typeof email === 'string' ? email : '').trim().toLowerCase();
      if (!cleanEmail || typeof password !== 'string' || !password) {
        res.status(400).json({ error: 'Email and password are required.', code: 'MISSING_CREDENTIALS' });
        return;
      }

      const db = await readProductDbAsync();
      const user = db.users.find((u) => u.email.toLowerCase() === cleanEmail);
      if (!user) {
        res.status(401).json({ error: 'Invalid email or password.', code: 'INVALID_CREDENTIALS' });
        return;
      }

      const accountStatus = user.account_status || 'ACTIVE';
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

      // Security invariant: never allow legacy local login to bypass MFA or a Firebase-migrated identity
      if (
        user.mfa_enrolled ||
        user.migration_status === 'MIGRATED_FIREBASE' ||
        user.migration_status === 'NATIVE_FIREBASE'
      ) {
        res.status(403).json({
          error:
            'Legacy password sign-in is disabled for this account because it uses Firebase Authentication or MFA. Sign in with Firebase Auth.',
          code: 'LEGACY_LOGIN_DISABLED_FOR_ACCOUNT',
        });
        return;
      }

      if (!verifyPassword(password, user.password_hash, user.password_salt)) {
        res.status(401).json({ error: 'Invalid email or password.', code: 'INVALID_CREDENTIALS' });
        return;
      }

      await attachPendingInvitesForUser(user);
      const freshDb = await readProductDbAsync();
      const memberships = enrichMemberships(freshDb, user.id);
      const { session, csrfToken, bearerToken } = await issueServerSession(req, res, {
        user,
        provider: 'local_legacy',
      });

      res.json({
        ...(!isProductionMode() ? { token: bearerToken } : {}),
        csrfToken,
        sessionId: session.id,
        authMethod: 'cookie',
        user: toPublicUser(user),
        memberships,
        activeOrgId:
          memberships.find((m) => (m.membership_status || 'ACTIVE') === 'ACTIVE')?.org_id ||
          memberships[0]?.org_id ||
          null,
      });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/auth/logout', async (req: AuthenticatedRequest, res, next) => {
    try {
      const { auth } = await authenticateRequestDetailed(req);
      if (auth) {
        const csrfFailure = validateCsrfForCookieRequest(req, auth);
        if (csrfFailure) {
          res.status(csrfFailure.status).json({ error: csrfFailure.error, code: csrfFailure.code });
          return;
        }
        if (auth.sessionId) {
          await revokeSessionById(auth.sessionId);
        }
      }
      clearSessionCookie(res);
      res.json({ ok: true, revoked: Boolean(auth?.sessionId) });
    } catch (err) {
      next(err);
    }
  });

  // --- 2. Organisation & RBAC Membership Routes ---
  app.get('/api/orgs', requireAuth, async (req: AuthenticatedRequest, res, next) => {
    try {
      const db = await readProductDbAsync();
      const memberships = enrichMemberships(db, req.auth!.user.id);
      res.json({
        organisations: memberships.map((m) => ({
          org_id: m.org_id,
          name: m.org_name,
          org_type: m.org_type,
          is_sandbox: Boolean(m.is_sandbox),
          role: m.role,
          joined_at: m.joined_at,
        })),
        memberships,
      });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/orgs', requireAuth, async (req: AuthenticatedRequest, res, next) => {
    try {
      const { name, org_type, is_sandbox, seed_sandbox } = (req.body || {}) as {
        name?: string;
        org_type?: Organisation['org_type'];
        is_sandbox?: boolean;
        seed_sandbox?: boolean;
      };
      const cleanName = (typeof name === 'string' ? name : '').trim();
      if (cleanName.length < 2 || cleanName.length > 120) {
        res.status(400).json({
          error: 'Organisation name must be between 2 and 120 characters.',
          code: 'INVALID_ORG_NAME',
        });
        return;
      }

      const orgId = generateId('ORG');
      const nowIso = new Date().toISOString();
      const user = req.auth!.user;
      const resolvedType = VALID_ORG_TYPES.includes(org_type as Organisation['org_type'])
        ? (org_type as Organisation['org_type'])
        : 'studio';

      const org: Organisation = {
        id: orgId,
        name: cleanName,
        slug: slugifyOrgName(cleanName),
        org_type: resolvedType,
        is_sandbox: Boolean(is_sandbox),
        created_by: user.id,
        created_at: nowIso,
      };

      await transactProductDb((db) => {
        db.organisations.push(org);
        db.memberships.push({
          id: generateId('MEM'),
          org_id: orgId,
          user_id: user.id,
          user_email: user.email,
          user_name: user.name,
          role: 'ADMIN',
          invited_by: user.id,
          joined_at: nowIso,
        });
        appendOrgActivity(db, {
          org_id: orgId,
          contract_record_id: null,
          contract_code: null,
          version_number: null,
          event_type: 'ORG_CREATED',
          actor_user_id: user.id,
          actor_email: user.email,
          actor_role: 'ADMIN',
          summary: `Created ${org.is_sandbox ? 'Pilot Sandbox ' : ''}organisation "${cleanName}"`,
          source_clauses: [],
          ledger_entry_hash: null,
        });
      });

      if (org.is_sandbox && seed_sandbox) {
        await seedSandboxContractsForOrg({
          orgId,
          actorUserId: user.id,
          actorEmail: user.email,
          actorRole: 'ADMIN',
        });
      }

      const memberships = enrichMemberships(await readProductDbAsync(), user.id);
      res.status(201).json({ organisation: org, memberships });
    } catch (err) {
      next(err);
    }
  });

  app.post(
    '/api/orgs/:orgId/seed-sandbox',
    requireOrgRole(['ADMIN']),
    async (req: AuthenticatedRequest, res, next) => {
      try {
        const { org, membership } = req.orgContext!;
        if (!org.is_sandbox) {
          res.status(400).json({
            error: 'Demo sample data can only be seeded inside an isolated Pilot Sandbox organisation.',
          });
          return;
        }
        const seeded = await seedSandboxContractsForOrg({
          orgId: org.id,
          actorUserId: req.auth!.user.id,
          actorEmail: req.auth!.user.email,
          actorRole: membership.role,
        });
        res.json({ ok: true, ...seeded });
      } catch (err) {
        next(err);
      }
    }
  );

  app.get(
    '/api/orgs/:orgId/members',
    requireOrgRole(['ADMIN', 'FINANCE', 'REVIEWER', 'READ_ONLY']),
    async (req: AuthenticatedRequest, res, next) => {
      try {
        const db = await readProductDbAsync();
        const orgId = req.orgContext!.org.id;
        const members = db.memberships.filter((m) => m.org_id === orgId);
        const pending_invites = db.pending_invites.filter((i) => i.org_id === orgId);
        res.json({ members, pending_invites });
      } catch (err) {
        next(err);
      }
    }
  );

  app.post(
    '/api/orgs/:orgId/members',
    requireOrgRole(['ADMIN']),
    async (req: AuthenticatedRequest, res, next) => {
      try {
      const { email, name, role } = (req.body || {}) as {
        email?: string;
        name?: string;
        role?: OrgRole;
      };
      const cleanEmail = (typeof email === 'string' ? email : '').trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail) || cleanEmail.length > 254) {
        res.status(400).json({ error: 'Provide a valid member email address.', code: 'INVALID_EMAIL' });
        return;
      }
      if (!role || !VALID_ROLES.includes(role)) {
        res.status(400).json({
          error: `Invalid role. Must be one of: ${VALID_ROLES.join(', ')}.`,
          code: 'INVALID_ROLE',
        });
        return;
      }

      const orgId = req.orgContext!.org.id;
      const actor = req.auth!.user;
      const nowIso = new Date().toISOString();

      const result = await transactProductDb((db) => {
        const targetUser = db.users.find((u) => u.email.toLowerCase() === cleanEmail);
        if (targetUser) {
          const existingMem = db.memberships.find(
            (m) => m.org_id === orgId && m.user_id === targetUser.id
          );
          if (existingMem) {
            return { conflict: 'User is already a member of this organisation.' };
          }
          const membership = {
            id: generateId('MEM'),
            org_id: orgId,
            user_id: targetUser.id,
            user_email: targetUser.email,
            user_name: targetUser.name,
            role,
            invited_by: actor.id,
            joined_at: nowIso,
          };
          db.memberships.push(membership);
          appendOrgActivity(db, {
            org_id: orgId,
            contract_record_id: null,
            contract_code: null,
            version_number: null,
            event_type: 'MEMBER_ADDED',
            actor_user_id: actor.id,
            actor_email: actor.email,
            actor_role: 'ADMIN',
            summary: `Added ${targetUser.email} to organisation as ${role}`,
            source_clauses: [],
            ledger_entry_hash: null,
          });
          return { status: 'added', membership };
        }

        const dupInvite = db.pending_invites.find(
          (i) => i.org_id === orgId && i.email.toLowerCase() === cleanEmail
        );
        if (dupInvite) {
          return { conflict: 'An invitation is already pending for this email.' };
        }

        const invite = {
          id: generateId('INV'),
          org_id: orgId,
          email: cleanEmail,
          name: (typeof name === 'string' && name.trim() ? name : cleanEmail.split('@')[0]).trim(),
          role,
          invited_by: actor.id,
          created_at: nowIso,
        };
        db.pending_invites.push(invite);
        appendOrgActivity(db, {
          org_id: orgId,
          contract_record_id: null,
          contract_code: null,
          version_number: null,
          event_type: 'MEMBER_ADDED',
          actor_user_id: actor.id,
          actor_email: actor.email,
          actor_role: 'ADMIN',
          summary: `Invited ${cleanEmail} as ${role} (activates on account registration)`,
          source_clauses: [],
          ledger_entry_hash: null,
        });
        return { status: 'invited', invite };
      });

      if ('conflict' in result) {
        res.status(409).json({ error: result.conflict, code: 'MEMBER_EXISTS' });
        return;
      }
      res.status(201).json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  app.patch(
    '/api/orgs/:orgId/members/:memberId',
    requireOrgRole(['ADMIN']),
    async (req: AuthenticatedRequest, res, next) => {
      try {
      const { role } = (req.body || {}) as { role?: OrgRole };
      if (!role || !VALID_ROLES.includes(role)) {
        res.status(400).json({
          error: `Invalid role. Must be one of: ${VALID_ROLES.join(', ')}.`,
          code: 'INVALID_ROLE',
        });
        return;
      }
      const orgId = req.orgContext!.org.id;
      const memberId = String(req.params.memberId);
      const actor = req.auth!.user;

      const outcome = await transactProductDb((db) => {
        const mem = db.memberships.find((m) => m.id === memberId && m.org_id === orgId);
        if (!mem) return { error: 'Member not found in this organisation.', code: 404 };
        if (mem.role === 'ADMIN' && role !== 'ADMIN') {
          const adminCount = db.memberships.filter(
            (m) => m.org_id === orgId && m.role === 'ADMIN'
          ).length;
          if (adminCount <= 1) {
            return { error: 'Cannot demote the last remaining Administrator.', code: 400 };
          }
        }
        const prevRole = mem.role;
        mem.role = role;
        appendOrgActivity(db, {
          org_id: orgId,
          contract_record_id: null,
          contract_code: null,
          version_number: null,
          event_type: 'MEMBER_ROLE_UPDATED',
          actor_user_id: actor.id,
          actor_email: actor.email,
          actor_role: 'ADMIN',
          summary: `Updated ${mem.user_email} role from ${prevRole} to ${role}`,
          source_clauses: [],
          ledger_entry_hash: null,
        });
        return { membership: mem };
      });

      if ('error' in outcome) {
        res.status(outcome.code ?? 400).json({ error: outcome.error });
        return;
      }
      res.json(outcome);
      } catch (err) {
        next(err);
      }
    }
  );

  app.delete(
    '/api/orgs/:orgId/members/:memberId',
    requireOrgRole(['ADMIN']),
    async (req: AuthenticatedRequest, res, next) => {
      try {
      const orgId = req.orgContext!.org.id;
      const memberId = String(req.params.memberId);
      const actor = req.auth!.user;

      const outcome = await transactProductDb((db) => {
        const idx = db.memberships.findIndex((m) => m.id === memberId && m.org_id === orgId);
        if (idx === -1) return { error: 'Member not found in this organisation.', code: 404 };
        const target = db.memberships[idx];
        if (target.role === 'ADMIN') {
          const adminCount = db.memberships.filter(
            (m) => m.org_id === orgId && m.role === 'ADMIN'
          ).length;
          if (adminCount <= 1) {
            return { error: 'Cannot remove the last remaining Administrator.', code: 400 };
          }
        }
        db.memberships.splice(idx, 1);
        appendOrgActivity(db, {
          org_id: orgId,
          contract_record_id: null,
          contract_code: null,
          version_number: null,
          event_type: 'MEMBER_REMOVED',
          actor_user_id: actor.id,
          actor_email: actor.email,
          actor_role: 'ADMIN',
          summary: `Removed ${target.user_email} (${target.role}) from organisation`,
          source_clauses: [],
          ledger_entry_hash: null,
        });
        return { ok: true };
      });

      if ('error' in outcome) {
        res.status(outcome.code ?? 400).json({ error: outcome.error });
        return;
      }
      res.json(outcome);
      } catch (err) {
        next(err);
      }
    }
  );

  // --- 3. Dashboard & Activity Feed ---
  app.get(
    '/api/v1/dashboard',
    requireOrgRole(['ADMIN', 'FINANCE', 'REVIEWER', 'READ_ONLY']),
    async (req: AuthenticatedRequest, res, next) => {
      try {
        const org = req.orgContext!.org;
        const db = await readProductDbAsync();
        const orgContracts = db.contracts.filter((c) => c.org_id === org.id);
        const orgCalcs = db.calculations.filter((c) => c.org_id === org.id);
        const orgActivity = db.activity_events.filter((a) => a.org_id === org.id);

        const statusCounts: Record<ContractLifecycleStatus, number> = {
          DRAFT: 0,
          COMPILING: 0,
          NEEDS_REVIEW: 0,
          APPROVED: 0,
          PROCESSED: 0,
          REJECTED: 0,
          FAILED: 0,
        };
        for (const c of orgContracts) {
          statusCounts[c.status] = (statusCounts[c.status] || 0) + 1;
        }

        const summary: DashboardSummary = {
          org,
          contracts_total: orgContracts.length,
          status_counts: statusCounts,
          pending_approvals: orgContracts
            .filter((c) => c.status === 'NEEDS_REVIEW')
            .sort((a, b) => b.updated_at.localeCompare(a.updated_at)),
          recent_contracts: [...orgContracts]
            .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
            .slice(0, 10),
          recent_activity: [...orgActivity].reverse().slice(0, 15),
          financial_totals_by_currency: aggregateFinancialSummaries(orgCalcs),
        };

        res.json(summary);
      } catch (err) {
        next(err);
      }
    }
  );

  app.get(
    '/api/v1/activity',
    requireOrgRole(['ADMIN', 'FINANCE', 'REVIEWER', 'READ_ONLY']),
    async (req: AuthenticatedRequest, res, next) => {
      try {
        const orgId = req.orgContext!.org.id;
        const contractId = typeof req.query.contractId === 'string' ? req.query.contractId : '';
        const eventType = typeof req.query.eventType === 'string' ? req.query.eventType : '';
        const db = await readProductDbAsync();

        let events = db.activity_events.filter((e) => e.org_id === orgId);
        if (contractId) {
          events = events.filter((e) => e.contract_record_id === contractId);
        }
        if (eventType) {
          events = events.filter((e) => e.event_type === eventType);
        }

        res.json({ events: [...events].reverse() });
      } catch (err) {
        next(err);
      }
    }
  );

  // --- 4. Contract Lifecycle, Versioning & Amendment Routes ---
  app.get(
    '/api/v1/contracts',
    requireOrgRole(['ADMIN', 'FINANCE', 'REVIEWER', 'READ_ONLY']),
    async (req: AuthenticatedRequest, res, next) => {
      try {
        const orgId = req.orgContext!.org.id;
        const search = typeof req.query.search === 'string' ? req.query.search.trim().toLowerCase() : '';
        const statusFilter = typeof req.query.status === 'string' ? req.query.status.trim() : '';
        const typeFilter = typeof req.query.type === 'string' ? req.query.type.trim() : '';

        let list = await getOrgScopedContracts(orgId);

        if (search) {
          list = list.filter(
            (c) =>
              c.title.toLowerCase().includes(search) ||
              c.contract_code.toLowerCase().includes(search) ||
              c.counterparty.toLowerCase().includes(search)
          );
        }
        if (statusFilter && statusFilter !== 'ALL') {
          list = list.filter((c) => c.status === statusFilter);
        }
        if (typeFilter && typeFilter !== 'ALL') {
          list = list.filter((c) => c.contract_type === typeFilter);
        }

        list = [...list].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
        res.json({ contracts: list });
      } catch (err) {
        next(err);
      }
    }
  );

  app.post(
    '/api/v1/contracts',
    requireOrgRole(['ADMIN', 'FINANCE']),
    async (req: AuthenticatedRequest, res, next) => {
      try {
      const {
        title,
        counterparty,
        contract_type,
        currency,
        contract_code,
        original_file_name,
        original_text,
        pdfBase64,
      } = (req.body || {}) as {
        title?: string;
        counterparty?: string;
        contract_type?: ContractRecord['contract_type'];
        currency?: string;
        contract_code?: string;
        original_file_name?: string;
        original_text?: string;
        pdfBase64?: string;
      };

      const cleanTitle = (typeof title === 'string' ? title : '').trim();
      const cleanText = (typeof original_text === 'string' ? original_text : '').trim();
      if (!cleanTitle || cleanTitle.length < 2 || cleanTitle.length > 200) {
        res.status(400).json({
          error: 'Contract title is required (2-200 characters).',
          code: 'INVALID_CONTRACT_TITLE',
        });
        return;
      }
      if (!cleanText && !pdfBase64) {
        res.status(400).json({
          error: 'Provide contract text or a PDF document.',
          code: 'MISSING_CONTRACT_CONTENT',
        });
        return;
      }
      if (cleanText.length > 2_000_000) {
        res.status(413).json({
          error: 'Contract text exceeds maximum allowed length (2M chars).',
          code: 'CONTRACT_TEXT_TOO_LARGE',
        });
        return;
      }
      const resolvedType = contract_type || 'creator_studio';
      if (!VALID_CONTRACT_TYPES.includes(resolvedType)) {
        res.status(400).json({
          error: `Invalid contract_type. Must be one of: ${VALID_CONTRACT_TYPES.join(', ')}.`,
          code: 'INVALID_CONTRACT_TYPE',
        });
        return;
      }
      const resolvedCurrency = (typeof currency === 'string' && currency.trim() ? currency : 'USD')
        .trim()
        .toUpperCase();
      if (!/^[A-Z]{3}$/.test(resolvedCurrency)) {
        res.status(400).json({
          error: 'Currency must be a valid 3-letter ISO code (e.g. USD, EUR, GBP).',
          code: 'INVALID_CURRENCY',
        });
        return;
      }

      let pdfSha: string | null = null;
      if (pdfBase64) {
        if (typeof pdfBase64 !== 'string') {
          res.status(400).json({ error: 'pdfBase64 must be a base64 string.', code: 'INVALID_PDF' });
          return;
        }
        const cleanedPdf = pdfBase64.replace(/^data:application\/pdf;base64,/, '');
        const buf = Buffer.from(cleanedPdf, 'base64');
        if (buf.byteLength === 0 || buf.byteLength > 10 * 1024 * 1024) {
          res.status(400).json({
            error: 'PDF attachment must be between 1 byte and 10 MB.',
            code: 'INVALID_PDF_SIZE',
          });
          return;
        }
        pdfSha = crypto.createHash('sha256').update(buf).digest('hex');
      }

      const org = req.orgContext!.org;
      const membership = req.orgContext!.membership;
      const user = req.auth!.user;
      const nowIso = new Date().toISOString();
      const contractId = generateId('CTR');
      const code =
        (typeof contract_code === 'string' ? contract_code : '').trim() || `SS-${contractId.slice(-6)}`;

      const record: ContractRecord = {
        id: contractId,
        org_id: org.id,
        contract_code: code,
        title: cleanTitle,
        counterparty: (typeof counterparty === 'string' && counterparty.trim()
          ? counterparty
          : 'Unspecified Counterparty'
        ).trim(),
        contract_type: resolvedType,
        currency: resolvedCurrency,
        status: 'DRAFT',
        created_by: user.id,
        created_by_email: user.email,
        created_at: nowIso,
        updated_at: nowIso,
        submitted_for_review_at: null,
        submitted_by: null,
        approved_at: null,
        approved_by: null,
        rejected_at: null,
        rejected_by: null,
        rejection_reason: null,
        last_error: null,
        current_version_number: 1,
        versions: [
          {
            version_number: 1,
            created_at: nowIso,
            created_by: user.id,
            created_by_email: user.email,
            change_summary: 'Initial contract draft uploaded',
            is_amendment: false,
            original_file_name: (typeof original_file_name === 'string' && original_file_name.trim()
              ? original_file_name
              : `${code}.txt`
            ).trim(),
            original_text: cleanText,
            has_pdf_attachment: Boolean(pdfSha),
            pdf_sha256: pdfSha,
            status: 'DRAFT',
            rules_graph: null,
            rules_hash: null,
            compile_error: null,
            telemetry: null,
          },
        ],
      };

      await transactProductDb((db) => {
        db.contracts.push(record);
        appendOrgActivity(db, {
          org_id: org.id,
          contract_record_id: record.id,
          contract_code: record.contract_code,
          version_number: 1,
          event_type: 'CONTRACT_CREATED',
          actor_user_id: user.id,
          actor_email: user.email,
          actor_role: membership.role,
          summary: `Created DRAFT contract "${record.title}" (${record.contract_code})`,
          source_clauses: [],
          ledger_entry_hash: null,
        });
      });

      res.status(201).json({ contract: record });
      } catch (err) {
        next(err);
      }
    }
  );

  app.get(
    '/api/v1/contracts/:contractId',
    requireOrgRole(['ADMIN', 'FINANCE', 'REVIEWER', 'READ_ONLY']),
    async (req: AuthenticatedRequest, res, next) => {
      try {
        const orgId = req.orgContext!.org.id;
        const db = await readProductDbAsync();
        const contract = db.contracts.find(
          (c) => c.id === req.params.contractId && c.org_id === orgId
        );
        if (!contract) {
          res.status(404).json({ error: 'Contract not found in the active organisation.', code: 'CONTRACT_NOT_FOUND' });
          return;
        }

        const calculations = db.calculations
          .filter((calc) => calc.contract_record_id === contract.id && calc.org_id === orgId)
          .sort((a, b) => b.calculated_at.localeCompare(a.calculated_at));
        const activity = db.activity_events
          .filter((evt) => evt.contract_record_id === contract.id && evt.org_id === orgId)
          .reverse();

        res.json({ contract, calculations, activity });
      } catch (err) {
        next(err);
      }
    }
  );

  app.post(
    '/api/v1/contracts/:contractId/versions',
    requireOrgRole(['ADMIN', 'FINANCE']),
    async (req: AuthenticatedRequest, res, next) => {
      try {
      const { original_text, original_file_name, change_summary, is_amendment, pdfBase64 } =
        (req.body || {}) as {
          original_text?: string;
          original_file_name?: string;
          change_summary?: string;
          is_amendment?: boolean;
          pdfBase64?: string;
        };

      const cleanText = (typeof original_text === 'string' ? original_text : '').trim();
      if (!cleanText && !pdfBase64) {
        res.status(400).json({ error: 'Provide updated contract text or a PDF document.', code: 'MISSING_CONTRACT_CONTENT' });
        return;
      }

      let pdfSha: string | null = null;
      if (pdfBase64) {
        if (typeof pdfBase64 !== 'string') {
          res.status(400).json({ error: 'pdfBase64 must be a string.', code: 'INVALID_PDF' });
          return;
        }
        const cleanedPdf = pdfBase64.replace(/^data:application\/pdf;base64,/, '');
        const buf = Buffer.from(cleanedPdf, 'base64');
        if (buf.byteLength === 0 || buf.byteLength > 10 * 1024 * 1024) {
          res.status(400).json({ error: 'PDF attachment must be between 1 byte and 10 MB.', code: 'INVALID_PDF_SIZE' });
          return;
        }
        pdfSha = crypto.createHash('sha256').update(buf).digest('hex');
      }

      const orgId = req.orgContext!.org.id;
      const contractId = String(req.params.contractId);
      const membership = req.orgContext!.membership;
      const user = req.auth!.user;

      await withContractLock(orgId, contractId, async () => {
        const nowIso = new Date().toISOString();
        const outcome = await transactProductDb((db) => {
          const contract = db.contracts.find((c) => c.id === contractId && c.org_id === orgId);
          if (!contract) return { error: 'Contract not found in the active organisation.', code: 404 };
          if (contract.status === 'COMPILING') {
            return {
              error: 'Cannot add a new version while compilation is currently in progress.',
              code: 409,
            };
          }

          const nextVersionNum = contract.versions.length + 1;
          const newVersion: ContractVersion = {
            version_number: nextVersionNum,
            created_at: nowIso,
            created_by: user.id,
            created_by_email: user.email,
            change_summary: (typeof change_summary === 'string' && change_summary.trim()
              ? change_summary
              : `Version ${nextVersionNum} amendment`
            ).trim(),
            is_amendment: is_amendment !== false,
            original_file_name: (typeof original_file_name === 'string' && original_file_name.trim()
              ? original_file_name
              : `${contract.contract_code}-v${nextVersionNum}.txt`
            ).trim(),
            original_text: cleanText,
            has_pdf_attachment: Boolean(pdfSha),
            pdf_sha256: pdfSha,
            status: 'DRAFT',
            rules_graph: null,
            rules_hash: null,
            compile_error: null,
            telemetry: null,
          };

          contract.versions.push(newVersion);
          contract.current_version_number = nextVersionNum;
          // New amendment requires fresh compilation and fresh human approval
          contract.status = 'DRAFT';
          contract.approved_at = null;
          contract.approved_by = null;
          contract.rejected_at = null;
          contract.rejected_by = null;
          contract.rejection_reason = null;
          contract.last_error = null;
          contract.updated_at = nowIso;

          appendOrgActivity(db, {
            org_id: orgId,
            contract_record_id: contract.id,
            contract_code: contract.contract_code,
            version_number: nextVersionNum,
            event_type: 'VERSION_ADDED',
            actor_user_id: user.id,
            actor_email: user.email,
            actor_role: membership.role,
            summary: `Uploaded v${nextVersionNum} (${newVersion.change_summary}); status reset to DRAFT for re-review`,
            source_clauses: [],
            ledger_entry_hash: null,
          });

          return { contract, version: newVersion };
        });

        if ('error' in outcome) {
          res.status(outcome.code ?? 400).json({ error: outcome.error });
          return;
        }
        res.status(201).json(outcome);
      });
      } catch (err) {
        next(err);
      }
    }
  );

  app.get(
    '/api/v1/contracts/:contractId/diff',
    requireOrgRole(['ADMIN', 'FINANCE', 'REVIEWER', 'READ_ONLY']),
    async (req: AuthenticatedRequest, res, next) => {
      try {
        const orgId = req.orgContext!.org.id;
        const contract = await getOrgScopedContract(orgId, String(req.params.contractId));
        if (!contract) {
          res.status(404).json({ error: 'Contract not found in the active organisation.' });
          return;
        }

        const toNum = Number(req.query.to) || contract.current_version_number;
        const fromNum = Number(req.query.from) || Math.max(1, toNum - 1);

        const vFrom = contract.versions.find((v) => v.version_number === fromNum);
        const vTo = contract.versions.find((v) => v.version_number === toNum);
        if (!vFrom || !vTo) {
          res.status(400).json({ error: `Invalid version numbers requested (from=${fromNum}, to=${toNum}).` });
          return;
        }

        const diff = computeVersionDiff(contract.contract_code, vFrom, vTo);
        res.json({ diff });
      } catch (err) {
        next(err);
      }
    }
  );

  app.post(
    '/api/v1/contracts/:contractId/compile',
    aiComputeRateLimiter,
    requireOrgRole(['ADMIN', 'FINANCE']),
    async (req: AuthenticatedRequest, res, next) => {
      try {
      const orgId = req.orgContext!.org.id;
      const contractId = String(req.params.contractId);
      const membership = req.orgContext!.membership;
      const user = req.auth!.user;
      const { pdfBase64, contractTextOverride } = (req.body || {}) as {
        pdfBase64?: string;
        contractTextOverride?: string;
      };

      await withContractLock(orgId, contractId, async () => {
        await executeWithIdempotency({
          req,
          res,
          orgId,
          operation: `contract_compile:${contractId}`,
          requestPayload: {
            contractId,
            pdf_sha: pdfBase64 ? computeCanonicalHash(pdfBase64) : null,
            contractTextOverride: contractTextOverride || null,
          },
          handler: async () => {
            const precheck = await transactProductDb((db) => {
              const contract = db.contracts.find((c) => c.id === contractId && c.org_id === orgId);
              if (!contract) return { error: 'Contract not found.', code: 404, errCode: 'CONTRACT_NOT_FOUND' };
              if (contract.status === 'COMPILING') {
                return {
                  error: 'Contract compilation is already in progress.',
                  code: 409,
                  errCode: 'COMPILATION_IN_PROGRESS',
                };
              }
              const ver = getLatestVersion(contract);
              if (!ver) return { error: 'Contract has no versions.', code: 400, errCode: 'NO_VERSIONS' };
              if (typeof contractTextOverride === 'string' && contractTextOverride.trim()) {
                ver.original_text = contractTextOverride.trim();
              }
              contract.status = 'COMPILING';
              contract.last_error = null;
              contract.updated_at = new Date().toISOString();
              ver.status = 'COMPILING';
              ver.compile_error = null;

              appendOrgActivity(db, {
                org_id: orgId,
                contract_record_id: contract.id,
                contract_code: contract.contract_code,
                version_number: ver.version_number,
                event_type: 'COMPILATION_STARTED',
                actor_user_id: user.id,
                actor_email: user.email,
                actor_role: membership.role,
                summary: `Started Gemini 4 Neon compilation for v${ver.version_number}`,
                source_clauses: [],
                ledger_entry_hash: null,
              });

              return {
                contractText: ver.original_text,
                fileName: ver.original_file_name,
                versionNumber: ver.version_number,
                contractCode: contract.contract_code,
              };
            });

            if ('error' in precheck) {
              return {
                statusCode: precheck.code ?? 400,
                body: { error: precheck.error, code: precheck.errCode },
                persistIdempotency: false,
              };
            }

            let compiledOutput: Awaited<ReturnType<typeof compileContractWithNeon>>;
            try {
              const cleanedPdf =
                typeof pdfBase64 === 'string' && pdfBase64
                  ? pdfBase64.replace(/^data:application\/pdf;base64,/, '')
                  : undefined;

              compiledOutput = await compileContractWithNeon({
                contractText: precheck.contractText,
                pdfBase64: cleanedPdf,
                fileName: precheck.fileName,
              });
            } catch (err) {
              const message = (err as Error).message || 'Compilation failed.';
              const failedContract = await transactProductDb((db) => {
                const contract = db.contracts.find((c) => c.id === contractId && c.org_id === orgId);
                if (!contract) return null;
                const ver = contract.versions.find((v) => v.version_number === precheck.versionNumber);
                const nowIso = new Date().toISOString();
                if (ver) {
                  ver.status = 'FAILED';
                  ver.compile_error = message;
                }
                contract.status = 'FAILED';
                contract.last_error = message;
                contract.updated_at = nowIso;

                appendOrgActivity(db, {
                  org_id: orgId,
                  contract_record_id: contract.id,
                  contract_code: contract.contract_code,
                  version_number: precheck.versionNumber,
                  event_type: 'COMPILATION_FAILED',
                  actor_user_id: user.id,
                  actor_email: user.email,
                  actor_role: membership.role,
                  summary: `Compilation FAILED for v${precheck.versionNumber}: ${message}`,
                  source_clauses: [],
                  ledger_entry_hash: null,
                });
                return contract;
              });

              return {
                statusCode: 502,
                body: { error: message, code: 'COMPILATION_FAILED', contract: failedContract },
                persistIdempotency: false,
              };
            }

            const { rulesGraph, modelId, telemetry } = compiledOutput;

            const ledgerEntry = appendLedgerEntry({
              event_type: 'CONTRACT_COMPILED',
              contract_id: rulesGraph.contract_id,
              actor: `Compiler (${modelId} · ${telemetry.thinking_level}) · ${user.email}`,
              summary: `Compiled v${precheck.versionNumber} (${rulesGraph.rules.length} rules; ${rulesGraph.needs_human_review ? 'review required' : 'awaiting human sign-off'})`,
              snapshot: {
                org_id: orgId,
                contract_record_id: contractId,
                version_number: precheck.versionNumber,
                contract_id: rulesGraph.contract_id,
                rules_hash: rulesGraph.rules_hash,
                threshold_basis: rulesGraph.threshold_basis,
                deduction_order_status: rulesGraph.deduction_order_status,
                needs_human_review: rulesGraph.needs_human_review,
                rules_count: rulesGraph.rules.length,
                ambiguities_count: rulesGraph.ambiguities.length,
                thinking_level: telemetry.thinking_level,
                complexity_tier: telemetry.complexity_tier,
                input_tokens: telemetry.input_tokens,
                output_tokens: telemetry.output_tokens,
                thinking_tokens: telemetry.thinking_tokens,
                estimated_cost_usd: telemetry.estimated_cost_usd,
              },
            });

            const updatedContract = await transactProductDb((db) => {
              const contract = db.contracts.find((c) => c.id === contractId && c.org_id === orgId)!;
              const ver = contract.versions.find((v) => v.version_number === precheck.versionNumber)!;
              const nowIso = new Date().toISOString();

              ver.status = 'NEEDS_REVIEW';
              ver.rules_graph = rulesGraph;
              ver.rules_hash = null;
              ver.telemetry = telemetry;
              ver.compile_error = null;

              contract.status = 'NEEDS_REVIEW';
              contract.contract_code = rulesGraph.contract_id || contract.contract_code;
              contract.currency = rulesGraph.currency || contract.currency;
              contract.submitted_for_review_at = nowIso;
              contract.submitted_by = user.email;
              contract.approved_at = null;
              contract.approved_by = null;
              contract.updated_at = nowIso;

              appendOrgActivity(db, {
                org_id: orgId,
                contract_record_id: contract.id,
                contract_code: contract.contract_code,
                version_number: ver.version_number,
                event_type: 'CONTRACT_COMPILED',
                actor_user_id: user.id,
                actor_email: user.email,
                actor_role: membership.role,
                summary: `Compiled v${ver.version_number} via ${modelId} (${telemetry.thinking_level}): ${rulesGraph.rules.length} rules extracted -> NEEDS_REVIEW`,
                source_clauses: rulesGraph.rules.map((r) => r.source_clause).slice(0, 8),
                ledger_entry_hash: ledgerEntry.entry_hash,
              });

              return contract;
            });

            return {
              statusCode: 200,
              body: { contract: updatedContract, rulesGraph, telemetry, ledgerEntry },
            };
          },
        });
      });
      } catch (err) {
        next(err);
      }
    }
  );

  app.post(
    '/api/v1/contracts/:contractId/submit-review',
    requireOrgRole(['ADMIN', 'FINANCE', 'REVIEWER']),
    async (req: AuthenticatedRequest, res, next) => {
      try {
      const orgId = req.orgContext!.org.id;
      const contractId = String(req.params.contractId);
      const membership = req.orgContext!.membership;
      const user = req.auth!.user;

      await withContractLock(orgId, contractId, async () => {
        const outcome = await transactProductDb((db) => {
          const contract = db.contracts.find((c) => c.id === contractId && c.org_id === orgId);
          if (!contract) return { error: 'Contract not found.', code: 404, errCode: 'CONTRACT_NOT_FOUND' };
          if (
            contract.status === 'COMPILING' ||
            contract.status === 'FAILED' ||
            contract.status === 'REJECTED' ||
            contract.status === 'PROCESSED'
          ) {
            return {
              error: `Cannot submit contract for review from ${contract.status} state.`,
              code: 409,
              errCode: 'INVALID_STATUS_TRANSITION',
            };
          }
          const ver = getLatestVersion(contract);
          if (!ver || !ver.rules_graph) {
            return {
              error: 'Compile the contract version before submitting for review.',
              code: 400,
              errCode: 'UNCOMPILED_CONTRACT',
            };
          }
          const nowIso = new Date().toISOString();
          contract.status = 'NEEDS_REVIEW';
          ver.status = 'NEEDS_REVIEW';
          contract.submitted_for_review_at = nowIso;
          contract.submitted_by = user.email;
          contract.updated_at = nowIso;

          appendOrgActivity(db, {
            org_id: orgId,
            contract_record_id: contract.id,
            contract_code: contract.contract_code,
            version_number: ver.version_number,
            event_type: 'SUBMITTED_FOR_REVIEW',
            actor_user_id: user.id,
            actor_email: user.email,
            actor_role: membership.role,
            summary: `Submitted v${ver.version_number} for human review`,
            source_clauses: [],
            ledger_entry_hash: null,
          });
          return { contract };
        });

        if ('error' in outcome) {
          res.status(outcome.code ?? 400).json({ error: outcome.error, code: outcome.errCode });
          return;
        }
        res.json(outcome);
      });
      } catch (err) {
        next(err);
      }
    }
  );

  app.post(
    '/api/v1/contracts/:contractId/approve',
    requireOrgRole(['ADMIN', 'REVIEWER']),
    async (req: AuthenticatedRequest, res, next) => {
      try {
        const orgId = req.orgContext!.org.id;
        const contractId = String(req.params.contractId);
        const membership = req.orgContext!.membership;
        const user = req.auth!.user;
        const { resolutions } = (req.body || {}) as {
          resolutions?: {
            threshold_basis?: 'gross' | 'net';
            deduction_order_status?: 'explicit';
            ambiguity_resolutions?: Record<string, string>;
          };
        };

        await withContractLock(orgId, contractId, async () => {
          await executeWithIdempotency({
            req,
            res,
            orgId,
            operation: `contract_approve:${contractId}`,
            requestPayload: { contractId, resolutions: resolutions || null },
            handler: async () => {
              const existing = await getOrgScopedContract(orgId, contractId);
              if (!existing) {
                return {
                  statusCode: 404,
                  body: { error: 'Contract not found in the active organisation.', code: 'CONTRACT_NOT_FOUND' },
                  persistIdempotency: false,
                };
              }
              if (
                existing.status === 'DRAFT' ||
                existing.status === 'FAILED' ||
                existing.status === 'COMPILING' ||
                existing.status === 'REJECTED' ||
                existing.status === 'PROCESSED'
              ) {
                return {
                  statusCode: 409,
                  body: {
                    error: `Cannot approve contract in ${existing.status} state.`,
                    code: 'INVALID_STATUS_TRANSITION',
                  },
                  persistIdempotency: false,
                };
              }
              const ver = getLatestVersion(existing);
              if (!ver || !ver.rules_graph) {
                return {
                  statusCode: 400,
                  body: { error: 'Cannot approve an uncompiled contract.', code: 'UNCOMPILED_CONTRACT' },
                  persistIdempotency: false,
                };
              }

              const resolutionResult = applyApprovalResolutions(ver.rules_graph, resolutions);
              if (!resolutionResult.ok) {
                return {
                  statusCode: 400,
                  body: {
                    error: resolutionResult.error,
                    code: 'UNRESOLVED_BLOCKING_ISSUES',
                    rulesGraph: resolutionResult.rulesGraph,
                  },
                  persistIdempotency: false,
                };
              }

              const lockedGraph: WaterfallRulesGraph = {
                ...resolutionResult.lockedGraph,
                approved_by: `${user.name} (${user.email} · ${membership.role})`,
              };

              const ledgerEntry = appendLedgerEntry({
                event_type: 'RULES_APPROVED',
                contract_id: lockedGraph.contract_id,
                actor: `${user.email} (${membership.role})`,
                summary: `Approved & locked v${ver.version_number} (${lockedGraph.rules.length} rules · ${lockedGraph.threshold_basis} basis)`,
                snapshot: {
                  org_id: orgId,
                  contract_record_id: existing.id,
                  version_number: ver.version_number,
                  contract_id: lockedGraph.contract_id,
                  rules_hash: lockedGraph.rules_hash,
                  threshold_basis: lockedGraph.threshold_basis,
                  deduction_order_status: lockedGraph.deduction_order_status,
                  approved_at: lockedGraph.approved_at,
                },
              });

              const updated = await transactProductDb((db) => {
                const contract = db.contracts.find((c) => c.id === contractId && c.org_id === orgId)!;
                const targetVer = contract.versions.find((v) => v.version_number === ver.version_number)!;
                const nowIso = new Date().toISOString();

                targetVer.rules_graph = lockedGraph;
                targetVer.rules_hash = lockedGraph.rules_hash || null;
                targetVer.status = 'APPROVED';

                contract.status = 'APPROVED';
                contract.approved_at = nowIso;
                contract.approved_by = `${user.email} (${membership.role})`;
                contract.rejected_at = null;
                contract.rejected_by = null;
                contract.rejection_reason = null;
                contract.updated_at = nowIso;

                appendOrgActivity(db, {
                  org_id: orgId,
                  contract_record_id: contract.id,
                  contract_code: contract.contract_code,
                  version_number: targetVer.version_number,
                  event_type: 'CONTRACT_APPROVED',
                  actor_user_id: user.id,
                  actor_email: user.email,
                  actor_role: membership.role,
                  summary: `Approved & locked v${targetVer.version_number} (rules_hash ${(lockedGraph.rules_hash || '').slice(0, 12)}…)`,
                  source_clauses: lockedGraph.rules.map((r) => r.source_clause).slice(0, 8),
                  ledger_entry_hash: ledgerEntry.entry_hash,
                });

                return contract;
              });

              return {
                statusCode: 200,
                body: { contract: updated, rulesGraph: lockedGraph, ledgerEntry },
              };
            },
          });
        });
      } catch (err) {
        next(err);
      }
    }
  );

  app.post(
    '/api/v1/contracts/:contractId/reject',
    requireOrgRole(['ADMIN', 'REVIEWER']),
    async (req: AuthenticatedRequest, res, next) => {
      try {
      const { reason } = (req.body || {}) as { reason?: string };
      const cleanReason = (typeof reason === 'string' ? reason : '').trim();
      if (cleanReason.length < 3 || cleanReason.length > 1000) {
        res.status(400).json({
          error: 'Provide a concise rejection reason (3-1000 characters).',
          code: 'INVALID_REJECTION_REASON',
        });
        return;
      }

      const orgId = req.orgContext!.org.id;
      const contractId = String(req.params.contractId);
      const membership = req.orgContext!.membership;
      const user = req.auth!.user;
      const nowIso = new Date().toISOString();

      await withContractLock(orgId, contractId, async () => {
        const outcome = await transactProductDb((db) => {
          const contract = db.contracts.find((c) => c.id === contractId && c.org_id === orgId);
          if (!contract) return { error: 'Contract not found.', code: 404, errCode: 'CONTRACT_NOT_FOUND' };
          if (
            contract.status === 'DRAFT' ||
            contract.status === 'COMPILING' ||
            contract.status === 'FAILED' ||
            contract.status === 'PROCESSED'
          ) {
            return {
              error: `Cannot reject contract in ${contract.status} state.`,
              code: 409,
              errCode: 'INVALID_STATUS_TRANSITION',
            };
          }
          const ver = getLatestVersion(contract);
          if (!ver) return { error: 'Contract has no versions.', code: 400, errCode: 'NO_VERSIONS' };

          ver.status = 'REJECTED';
          if (ver.rules_graph) {
            ver.rules_graph.approved = false;
            ver.rules_graph.rules_hash = undefined;
          }
          ver.rules_hash = null;

          contract.status = 'REJECTED';
          contract.approved_at = null;
          contract.approved_by = null;
          contract.rejected_at = nowIso;
          contract.rejected_by = `${user.email} (${membership.role})`;
          contract.rejection_reason = cleanReason;
          contract.updated_at = nowIso;

          appendOrgActivity(db, {
            org_id: orgId,
            contract_record_id: contract.id,
            contract_code: contract.contract_code,
            version_number: ver.version_number,
            event_type: 'CONTRACT_REJECTED',
            actor_user_id: user.id,
            actor_email: user.email,
            actor_role: membership.role,
            summary: `Rejected v${ver.version_number}: ${cleanReason}`,
            source_clauses: [],
            ledger_entry_hash: null,
          });

          return { contract };
        });

        if ('error' in outcome) {
          res.status(outcome.code ?? 400).json({ error: outcome.error, code: outcome.errCode });
          return;
        }
        res.json(outcome);
      });
      } catch (err) {
        next(err);
      }
    }
  );

  app.post(
    '/api/v1/contracts/:contractId/simulate',
    requireOrgRole(['ADMIN', 'FINANCE', 'REVIEWER', 'READ_ONLY']),
    async (req: AuthenticatedRequest, res, next) => {
      try {
        const orgId = req.orgContext!.org.id;
        const { inputs, sensitivityGrossAmounts } = (req.body || {}) as {
          inputs?: CalculationInput;
          sensitivityGrossAmounts?: string[];
        };
        if (!inputs || typeof inputs.gross_revenue !== 'string' || !/^\d+(\.\d{1,6})?$/.test(inputs.gross_revenue.trim())) {
          res.status(400).json({
            error: 'Valid non-negative decimal calculation inputs (gross_revenue) are required.',
            code: 'INVALID_CALCULATION_INPUTS',
          });
          return;
        }

        const contract = await getOrgScopedContract(orgId, String(req.params.contractId));
        if (!contract) {
          res.status(404).json({ error: 'Contract not found.', code: 'CONTRACT_NOT_FOUND' });
          return;
        }
        const ver = getLatestVersion(contract);
        const rulesGraph = ver?.rules_graph;
        if (
          !ver ||
          !rulesGraph ||
          !rulesGraph.approved ||
          rulesGraph.needs_human_review ||
          (contract.status !== 'APPROVED' && contract.status !== 'PROCESSED')
        ) {
          res.status(403).json({
            error: 'Simulation denied: contract version must be APPROVED before running Python Decimal math.',
            code: 'APPROVAL_REQUIRED',
          });
          return;
        }
        if (
          !ver.rules_hash ||
          !rulesGraph.rules_hash ||
          ver.rules_hash !== rulesGraph.rules_hash ||
          computeRulesHash(rulesGraph) !== rulesGraph.rules_hash
        ) {
          res.status(403).json({
            error: 'Simulation denied: rules_hash integrity verification failed.',
            code: 'RULES_INTEGRITY_FAILED',
          });
          return;
        }

        try {
          const primary = await runPythonWaterfall(rulesGraph, inputs);
          let sensitivity: Array<{
            gross_revenue: string;
            net_distributable: string;
            recipient_totals: Record<string, string>;
            total_recouped: string;
          }> = [];
          if (Array.isArray(sensitivityGrossAmounts) && sensitivityGrossAmounts.length > 0) {
            const capped = sensitivityGrossAmounts.slice(0, 8);
            sensitivity = await Promise.all(
              capped.map(async (gross) => {
                const r = await runPythonWaterfall(rulesGraph, { ...inputs, gross_revenue: gross });
                return {
                  gross_revenue: r.gross_revenue,
                  net_distributable: r.net_distributable_revenue,
                  recipient_totals: r.recipient_totals,
                  total_recouped: r.total_recouped,
                };
              })
            );
          }

          res.json({ result: primary, sensitivity });
        } catch (simErr) {
          res.status(400).json({ error: (simErr as Error).message, code: 'SIMULATION_FAILED' });
        }
      } catch (err) {
        next(err);
      }
    }
  );

  app.post(
    '/api/v1/contracts/:contractId/calculate',
    requireOrgRole(['ADMIN', 'FINANCE']),
    async (req: AuthenticatedRequest, res, next) => {
      try {
        const orgId = req.orgContext!.org.id;
        const contractId = String(req.params.contractId);
        const membership = req.orgContext!.membership;
        const user = req.auth!.user;
        const { inputs, period_label, period_start, period_end } = (req.body || {}) as {
          inputs?: CalculationInput;
          period_label?: string;
          period_start?: string;
          period_end?: string;
        };

        if (!inputs || typeof inputs.gross_revenue !== 'string' || !/^\d+(\.\d{1,6})?$/.test(inputs.gross_revenue.trim())) {
          res.status(400).json({
            error: 'Calculation inputs with a valid non-negative decimal gross_revenue string are required.',
            code: 'INVALID_CALCULATION_INPUTS',
          });
          return;
        }
        if (period_start && !/^\d{4}-\d{2}-\d{2}$/.test(period_start.trim())) {
          res.status(400).json({
            error: 'period_start must be formatted as YYYY-MM-DD.',
            code: 'INVALID_PERIOD_DATE',
          });
          return;
        }
        if (period_end && !/^\d{4}-\d{2}-\d{2}$/.test(period_end.trim())) {
          res.status(400).json({
            error: 'period_end must be formatted as YYYY-MM-DD.',
            code: 'INVALID_PERIOD_DATE',
          });
          return;
        }
        if (period_label && period_label.trim().length > 120) {
          res.status(400).json({
            error: 'period_label must not exceed 120 characters.',
            code: 'INVALID_PERIOD_LABEL',
          });
          return;
        }

        await withContractLock(orgId, contractId, async () => {
          await executeWithIdempotency({
            req,
            res,
            orgId,
            operation: `contract_calculate:${contractId}`,
            requestPayload: {
              contractId,
              inputs,
              period_label: period_label || null,
              period_start: period_start || null,
              period_end: period_end || null,
            },
            handler: async () => {
              const contract = await getOrgScopedContract(orgId, contractId);
              if (!contract) {
                return {
                  statusCode: 404,
                  body: { error: 'Contract not found in the active organisation.', code: 'CONTRACT_NOT_FOUND' },
                  persistIdempotency: false,
                };
              }
              const ver = getLatestVersion(contract);
              const rulesGraph = ver?.rules_graph;

              if (
                !ver ||
                !rulesGraph ||
                !rulesGraph.approved ||
                rulesGraph.needs_human_review ||
                (contract.status !== 'APPROVED' && contract.status !== 'PROCESSED')
              ) {
                return {
                  statusCode: 403,
                  body: {
                    error: 'Execution denied: contract must be APPROVED and cleared of human-review blockers.',
                    code: 'APPROVAL_REQUIRED',
                  },
                  persistIdempotency: false,
                };
              }
              if (
                !ver.rules_hash ||
                !rulesGraph.rules_hash ||
                ver.rules_hash !== rulesGraph.rules_hash ||
                computeRulesHash(rulesGraph) !== rulesGraph.rules_hash
              ) {
                return {
                  statusCode: 403,
                  body: {
                    error: 'Execution denied: Rules Graph hash mismatch detected. Re-approve rules first.',
                    code: 'RULES_INTEGRITY_FAILED',
                  },
                  persistIdempotency: false,
                };
              }

              let result: Awaited<ReturnType<typeof runPythonWaterfall>>;
              try {
                result = await runPythonWaterfall(rulesGraph, inputs);
              } catch (err) {
                return {
                  statusCode: 400,
                  body: { error: (err as Error).message, code: 'CALCULATION_FAILED' },
                  persistIdempotency: false,
                };
              }

              const nowIso = new Date().toISOString();
              const todayDate = nowIso.slice(0, 10);
              const monthLabel = nowIso.slice(0, 7);

              const ledgerEntry = appendLedgerEntry({
                event_type: 'PAYOUT_CALCULATED',
                contract_id: rulesGraph.contract_id,
                actor: `Python Decimal (${result.engine_metadata.python_version}) · ${user.email}`,
                summary: `Calculated ${result.currency} ${result.gross_revenue} (${period_label || monthLabel}; discrepancy ${result.reconciliation_check.discrepancy})`,
                snapshot: {
                  org_id: orgId,
                  contract_record_id: contract.id,
                  version_number: ver.version_number,
                  period_label: (period_label || monthLabel).trim(),
                  contract_id: rulesGraph.contract_id,
                  rules_hash: result.engine_metadata.rules_hash,
                  inputs,
                  recipient_totals: result.recipient_totals,
                  reconciliation_check: result.reconciliation_check,
                },
              });

              const calcRecord: PersistedCalculationRecord = {
                id: generateId('CALC'),
                org_id: orgId,
                contract_record_id: contract.id,
                contract_code: contract.contract_code,
                contract_title: contract.title,
                version_number: ver.version_number,
                rules_hash: result.engine_metadata.rules_hash,
                period_label: (period_label || monthLabel).trim(),
                period_start: (period_start || `${monthLabel}-01`).trim(),
                period_end: (period_end || todayDate).trim(),
                inputs,
                result,
                payout_status: 'CALCULATED',
                payment_reference: null,
                paid_confirmed_at: null,
                paid_confirmed_by: null,
                calculated_by: user.id,
                calculated_by_email: user.email,
                calculated_at: nowIso,
                ledger_entry_hash: ledgerEntry.entry_hash,
              };

              const updatedContract = await transactProductDb((db) => {
                db.calculations.push(calcRecord);
                const target = db.contracts.find((c) => c.id === contract.id && c.org_id === orgId)!;
                const targetVer = target.versions.find((v) => v.version_number === ver.version_number)!;
                target.status = 'PROCESSED';
                targetVer.status = 'PROCESSED';
                target.updated_at = nowIso;

                appendOrgActivity(db, {
                  org_id: orgId,
                  contract_record_id: target.id,
                  contract_code: target.contract_code,
                  version_number: ver.version_number,
                  event_type: 'CALCULATION_RECORDED',
                  actor_user_id: user.id,
                  actor_email: user.email,
                  actor_role: membership.role,
                  summary: `Executed Python Decimal payout for ${calcRecord.period_label}: ${result.currency} ${result.gross_revenue} gross (balanced=${result.reconciliation_check.balanced}) -> PROCESSED`,
                  source_clauses: result.steps.map((s) => s.source_clause),
                  ledger_entry_hash: ledgerEntry.entry_hash,
                });
                return target;
              });

              return {
                statusCode: 201,
                body: {
                  calculation: calcRecord,
                  contract: updatedContract,
                  result,
                  ledgerEntry,
                },
              };
            },
          });
        });
      } catch (err) {
        next(err);
      }
    }
  );

  app.post(
    '/api/v1/contracts/:contractId/audit-webhook',
    aiComputeRateLimiter,
    requireOrgRole(['ADMIN', 'FINANCE']),
    async (req: AuthenticatedRequest, res, next) => {
      try {
        const orgId = req.orgContext!.org.id;
        const contractId = String(req.params.contractId);
        const membership = req.orgContext!.membership;
        const user = req.auth!.user;
        const { webhook } = (req.body || {}) as { webhook?: WebhookPayload };

        if (!webhook || typeof webhook !== 'object') {
          res.status(400).json({ error: 'webhook payload is required.', code: 'MISSING_WEBHOOK' });
          return;
        }
        const cleanWebhookId = typeof webhook.webhook_id === 'string' ? webhook.webhook_id.trim() : '';
        if (!cleanWebhookId || cleanWebhookId.length > 128) {
          res.status(400).json({
            error: 'webhook.webhook_id is required (1-128 characters).',
            code: 'INVALID_WEBHOOK_ID',
          });
          return;
        }

        await withContractLock(orgId, contractId, async () => {
          await executeWithIdempotency({
            req,
            res,
            orgId,
            operation: `webhook_audit:${contractId}`,
            requestPayload: { contractId, webhook },
            handler: async () => {
              const db = await readProductDbAsync();
              const contract = db.contracts.find((c) => c.id === contractId && c.org_id === orgId);
              if (!contract) {
                return {
                  statusCode: 404,
                  body: { error: 'Contract not found.', code: 'CONTRACT_NOT_FOUND' },
                  persistIdempotency: false,
                };
              }
              const ver = getLatestVersion(contract);
              const rulesGraph = ver?.rules_graph;
              if (
                !ver ||
                !rulesGraph ||
                !rulesGraph.approved ||
                rulesGraph.needs_human_review ||
                (contract.status !== 'APPROVED' && contract.status !== 'PROCESSED')
              ) {
                return {
                  statusCode: 403,
                  body: {
                    error: 'Webhook audit denied: Approve and lock contract rules before auditing webhooks.',
                    code: 'APPROVAL_REQUIRED',
                  },
                  persistIdempotency: false,
                };
              }
              if (
                !ver.rules_hash ||
                !rulesGraph.rules_hash ||
                ver.rules_hash !== rulesGraph.rules_hash ||
                computeRulesHash(rulesGraph) !== rulesGraph.rules_hash
              ) {
                return {
                  statusCode: 403,
                  body: {
                    error: 'Webhook audit denied: rules_hash verification failed.',
                    code: 'RULES_INTEGRITY_FAILED',
                  },
                  persistIdempotency: false,
                };
              }

              // Duplicate webhook prevention by (orgId, contractId, webhook_id)
              const payloadHash = computeCanonicalHash({ webhook, rules_hash: rulesGraph.rules_hash });
              const existingAudit = (db.webhook_audits || []).find(
                (w) =>
                  w.org_id === orgId &&
                  w.contract_record_id === contract.id &&
                  w.webhook_id === cleanWebhookId
              );
              if (existingAudit) {
                if (existingAudit.payload_hash !== payloadHash) {
                  return {
                    statusCode: 409,
                    body: {
                      error: `Duplicate webhook_id "${cleanWebhookId}" received with conflicting payload.`,
                      code: 'DUPLICATE_WEBHOOK_PAYLOAD_CONFLICT',
                    },
                    persistIdempotency: false,
                  };
                }
                res.setHeader('Idempotent-Replayed', 'true');
                return {
                  statusCode: 200,
                  body: {
                    audit: existingAudit.audit,
                    modelId: existingAudit.model_id,
                    telemetry: existingAudit.telemetry,
                    ledger_entry_hash: existingAudit.ledger_entry_hash,
                    duplicate_webhook_prevented: true,
                  },
                };
              }

              let auditOutput: Awaited<ReturnType<typeof auditWebhookWithHydrogen>>;
              try {
                auditOutput = await auditWebhookWithHydrogen({ rulesGraph, webhook });
              } catch (err) {
                return {
                  statusCode: 502,
                  body: {
                    error: (err as Error).message || 'Webhook audit failed.',
                    code: 'WEBHOOK_AUDIT_FAILED',
                  },
                  persistIdempotency: false,
                };
              }

              const { audit, modelId, telemetry } = auditOutput;

              const ledgerEntry = appendLedgerEntry({
                event_type: 'WEBHOOK_AUDITED',
                contract_id: rulesGraph.contract_id,
                actor: `Auditor (${modelId} · ${telemetry.thinking_level}) · ${user.email}`,
                summary: `Webhook ${cleanWebhookId} (${webhook.provider}): ${audit.status} (net variance ${audit.net_variance})`,
                snapshot: {
                  org_id: orgId,
                  contract_record_id: contract.id,
                  version_number: ver.version_number,
                  audit_id: audit.audit_id,
                  webhook_id: audit.webhook_id,
                  status: audit.status,
                  net_variance: audit.net_variance,
                  discrepancies_count: audit.discrepancies.length,
                  party_comparison: audit.party_comparison,
                  thinking_level: telemetry.thinking_level,
                  complexity_tier: telemetry.complexity_tier,
                  input_tokens: telemetry.input_tokens,
                  output_tokens: telemetry.output_tokens,
                  thinking_tokens: telemetry.thinking_tokens,
                  estimated_cost_usd: telemetry.estimated_cost_usd,
                },
              });

              const persistedWebhook: PersistedWebhookAuditRecord = {
                id: generateId('WBA'),
                org_id: orgId,
                contract_record_id: contract.id,
                contract_code: contract.contract_code,
                version_number: ver.version_number,
                webhook_id: cleanWebhookId,
                provider: webhook.provider || 'unknown',
                payload_hash: payloadHash,
                audit,
                model_id: modelId,
                telemetry,
                ledger_entry_hash: ledgerEntry.entry_hash,
                audited_by: user.email,
                audited_at: new Date().toISOString(),
              };

              await transactProductDb((mutableDb) => {
                if (!Array.isArray(mutableDb.webhook_audits)) {
                  mutableDb.webhook_audits = [];
                }
                mutableDb.webhook_audits.push(persistedWebhook);
                appendOrgActivity(mutableDb, {
                  org_id: orgId,
                  contract_record_id: contract.id,
                  contract_code: contract.contract_code,
                  version_number: ver.version_number,
                  event_type: 'WEBHOOK_AUDITED',
                  actor_user_id: user.id,
                  actor_email: user.email,
                  actor_role: membership.role,
                  summary: `Audited webhook ${cleanWebhookId}: ${audit.status} (variance ${audit.net_variance})`,
                  source_clauses: audit.discrepancies.map((d) => d.source_clause).filter(Boolean),
                  ledger_entry_hash: ledgerEntry.entry_hash,
                });
              });

              return {
                statusCode: 200,
                body: { audit, modelId, telemetry, ledgerEntry, duplicate_webhook_prevented: false },
              };
            },
          });
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // --- 5. Financial Reporting, Payout Status & CSV / PDF Export Routes ---
  app.get(
    '/api/v1/reports',
    requireOrgRole(['ADMIN', 'FINANCE', 'REVIEWER', 'READ_ONLY']),
    async (req: AuthenticatedRequest, res, next) => {
      try {
        const orgId = req.orgContext!.org.id;
        const contractId = typeof req.query.contractId === 'string' ? req.query.contractId : '';
        const period = typeof req.query.period === 'string' ? req.query.period.trim().toLowerCase() : '';
        const payoutStatus = typeof req.query.payoutStatus === 'string' ? req.query.payoutStatus : '';

        const db = await readProductDbAsync();
        let calcs = db.calculations.filter((c) => c.org_id === orgId);

        if (contractId && contractId !== 'ALL') {
          calcs = calcs.filter((c) => c.contract_record_id === contractId);
        }
        if (period) {
          calcs = calcs.filter((c) => c.period_label.toLowerCase().includes(period));
        }
        if (payoutStatus && payoutStatus !== 'ALL') {
          calcs = calcs.filter((c) => c.payout_status === payoutStatus);
        }

        calcs = [...calcs].sort((a, b) => b.calculated_at.localeCompare(a.calculated_at));

        res.json({
          calculations: calcs,
          summaries_by_currency: aggregateFinancialSummaries(calcs),
        });
      } catch (err) {
        next(err);
      }
    }
  );

  app.patch(
    '/api/v1/reports/:calcId/payout-status',
    requireOrgRole(['ADMIN', 'FINANCE']),
    async (req: AuthenticatedRequest, res, next) => {
      try {
      const { payout_status, payment_reference } = (req.body || {}) as {
        payout_status?: PayoutStatus;
        payment_reference?: string;
      };
      const validStatuses: PayoutStatus[] = ['CALCULATED', 'PENDING_SETTLEMENT', 'PAYMENT_CONFIRMED'];
      if (!payout_status || !validStatuses.includes(payout_status)) {
        res.status(400).json({ error: 'Invalid payout_status.', code: 'INVALID_PAYOUT_STATUS' });
        return;
      }

      const cleanRef = (typeof payment_reference === 'string' ? payment_reference : '').trim();
      if (payout_status === 'PAYMENT_CONFIRMED' && (cleanRef.length < 3 || cleanRef.length > 120)) {
        res.status(400).json({
          error:
            'External payment reference ID (3-120 characters) is required before marking a payout as PAYMENT_CONFIRMED.',
          code: 'MISSING_PAYMENT_REFERENCE',
        });
        return;
      }

      const orgId = req.orgContext!.org.id;
      const calcId = String(req.params.calcId);
      const membership = req.orgContext!.membership;
      const user = req.auth!.user;

      await withOperationLock(`payout:${orgId}:${calcId}`, async () => {
        await executeWithIdempotency({
          req,
          res,
          orgId,
          operation: `payout_status:${calcId}`,
          requestPayload: { calcId, payout_status, payment_reference: cleanRef },
          handler: async () => {
            const nowIso = new Date().toISOString();
            const outcome = await transactProductDb((db) => {
              const calc = db.calculations.find((c) => c.id === calcId && c.org_id === orgId);
              if (!calc) {
                return {
                  error: 'Calculation record not found in this organisation.',
                  code: 404,
                  errCode: 'CALCULATION_NOT_FOUND',
                };
              }

              // Immutable PAYMENT_CONFIRMED lock
              if (calc.payout_status === 'PAYMENT_CONFIRMED') {
                if (payout_status === 'PAYMENT_CONFIRMED' && calc.payment_reference === cleanRef) {
                  return { calculation: calc, idempotent_replay: true };
                }
                return {
                  error:
                    'Payout is already PAYMENT_CONFIRMED and cannot be reverted or assigned a different payment reference.',
                  code: 409,
                  errCode: 'PAYOUT_IMMUTABLE',
                };
              }

              // Prevent reusing the same external payment reference across multiple payouts in an org
              if (payout_status === 'PAYMENT_CONFIRMED') {
                const duplicateRef = db.calculations.find(
                  (c) =>
                    c.org_id === orgId &&
                    c.id !== calc.id &&
                    c.payment_reference &&
                    c.payment_reference.toLowerCase() === cleanRef.toLowerCase()
                );
                if (duplicateRef) {
                  return {
                    error: `Payment reference "${cleanRef}" is already assigned to calculation ${duplicateRef.id}.`,
                    code: 409,
                    errCode: 'DUPLICATE_PAYMENT_REFERENCE',
                  };
                }
              }

              calc.payout_status = payout_status;
              if (payout_status === 'PAYMENT_CONFIRMED') {
                calc.payment_reference = cleanRef;
                calc.paid_confirmed_at = nowIso;
                calc.paid_confirmed_by = `${user.email} (${membership.role})`;
              } else {
                calc.payment_reference = cleanRef || null;
                calc.paid_confirmed_at = null;
                calc.paid_confirmed_by = null;
              }

              appendOrgActivity(db, {
                org_id: orgId,
                contract_record_id: calc.contract_record_id,
                contract_code: calc.contract_code,
                version_number: calc.version_number,
                event_type: 'PAYOUT_STATUS_UPDATED',
                actor_user_id: user.id,
                actor_email: user.email,
                actor_role: membership.role,
                summary: `Updated ${calc.id} (${calc.period_label}) payout status to ${payout_status}${calc.payment_reference ? ` (Ref: ${calc.payment_reference})` : ''}`,
                source_clauses: [],
                ledger_entry_hash: calc.ledger_entry_hash,
              });

              return { calculation: calc };
            });

            if ('error' in outcome) {
              return {
                statusCode: outcome.code ?? 400,
                body: { error: outcome.error, code: outcome.errCode },
                persistIdempotency: false,
              };
            }
            return {
              statusCode: 200,
              body: outcome,
            };
          },
        });
      });
      } catch (err) {
        next(err);
      }
    }
  );

  app.get(
    '/api/v1/reports/export.csv',
    requireOrgRole(['ADMIN', 'FINANCE', 'REVIEWER', 'READ_ONLY']),
    async (req: AuthenticatedRequest, res, next) => {
      try {
        const org = req.orgContext!.org;
        const membership = req.orgContext!.membership;
        const user = req.auth!.user;
        const contractId = typeof req.query.contractId === 'string' ? req.query.contractId : '';

        const db = await readProductDbAsync();
        if (contractId && contractId !== 'ALL') {
          const owned = db.contracts.some((c) => c.id === contractId && c.org_id === org.id);
          if (!owned) {
            res.status(404).json({
              error: 'Contract not found in the active organisation.',
              code: 'CONTRACT_NOT_FOUND',
            });
            return;
          }
        }

        let calcs = db.calculations.filter((c) => c.org_id === org.id);
        if (contractId && contractId !== 'ALL') {
          calcs = calcs.filter((c) => c.contract_record_id === contractId);
        }

        const csv = buildFinancialReportCsv(calcs);
        await transactProductDb((mutableDb) => {
          appendOrgActivity(mutableDb, {
            org_id: org.id,
            contract_record_id: contractId && contractId !== 'ALL' ? contractId : null,
            contract_code: null,
            version_number: null,
            event_type: 'REPORT_EXPORTED',
            actor_user_id: user.id,
            actor_email: user.email,
            actor_role: membership.role,
            summary: `Exported CSV financial report (${calcs.length} settlement records)`,
            source_clauses: [],
            ledger_entry_hash: null,
          });
        });

        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        formatSafeCsvAttachmentHeader(res, `streamsplit-${org.slug}-report.csv`);
        res.send(csv);
      } catch (err) {
        next(err);
      }
    }
  );

  app.get(
    '/api/v1/reports/:calcId/statement.pdf',
    requireOrgRole(['ADMIN', 'FINANCE', 'REVIEWER', 'READ_ONLY']),
    async (req: AuthenticatedRequest, res, next) => {
      try {
        const org = req.orgContext!.org;
        const membership = req.orgContext!.membership;
        const user = req.auth!.user;
        const db = await readProductDbAsync();
        const calc = db.calculations.find(
          (c) => c.id === req.params.calcId && c.org_id === org.id
        );
        if (!calc) {
          res.status(404).json({
            error: 'Calculation record not found in this organisation.',
            code: 'CALCULATION_NOT_FOUND',
          });
          return;
        }

        const pdfBuf = buildPayoutStatementPdfBuffer(calc, org.name);
        await transactProductDb((mutableDb) => {
          appendOrgActivity(mutableDb, {
            org_id: org.id,
            contract_record_id: calc.contract_record_id,
            contract_code: calc.contract_code,
            version_number: calc.version_number,
            event_type: 'REPORT_EXPORTED',
            actor_user_id: user.id,
            actor_email: user.email,
            actor_role: membership.role,
            summary: `Downloaded PDF payout statement for ${calc.contract_code} (${calc.period_label})`,
            source_clauses: [],
            ledger_entry_hash: calc.ledger_entry_hash,
          });
        });

        res.setHeader('Content-Type', 'application/pdf');
        formatSafeCsvAttachmentHeader(
          res,
          `streamsplit-${calc.contract_code}-${calc.period_label}-statement.pdf`
        );
        res.send(pdfBuf);
      } catch (err) {
        next(err);
      }
    }
  );
}
