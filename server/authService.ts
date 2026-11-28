import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type {
  AuthSessionSummary,
  IdentityProviderType,
  OrgMembership,
  OrgRole,
  Organisation,
  ProductActivityEvent,
  UserProfile,
} from '../src/types/streamsplit.ts';
import { isProductionMode } from './config.ts';
import {
  generateId,
  readProductDbAsync,
  transactProductDb,
  type PersistedAuthSession,
  type ProductDatabaseSchema,
  type StoredUserRecord,
} from './productStore.ts';

export const SESSION_COOKIE_NAME = 'streamsplit_sid';

// Signing secret kept in env or ephemeral in-memory randomBytes(32) — never written to disk.
// In NODE_ENV=production, ephemeral fallback is disallowed.
const EPHEMERAL_SESSION_SECRET = crypto.randomBytes(32).toString('hex');

function getSessionSecret(): string {
  const configured = process.env.STREAMSPLIT_SESSION_SECRET?.trim();
  if (configured) return configured;
  if (isProductionMode()) {
    throw new Error(
      'STREAMSPLIT_SESSION_SECRET must be set in production (ephemeral session secrets are disallowed).'
    );
  }
  return EPHEMERAL_SESSION_SECRET;
}

export function getSessionTtlSeconds(): number {
  const parsed = Number(process.env.STREAMSPLIT_SESSION_TTL_HOURS || '24');
  const clampedHours = Number.isFinite(parsed) ? Math.min(Math.max(parsed, 1), 168) : 24;
  return Math.floor(clampedHours * 3600);
}

export interface AuthTokenPayload {
  sub: string;
  email: string;
  sid?: string;
  iat: number;
  exp: number;
}

export interface AuthContext {
  user: UserProfile;
  memberships: OrgMembership[];
  authMethod: 'cookie' | 'bearer';
  sessionId: string | null;
  csrfToken: string | null;
  mfaVerified: boolean;
  lastReauthAt: string | null;
}

export interface AuthFailure {
  status: number;
  code: string;
  error: string;
}

export interface AuthenticatedRequest extends Request {
  auth?: AuthContext;
  orgContext?: {
    org: Organisation;
    membership: OrgMembership;
  };
}

export function hashPassword(password: string): { hash: string; salt: string } {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return { hash: derived, salt };
}

export function verifyPassword(password: string, storedHash: string, salt: string): boolean {
  try {
    if (!storedHash || !salt) return false;
    const candidate = crypto.scryptSync(password, salt, 64);
    const expected = Buffer.from(storedHash, 'hex');
    if (candidate.length !== expected.length) return false;
    return crypto.timingSafeEqual(candidate, expected);
  } catch {
    return false;
  }
}

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf-8').digest('hex');
}

export function parseCookieHeader(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const segment of cookieHeader.split(';')) {
    const idx = segment.indexOf('=');
    if (idx <= 0) continue;
    const key = segment.slice(0, idx).trim();
    const val = segment.slice(idx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

/**
 * Sets the HttpOnly session cookie with cross-site iframe compatibility attributes:
 * HttpOnly; Secure; SameSite=None; Partitioned; Path=/
 */
export function setSessionCookie(res: Response, rawSessionToken: string, maxAgeSeconds: number): void {
  const cookieValue = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(rawSessionToken)}`,
    'Path=/',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
    'HttpOnly',
    'Secure',
    'SameSite=None',
    'Partitioned',
  ].join('; ');
  res.append('Set-Cookie', cookieValue);
}

export function clearSessionCookie(res: Response): void {
  const cookieValue = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
    'HttpOnly',
    'Secure',
    'SameSite=None',
    'Partitioned',
  ].join('; ');
  res.append('Set-Cookie', cookieValue);
}

export function createSessionToken(user: StoredUserRecord, sessionId?: string): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const ttlSec = getSessionTtlSeconds();
  const payload: AuthTokenPayload = {
    sub: user.id,
    email: user.email,
    ...(sessionId ? { sid: sessionId } : {}),
    iat: nowSec,
    exp: nowSec + ttlSec,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf-8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', getSessionSecret())
    .update(payloadB64)
    .digest('base64url');
  return `v1.${payloadB64}.${sig}`;
}

export function verifySessionToken(token: string): AuthTokenPayload | null {
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return null;
  const [, payloadB64, sig] = parts;
  let secret: string;
  try {
    secret = getSessionSecret();
  } catch {
    return null;
  }
  const expectedSig = crypto.createHmac('sha256', secret).update(payloadB64).digest('base64url');
  const sigBuf = Buffer.from(sig, 'utf-8');
  const expBuf = Buffer.from(expectedSig, 'utf-8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(
      Buffer.from(payloadB64, 'base64url').toString('utf-8')
    ) as AuthTokenPayload;
    if (!parsed.sub || !parsed.exp || parsed.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export async function issueServerSession(
  req: Request,
  res: Response,
  params: {
    user: StoredUserRecord;
    provider: IdentityProviderType;
    mfaVerified?: boolean;
    mfaFactors?: string[];
  }
): Promise<{
  session: PersistedAuthSession;
  csrfToken: string;
  bearerToken: string;
}> {
  const rawCookieToken = crypto.randomBytes(32).toString('base64url');
  const tokenHash = sha256Hex(rawCookieToken);
  const csrfToken = crypto.randomBytes(24).toString('hex');
  const ttlSec = getSessionTtlSeconds();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlSec * 1000);
  const ipRaw =
    (typeof req.headers['x-forwarded-for'] === 'string'
      ? req.headers['x-forwarded-for'].split(',')[0]?.trim()
      : req.ip) || null;
  const userAgent = (req.header('user-agent') || '').slice(0, 240) || null;

  const sessionRecord: PersistedAuthSession = {
    id: generateId('SES'),
    session_token_hash: tokenHash,
    user_id: params.user.id,
    provider: params.provider,
    firebase_uid: params.user.firebase_uid ?? null,
    csrf_token: csrfToken,
    mfa_verified: Boolean(params.mfaVerified),
    mfa_factors: params.mfaFactors ? [...params.mfaFactors] : [],
    auth_time: now.toISOString(),
    created_at: now.toISOString(),
    expires_at: expiresAt.toISOString(),
    revoked_at: null,
    revocation_reason: null,
    last_reauth_at: now.toISOString(),
    ip_hint: ipRaw ? sha256Hex(ipRaw).slice(0, 24) : null,
    user_agent_hint: userAgent,
  };

  await transactProductDb((db) => {
    if (!Array.isArray(db.auth_sessions)) db.auth_sessions = [];
    // Prune expired/revoked sessions older than 7 days to keep store tidy
    const cutoffMs = Date.now() - 7 * 24 * 3600 * 1000;
    db.auth_sessions = db.auth_sessions.filter((s) => {
      if (!s.revoked_at && Date.parse(s.expires_at) > Date.now()) return true;
      return Date.parse(s.created_at) > cutoffMs;
    });
    db.auth_sessions.push({ ...sessionRecord, mfa_factors: [...sessionRecord.mfa_factors] });

    const targetUser = db.users.find((u) => u.id === params.user.id);
    if (targetUser) {
      targetUser.last_login_at = now.toISOString();
    }
  });

  // Strictly issue cookie only after session persistence commits
  setSessionCookie(res, rawCookieToken, ttlSec);
  const bearerToken = createSessionToken(params.user, sessionRecord.id);

  return {
    session: sessionRecord,
    csrfToken,
    bearerToken,
  };
}

export async function revokeSessionById(sessionId: string): Promise<boolean> {
  return transactProductDb((db) => {
    if (!Array.isArray(db.auth_sessions)) return false;
    const found = db.auth_sessions.find((s) => s.id === sessionId && !s.revoked_at);
    if (found) {
      found.revoked_at = new Date().toISOString();
      return true;
    }
    return false;
  });
}

export async function revokeAllUserSessions(userId: string): Promise<number> {
  const nowIso = new Date().toISOString();
  return transactProductDb((db) => {
    if (!Array.isArray(db.auth_sessions)) db.auth_sessions = [];
    let count = 0;
    for (const s of db.auth_sessions) {
      if (s.user_id === userId && !s.revoked_at) {
        s.revoked_at = nowIso;
        count += 1;
      }
    }
    const target = db.users.find((u) => u.id === userId);
    if (target) {
      target.sessions_revoked_before = nowIso;
    }
    return count;
  });
}

export async function markSessionReauthenticated(
  sessionId: string,
  options?: { mfaVerified?: boolean; mfaFactors?: string[] }
): Promise<void> {
  const nowIso = new Date().toISOString();
  await transactProductDb((db) => {
    if (!Array.isArray(db.auth_sessions)) return;
    const found = db.auth_sessions.find((s) => s.id === sessionId && !s.revoked_at);
    if (found) {
      found.last_reauth_at = nowIso;
      if (options?.mfaVerified !== undefined) {
        found.mfa_verified = options.mfaVerified;
      }
      if (options?.mfaFactors) {
        found.mfa_factors = [...options.mfaFactors];
      }
    }
  });
}

export function isSessionRecentlyReauthenticated(auth: AuthContext, maxAgeMinutes = 15): boolean {
  if (!auth.lastReauthAt) return false;
  const ts = Date.parse(auth.lastReauthAt);
  if (Number.isNaN(ts)) return false;
  return Date.now() - ts <= maxAgeMinutes * 60 * 1000;
}

export async function getUserActiveSessions(
  userId: string,
  currentSessionId?: string | null
): Promise<AuthSessionSummary[]> {
  const db = await readProductDbAsync();
  const nowMs = Date.now();
  const sessions = Array.isArray(db.auth_sessions) ? db.auth_sessions : [];
  return sessions
    .filter((s) => s.user_id === userId && !s.revoked_at && Date.parse(s.expires_at) > nowMs)
    .map((s) => ({
      id: s.id,
      provider: s.provider,
      mfa_verified: Boolean(s.mfa_verified),
      mfa_factors: Array.isArray(s.mfa_factors) ? s.mfa_factors : [],
      created_at: s.created_at,
      expires_at: s.expires_at,
      last_reauth_at: s.last_reauth_at,
      current: Boolean(currentSessionId && s.id === currentSessionId),
    }));
}

export function toPublicUser(u: StoredUserRecord): UserProfile {
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    created_at: u.created_at,
    email_verified: Boolean(u.email_verified),
    account_status: u.account_status || 'ACTIVE',
    firebase_uid: u.firebase_uid ?? null,
    auth_providers:
      Array.isArray(u.auth_providers) && u.auth_providers.length > 0
        ? u.auth_providers
        : [u.firebase_uid ? 'firebase' : 'local_legacy'],
    migration_status: u.migration_status || (u.firebase_uid ? 'NATIVE_FIREBASE' : 'LEGACY_LOCAL'),
    mfa_enrolled: Boolean(u.mfa_enrolled),
    mfa_factors: Array.isArray(u.mfa_factors) ? u.mfa_factors : [],
    last_login_at: u.last_login_at ?? null,
  };
}

export function enrichMemberships(db: ProductDatabaseSchema, userId: string): OrgMembership[] {
  const orgMap = new Map(db.organisations.map((o) => [o.id, o]));
  return db.memberships
    .filter((m) => m.user_id === userId)
    .map((m) => {
      const org = orgMap.get(m.org_id);
      return {
        ...m,
        membership_status: m.membership_status || 'ACTIVE',
        org_name: org?.name,
        org_type: org?.org_type,
        is_sandbox: org?.is_sandbox,
      };
    });
}

function checkAccountActive(user: StoredUserRecord): AuthFailure | null {
  const status = user.account_status || 'ACTIVE';
  if (status === 'DISABLED') {
    return {
      status: 403,
      code: 'ACCOUNT_DISABLED',
      error: 'This user account has been disabled. Contact your organisation administrator.',
    };
  }
  if (status === 'SUSPENDED') {
    return {
      status: 403,
      code: 'ACCOUNT_SUSPENDED',
      error: 'This user account is currently suspended.',
    };
  }
  return null;
}

function authenticateRequestWithDb(
  req: AuthenticatedRequest,
  db: ProductDatabaseSchema
): {
  auth: AuthContext | null;
  failure?: AuthFailure;
} {
  const sessions = Array.isArray(db.auth_sessions) ? db.auth_sessions : [];

  // 1. Bearer token auth (API clients / non-browser automation / backward compatibility)
  const authHeader = req.header('authorization');
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice('Bearer '.length).trim();
    const payload = verifySessionToken(token);
    if (!payload) {
      return {
        auth: null,
        failure: {
          status: 401,
          code: 'INVALID_SESSION_TOKEN',
          error: 'Invalid or expired authentication token.',
        },
      };
    }

    const user = db.users.find((u) => u.id === payload.sub);
    if (!user) {
      return {
        auth: null,
        failure: {
          status: 401,
          code: 'USER_NOT_FOUND',
          error: 'Authenticated user record no longer exists.',
        },
      };
    }

    if (user.sessions_revoked_before) {
      const revokedBeforeMs = Date.parse(user.sessions_revoked_before);
      // JWT iat has 1-second resolution; subtract 1000ms tolerance only for same-second creation,
      // while rejecting any token issued strictly before revocation or matching a revoked session ID.
      if (!Number.isNaN(revokedBeforeMs) && payload.iat * 1000 + 999 < revokedBeforeMs) {
        return {
          auth: null,
          failure: {
            status: 401,
            code: 'SESSION_REVOKED',
            error: 'Session has been revoked. Please sign in again.',
          },
        };
      }
    }

    let linkedSession: PersistedAuthSession | undefined;
    if (payload.sid) {
      linkedSession = sessions.find((s) => s.id === payload.sid && s.user_id === user.id);
      if (
        !linkedSession ||
        linkedSession.revoked_at ||
        Date.parse(linkedSession.expires_at) <= Date.now()
      ) {
        return {
          auth: null,
          failure: {
            status: 401,
            code: 'SESSION_REVOKED',
            error: 'Session has been revoked or expired. Please sign in again.',
          },
        };
      }
    }

    const accountError = checkAccountActive(user);
    if (accountError) return { auth: null, failure: accountError };

    return {
      auth: {
        user: toPublicUser(user),
        memberships: enrichMemberships(db, user.id),
        authMethod: 'bearer',
        sessionId: linkedSession?.id || payload.sid || null,
        csrfToken: linkedSession?.csrf_token || null,
        mfaVerified: Boolean(linkedSession?.mfa_verified),
        lastReauthAt: linkedSession?.last_reauth_at || new Date(payload.iat * 1000).toISOString(),
      },
    };
  }

  // 2. HttpOnly server-managed session cookie (primary browser authentication)
  const cookies = parseCookieHeader(req.header('cookie'));
  const rawSid = cookies[SESSION_COOKIE_NAME];
  if (!rawSid) {
    return { auth: null };
  }

  const candidateHash = sha256Hex(rawSid);
  const session = sessions.find((s) => s.session_token_hash === candidateHash);
  if (!session || session.revoked_at || Date.parse(session.expires_at) <= Date.now()) {
    return {
      auth: null,
      failure: {
        status: 401,
        code: 'SESSION_EXPIRED_OR_REVOKED',
        error: 'Your session has expired or been revoked. Please sign in again.',
      },
    };
  }

  const user = db.users.find((u) => u.id === session.user_id);
  if (!user) {
    return {
      auth: null,
      failure: {
        status: 401,
        code: 'USER_NOT_FOUND',
        error: 'Session user record no longer exists.',
      },
    };
  }

  if (user.sessions_revoked_before) {
    const revokedBeforeMs = Date.parse(user.sessions_revoked_before);
    const createdMs = Date.parse(session.created_at);
    if (!Number.isNaN(revokedBeforeMs) && !Number.isNaN(createdMs) && createdMs < revokedBeforeMs) {
      return {
        auth: null,
        failure: {
          status: 401,
          code: 'SESSION_REVOKED',
          error: 'All sessions for this account were revoked. Please sign in again.',
        },
      };
    }
  }

  const accountError = checkAccountActive(user);
  if (accountError) return { auth: null, failure: accountError };

  return {
    auth: {
      user: toPublicUser(user),
      memberships: enrichMemberships(db, user.id),
      authMethod: 'cookie',
      sessionId: session.id,
      csrfToken: session.csrf_token,
      mfaVerified: Boolean(session.mfa_verified),
      lastReauthAt: session.last_reauth_at || session.created_at,
    },
  };
}

export async function authenticateRequestDetailed(
  req: AuthenticatedRequest,
  preloadedDb?: ProductDatabaseSchema
): Promise<{
  auth: AuthContext | null;
  failure?: AuthFailure;
}> {
  const db = preloadedDb ?? (await readProductDbAsync());
  return authenticateRequestWithDb(req, db);
}

export async function authenticateRequest(
  req: AuthenticatedRequest
): Promise<AuthContext | null> {
  const { auth } = await authenticateRequestDetailed(req);
  return auth;
}

const SAFE_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function getRequestHost(req: Request): string {
  const fwdHost = req.header('x-forwarded-host');
  const raw = (fwdHost ? fwdHost.split(',')[0] : req.header('host')) || '';
  return raw.trim().toLowerCase();
}

export function validateCsrfForCookieRequest(
  req: Request,
  auth: AuthContext
): AuthFailure | null {
  if (auth.authMethod !== 'cookie') return null;
  if (SAFE_HTTP_METHODS.has(req.method.toUpperCase())) return null;

  // 1. Origin / Referer host check when browser sends cross-origin headers
  const expectedHost = getRequestHost(req);
  const originHeader = req.header('origin')?.trim();
  if (originHeader && expectedHost) {
    try {
      const originHost = new URL(originHeader).host.toLowerCase();
      if (originHost !== expectedHost) {
        return {
          status: 403,
          code: 'CSRF_ORIGIN_MISMATCH',
          error: 'Cross-site request blocked: Origin does not match application host.',
        };
      }
    } catch {
      return {
        status: 403,
        code: 'CSRF_ORIGIN_INVALID',
        error: 'Invalid Origin header on state-changing request.',
      };
    }
  }

  // 2. Synchronizer CSRF token check tied to the server-side HttpOnly session
  const suppliedCsrf = req.header('x-csrf-token')?.trim() || '';
  const expectedCsrf = auth.csrfToken || '';
  if (!suppliedCsrf || !expectedCsrf) {
    return {
      status: 403,
      code: 'CSRF_TOKEN_REQUIRED',
      error: 'Missing CSRF token on cookie-authenticated state-changing request.',
    };
  }
  const supBuf = Buffer.from(suppliedCsrf, 'utf-8');
  const expBuf = Buffer.from(expectedCsrf, 'utf-8');
  if (supBuf.length !== expBuf.length || !crypto.timingSafeEqual(supBuf, expBuf)) {
    return {
      status: 403,
      code: 'CSRF_TOKEN_INVALID',
      error: 'Invalid CSRF token on cookie-authenticated request.',
    };
  }

  return null;
}

export async function requireAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const { auth, failure } = await authenticateRequestDetailed(req);
    if (!auth) {
      res.status(failure?.status || 401).json({
        error:
          failure?.error ||
          'Authentication required. Sign in to access this workspace resource.',
        code: failure?.code || 'AUTH_REQUIRED',
      });
      return;
    }

    const csrfFailure = validateCsrfForCookieRequest(req, auth);
    if (csrfFailure) {
      res.status(csrfFailure.status).json({
        error: csrfFailure.error,
        code: csrfFailure.code,
      });
      return;
    }

    req.auth = auth;
  } catch (err) {
    next(err);
    return;
  }

  next();
}

export function isSessionSecretPersistent(): boolean {
  return Boolean(process.env.STREAMSPLIT_SESSION_SECRET?.trim());
}

export function requireOrgRole(allowedRoles: OrgRole[]) {
  return async (
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      // Single storage read shared across authentication and org/membership checks
      const db = await readProductDbAsync();

      let auth = req.auth;
      if (!auth) {
        const detailed = authenticateRequestWithDb(req, db);
        if (!detailed.auth) {
          res.status(detailed.failure?.status || 401).json({
            error: detailed.failure?.error || 'Authentication required.',
            code: detailed.failure?.code || 'AUTH_REQUIRED',
          });
          return;
        }
        auth = detailed.auth;
      }

      const csrfFailure = validateCsrfForCookieRequest(req, auth);
      if (csrfFailure) {
        res.status(csrfFailure.status).json({
          error: csrfFailure.error,
          code: csrfFailure.code,
        });
        return;
      }

      req.auth = auth;

      const paramOrg = typeof req.params?.orgId === 'string' ? req.params.orgId.trim() : undefined;
      const headerOrg = req.header('x-streamsplit-org-id')?.trim() || undefined;
      const queryOrg = typeof req.query?.orgId === 'string' ? req.query.orgId.trim() : undefined;
      const bodyOrg = typeof req.body?.orgId === 'string' ? req.body.orgId.trim() : undefined;

      const suppliedOrgIds = [paramOrg, headerOrg, queryOrg, bodyOrg].filter(
        (v): v is string => Boolean(v)
      );
      const uniqueOrgIds = Array.from(new Set(suppliedOrgIds));
      if (uniqueOrgIds.length > 1) {
        res.status(400).json({
          error: 'Conflicting organisation identifiers supplied in request.',
          code: 'CONFLICTING_ORG_CONTEXT',
        });
        return;
      }

      const requestedOrgId = uniqueOrgIds[0];
      if (!requestedOrgId) {
        res.status(400).json({
          error: 'Organisation context (x-streamsplit-org-id or orgId) is required.',
          code: 'ORG_CONTEXT_REQUIRED',
        });
        return;
      }

      const org = db.organisations.find((o) => o.id === requestedOrgId);
      if (!org) {
        res.status(404).json({ error: 'Organisation not found.', code: 'ORG_NOT_FOUND' });
        return;
      }

      const membership = db.memberships.find(
        (m) => m.org_id === org.id && m.user_id === auth.user.id
      );
      if (!membership) {
        res.status(403).json({
          error: 'Access denied: you do not hold membership in the requested organisation.',
          code: 'ORG_MEMBERSHIP_REQUIRED',
        });
        return;
      }

      if ((membership.membership_status || 'ACTIVE') === 'SUSPENDED') {
        res.status(403).json({
          error: 'Access denied: your membership in this organisation is suspended.',
          code: 'ORG_MEMBERSHIP_SUSPENDED',
        });
        return;
      }

      if (!allowedRoles.includes(membership.role)) {
        res.status(403).json({
          error: `Permission denied: role "${membership.role}" cannot perform this action. Allowed roles: ${allowedRoles.join(', ')}.`,
          code: 'INSUFFICIENT_ORG_ROLE',
        });
        return;
      }

      req.orgContext = { org, membership };
    } catch (err) {
      next(err);
      return;
    }

    next();
  };
}

export function appendOrgActivity(
  db: ProductDatabaseSchema,
  params: Omit<ProductActivityEvent, 'id' | 'timestamp'>
): ProductActivityEvent {
  const evt: ProductActivityEvent = {
    id: generateId('ACT'),
    timestamp: new Date().toISOString(),
    ...params,
  };
  db.activity_events.push(evt);
  if (db.activity_events.length > 2000) {
    db.activity_events = db.activity_events.slice(db.activity_events.length - 2000);
  }
  return evt;
}

export function slugifyOrgName(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36);
  return base || 'org';
}

export async function attachPendingInvitesForUser(
  user: StoredUserRecord,
  options?: { requireVerifiedEmail?: boolean }
): Promise<number> {
  if (options?.requireVerifiedEmail && !user.email_verified) {
    return 0;
  }
  const emailLower = user.email.toLowerCase();
  return transactProductDb((db) => {
    const matching = db.pending_invites.filter((inv) => inv.email.toLowerCase() === emailLower);
    if (matching.length === 0) return 0;

    let attached = 0;
    for (const inv of matching) {
      const alreadyMember = db.memberships.some(
        (m) => m.org_id === inv.org_id && m.user_id === user.id
      );
      if (!alreadyMember) {
        db.memberships.push({
          id: generateId('MEM'),
          org_id: inv.org_id,
          user_id: user.id,
          user_email: user.email,
          user_name: user.name,
          role: inv.role,
          membership_status: 'ACTIVE',
          invited_by: inv.invited_by,
          joined_at: new Date().toISOString(),
        });
        attached += 1;
        appendOrgActivity(db, {
          org_id: inv.org_id,
          contract_record_id: null,
          contract_code: null,
          version_number: null,
          event_type: 'MEMBER_ADDED',
          actor_user_id: user.id,
          actor_email: user.email,
          actor_role: inv.role,
          summary: `${user.email} accepted invitation as ${inv.role}`,
          source_clauses: [],
          ledger_entry_hash: null,
        });
      }
    }
    db.pending_invites = db.pending_invites.filter((inv) => inv.email.toLowerCase() !== emailLower);
    return attached;
  });
}
