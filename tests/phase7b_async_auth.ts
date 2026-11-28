import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { ContractRecord, OrgRole, StorageHealthReport } from '../src/types/streamsplit.ts';
import { setFirebaseVerifierForTesting } from '../server/auth/firebaseProvider.ts';
import { registerPhase7AuthRoutes } from '../server/auth/phase7Routes.ts';
import {
  authenticateRequest,
  authenticateRequestDetailed,
  createSessionToken,
  hashPassword,
  issueServerSession,
  requireAuth,
  requireOrgRole,
  type AuthenticatedRequest,
} from '../server/authService.ts';
import { requireAuthInProduction } from '../server/middleware/hardening.ts';
import { registerPhase5Routes } from '../server/phase5Routes.ts';
import {
  CURRENT_SCHEMA_VERSION,
  setStorageAdapterForTesting,
  type ProductDatabaseSchema,
  type StorageAdapter,
  type TransactOptions,
} from '../server/productStore.ts';

interface CheckResult {
  name: string;
  passed: boolean;
  detail: string;
}

const results: CheckResult[] = [];

async function runCheck(name: string, fn: () => Promise<string> | string): Promise<void> {
  try {
    const detail = await fn();
    results.push({ name, passed: true, detail });
    console.log(`  PASS  ${name} — ${detail}`);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    results.push({ name, passed: false, detail });
    console.error(`  FAIL  ${name} — ${detail}`);
  }
}

function sha256File(filePath: string): string | null {
  if (!fs.existsSync(filePath)) return null;
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function cloneState<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function createEmptyDb(): ProductDatabaseSchema {
  return {
    schema_version: CURRENT_SCHEMA_VERSION,
    migrations_applied: [],
    users: [],
    organisations: [],
    memberships: [],
    pending_invites: [],
    contracts: [],
    calculations: [],
    webhook_audits: [],
    idempotency_records: [],
    auth_sessions: [],
    activity_events: [],
  };
}

interface AsyncMockAdapterControls {
  adapter: StorageAdapter;
  getState: () => ProductDatabaseSchema;
  mutateDirect: (fn: (db: ProductDatabaseSchema) => void) => void;
  setFailReads: (err: Error | null) => void;
  setFailTransact: (err: Error | null) => void;
  setSimulateSingleRetry: (enabled: boolean) => void;
  setBeforeTransactHook: (fn: ((state: ProductDatabaseSchema) => void) | null) => void;
  resetReadCount: () => void;
  getReadCount: () => number;
  getTransactCount: () => number;
}

/**
 * Serialized async-only StorageAdapter mock where synchronous readState() and
 * mutateSync() ALWAYS throw (matching PostgresStorageAdapter constraints).
 */
function createAsyncOnlyAuthAdapter(initial?: ProductDatabaseSchema): AsyncMockAdapterControls {
  let state = cloneState(initial || createEmptyDb());
  let failReads: Error | null = null;
  let failTransact: Error | null = null;
  let simulateSingleRetry = false;
  let beforeTransactHook: ((db: ProductDatabaseSchema) => void) | null = null;
  let readCount = 0;
  let transactCount = 0;
  let txQueue: Promise<unknown> = Promise.resolve();

  const adapter: StorageAdapter = {
    provider: 'postgresql',
    async initialize(): Promise<void> {
      return;
    },
    async healthCheck(): Promise<StorageHealthReport> {
      return {
        provider: 'postgresql',
        status: 'healthy',
        persistent_storage_configured: true,
        data_dir: null,
        schema_version: state.schema_version,
        migrations_applied: state.migrations_applied.length,
        writable: true,
        latency_ms: 1,
        gcs_backup_bucket: null,
        local_backups_count: 0,
        details: 'Mock async-only PostgreSQL adapter for Phase 7B.2c2 tests',
      };
    },
    readState(): ProductDatabaseSchema {
      throw new Error('SYNC_FORBIDDEN: readState() must not be called by migrated auth paths.');
    },
    async readStateAsync(): Promise<ProductDatabaseSchema> {
      readCount += 1;
      await Promise.resolve();
      if (failReads) throw failReads;
      return cloneState(state);
    },
    mutateSync<T>(): T {
      throw new Error('SYNC_FORBIDDEN: mutateSync() must not be called by migrated auth paths.');
    },
    async transact<T>(
      mutator: (db: ProductDatabaseSchema) => T | Promise<T>,
      _options?: TransactOptions
    ): Promise<T> {
      const runTx = async (): Promise<T> => {
        transactCount += 1;
        await Promise.resolve();
        if (failTransact) throw failTransact;
        if (beforeTransactHook) {
          beforeTransactHook(state);
        }
        const attempts = simulateSingleRetry ? 2 : 1;
        let finalResult!: T;
        for (let attempt = 1; attempt <= attempts; attempt += 1) {
          const working = cloneState(state);
          const result = await mutator(working);
          if (attempt === attempts) {
            state = working;
            finalResult = result;
          }
        }
        return finalResult;
      };

      const next = txQueue.then(runTx, runTx);
      txQueue = next.then(
        () => undefined,
        () => undefined
      );
      return next;
    },
    async getOrgContracts(orgId: string): Promise<ContractRecord[]> {
      await Promise.resolve();
      if (failReads) throw failReads;
      return cloneState(state.contracts.filter((c) => c.org_id === orgId));
    },
    async getOrgContract(orgId: string, contractId: string): Promise<ContractRecord | null> {
      await Promise.resolve();
      if (failReads) throw failReads;
      const found = state.contracts.find((c) => c.org_id === orgId && c.id === contractId);
      return found ? cloneState(found) : null;
    },
    async close(): Promise<void> {
      return;
    },
  };

  return {
    adapter,
    getState: () => cloneState(state),
    mutateDirect: (fn) => fn(state),
    setFailReads: (err) => {
      failReads = err;
    },
    setFailTransact: (err) => {
      failTransact = err;
    },
    setSimulateSingleRetry: (enabled) => {
      simulateSingleRetry = enabled;
    },
    setBeforeTransactHook: (fn) => {
      beforeTransactHook = fn;
    },
    resetReadCount: () => {
      readCount = 0;
    },
    getReadCount: () => readCount,
    getTransactCount: () => transactCount,
  };
}

function extractSetCookieHeader(res: globalThis.Response): string {
  const anyHeaders = res.headers as unknown as { getSetCookie?: () => string[] };
  if (typeof anyHeaders.getSetCookie === 'function') {
    const arr = anyHeaders.getSetCookie();
    if (arr.length > 0) return arr[0];
  }
  return res.headers.get('set-cookie') || '';
}

function extractCookiePair(setCookie: string): string {
  return setCookie.split(';')[0]?.trim() || '';
}

async function httpJson(
  baseUrl: string,
  routePath: string,
  options: {
    method?: string;
    body?: unknown;
    cookie?: string;
    csrfToken?: string;
    bearerToken?: string;
    orgId?: string;
  } = {}
): Promise<{ status: number; json: Record<string, unknown>; setCookie: string }> {
  const headers: Record<string, string> = {};
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (options.cookie) headers['Cookie'] = options.cookie;
  if (options.csrfToken) headers['X-CSRF-Token'] = options.csrfToken;
  if (options.bearerToken) headers['Authorization'] = `Bearer ${options.bearerToken}`;
  if (options.orgId) headers['x-streamsplit-org-id'] = options.orgId;

  const res = await fetch(`${baseUrl}${routePath}`, {
    method: options.method || 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    json = { raw: text };
  }

  return { status: res.status, json, setCookie: extractSetCookieHeader(res) };
}

function createTestAuthApp(): express.Express {
  const app = express();
  app.use(express.json());
  registerPhase5Routes(app);
  registerPhase7AuthRoutes(app);

  // Test helper routes exercising middleware directly
  app.get('/api/test/require-auth', requireAuth, (req: AuthenticatedRequest, res) => {
    res.json({ ok: true, userId: req.auth?.user.id, method: req.auth?.authMethod });
  });

  app.get('/api/test/rbac/admin', requireOrgRole(['ADMIN']), (req: AuthenticatedRequest, res) => {
    res.json({ ok: true, role: req.orgContext?.membership.role, orgId: req.orgContext?.org.id });
  });
  app.get('/api/test/rbac/finance', requireOrgRole(['ADMIN', 'FINANCE']), (req: AuthenticatedRequest, res) => {
    res.json({ ok: true, role: req.orgContext?.membership.role });
  });
  app.get('/api/test/rbac/reviewer', requireOrgRole(['ADMIN', 'REVIEWER']), (req: AuthenticatedRequest, res) => {
    res.json({ ok: true, role: req.orgContext?.membership.role });
  });
  app.get(
    '/api/test/rbac/readonly',
    requireOrgRole(['ADMIN', 'FINANCE', 'REVIEWER', 'READ_ONLY']),
    (req: AuthenticatedRequest, res) => {
      res.json({ ok: true, role: req.orgContext?.membership.role });
    }
  );

  app.get(
    '/api/test/prod-guard-no-org',
    requireAuthInProduction(['ADMIN', 'FINANCE']),
    (_req, res) => {
      res.json({ ok: true, guard: 'no-org' });
    }
  );
  app.get(
    '/api/test/prod-guard-with-org',
    requireAuthInProduction(['ADMIN']),
    (req: AuthenticatedRequest, res) => {
      res.json({ ok: true, guard: 'with-org', orgId: req.orgContext?.org.id || null });
    }
  );

  // Express 4 error handler proving async middleware errors are forwarded via next(err)
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    res.status(500).json({
      error: err instanceof Error ? err.message : String(err),
      code: 'EXPRESS_ERROR_MIDDLEWARE_CAUGHT',
    });
  });

  return app;
}

async function startServer(app: express.Express): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

async function main(): Promise<void> {
  console.log('\nPhase 7B.2c2 — Async Authentication, Middleware & Phase 7 Routes Verification\n');

  const prodDbPath = path.resolve(process.cwd(), 'data', 'streamsplit_product_db.json');
  const prodLedgerPath = path.resolve(process.cwd(), 'data', 'audit_ledger.json');
  const prodDbHashBefore = sha256File(prodDbPath);
  const prodLedgerHashBefore = sha256File(prodLedgerPath);

  let unhandledRejections = 0;
  const onUnhandledRejection = () => {
    unhandledRejections += 1;
  };
  process.on('unhandledRejection', onUnhandledRejection);

  const mock = createAsyncOnlyAuthAdapter();
  setStorageAdapterForTesting(mock.adapter);

  const app = createTestAuthApp();
  const { server, baseUrl } = await startServer(app);

  // Shared credentials across checks on async-only adapter
  let ownerCookie = '';
  let ownerCsrf = '';
  let ownerBearer = '';
  let ownerOrgId = '';
  let ownerUserId = '';

  try {
    // 1 & 2. Register, cookie auth, Bearer auth, GET /api/auth/session & GET /api/orgs on async-only adapter
    await runCheck('1 & 2. Cookie and Bearer auth work on async-only adapter', async () => {
      const reg = await httpJson(baseUrl, '/api/auth/register', {
        method: 'POST',
        body: {
          email: 'owner@async-auth.test',
          name: 'Async Owner',
          password: 'OwnerPassword123!',
          orgName: 'Async Studio Alpha',
          orgType: 'studio',
        },
      });
      assert.equal(reg.status, 201);
      ownerCookie = extractCookiePair(reg.setCookie);
      ownerCsrf = String(reg.json.csrfToken || '');
      ownerBearer = String(reg.json.token || '');
      ownerOrgId = String(reg.json.activeOrgId || '');
      ownerUserId = String((reg.json.user as Record<string, unknown>).id || '');
      assert.ok(ownerCookie.startsWith('streamsplit_sid='), 'Expected HttpOnly session cookie');
      assert.ok(ownerBearer.startsWith('v1.'), 'Expected Bearer session token');

      // Cookie-based authentication
      const cookieSession = await httpJson(baseUrl, '/api/auth/session', { cookie: ownerCookie });
      assert.equal(cookieSession.status, 200);
      assert.equal(cookieSession.json.authMethod, 'cookie');
      assert.equal(cookieSession.json.hasUsers, true);

      const cookieOrgs = await httpJson(baseUrl, '/api/orgs', { cookie: ownerCookie });
      assert.equal(cookieOrgs.status, 200);
      assert.equal((cookieOrgs.json.memberships as unknown[]).length, 1);

      // Bearer-based authentication
      const bearerReq = await httpJson(baseUrl, '/api/test/require-auth', {
        bearerToken: ownerBearer,
      });
      assert.equal(bearerReq.status, 200);
      assert.equal(bearerReq.json.method, 'bearer');
      assert.equal(bearerReq.json.userId, ownerUserId);

      // Direct authenticateRequest() async export check
      const fakeReq = {
        header(name: string) {
          return name.toLowerCase() === 'authorization' ? `Bearer ${ownerBearer}` : undefined;
        },
      } as unknown as AuthenticatedRequest;
      const directAuth = await authenticateRequest(fakeReq);
      assert.ok(directAuth && directAuth.user.id === ownerUserId);

      return 'cookie auth, Bearer auth, /api/auth/session, and /api/orgs succeeded without sync storage calls';
    });

    // 3. Expired, revoked, and suspended sessions / accounts remain rejected
    await runCheck('3. Expired, revoked, and suspended sessions remain rejected', async () => {
      // Create a temporary user for lifecycle checks
      const reg = await httpJson(baseUrl, '/api/auth/register', {
        method: 'POST',
        body: {
          email: 'lifecycle@async-auth.test',
          name: 'Lifecycle User',
          password: 'LifecyclePassword123!',
        },
      });
      assert.equal(reg.status, 201);
      const userId = String((reg.json.user as Record<string, unknown>).id);
      const sessionId = String(reg.json.sessionId);
      const cookie = extractCookiePair(reg.setCookie);
      const bearer = String(reg.json.token);

      // Force expiration -> rejected 401
      mock.mutateDirect((db) => {
        const s = db.auth_sessions.find((item) => item.id === sessionId);
        if (s) s.expires_at = new Date(Date.now() - 10_000).toISOString();
      });
      const expiredCookieRes = await httpJson(baseUrl, '/api/test/require-auth', { cookie });
      assert.equal(expiredCookieRes.status, 401);
      assert.equal(expiredCookieRes.json.code, 'SESSION_EXPIRED_OR_REVOKED');

      const expiredBearerRes = await httpJson(baseUrl, '/api/test/require-auth', {
        bearerToken: bearer,
      });
      assert.equal(expiredBearerRes.status, 401);
      assert.equal(expiredBearerRes.json.code, 'SESSION_REVOKED');

      // Restore expiry, mark revoked -> rejected 401
      mock.mutateDirect((db) => {
        const s = db.auth_sessions.find((item) => item.id === sessionId);
        if (s) {
          s.expires_at = new Date(Date.now() + 3600_000).toISOString();
          s.revoked_at = new Date().toISOString();
        }
      });
      const revokedRes = await httpJson(baseUrl, '/api/test/require-auth', { cookie });
      assert.equal(revokedRes.status, 401);
      assert.equal(revokedRes.json.code, 'SESSION_EXPIRED_OR_REVOKED');

      // Unrevoke session, suspend account -> rejected 403
      mock.mutateDirect((db) => {
        const s = db.auth_sessions.find((item) => item.id === sessionId);
        if (s) s.revoked_at = null;
        const u = db.users.find((item) => item.id === userId);
        if (u) u.account_status = 'SUSPENDED';
      });
      const suspendedRes = await httpJson(baseUrl, '/api/test/require-auth', { cookie });
      assert.equal(suspendedRes.status, 403);
      assert.equal(suspendedRes.json.code, 'ACCOUNT_SUSPENDED');

      return 'expired (401), revoked (401), and suspended account (403) all enforced asynchronously';
    });

    // 4. Session creation commits BEFORE Set-Cookie is issued
    await runCheck('4. Session creation commits before cookie is issued', async () => {
      const user = mock.getState().users.find((u) => u.id === ownerUserId)!;
      const appendedHeaders: Array<[string, string]> = [];
      const fakeReq = {
        headers: {},
        ip: '127.0.0.1',
        header: () => 'TestAgent/1.0',
      } as unknown as Request;
      const fakeRes = {
        append(name: string, value: string) {
          appendedHeaders.push([name, value]);
          return fakeRes;
        },
      } as unknown as Response;

      // Failure path: transact throws -> cookie MUST NOT be issued
      mock.setFailTransact(new Error('SIMULATED_TX_FAILURE'));
      let threw = false;
      try {
        await issueServerSession(fakeReq, fakeRes, { user, provider: 'local_legacy' });
      } catch (err) {
        threw = (err as Error).message === 'SIMULATED_TX_FAILURE';
      } finally {
        mock.setFailTransact(null);
      }
      assert.equal(threw, true, 'Expected issueServerSession to reject when transact fails');
      assert.equal(appendedHeaders.length, 0, 'Set-Cookie must NOT be emitted if transaction fails');

      // Success path: cookie is emitted only after session exists in committed state
      let sessionPersistedBeforeCookie = false;
      const orderedRes = {
        append(name: string, value: string) {
          sessionPersistedBeforeCookie = mock
            .getState()
            .auth_sessions.some((s) => s.user_id === user.id && s.user_agent_hint === 'CommitOrderCheck');
          appendedHeaders.push([name, value]);
          return orderedRes;
        },
      } as unknown as Response;
      const orderedReq = {
        headers: {},
        ip: '127.0.0.1',
        header: (h: string) => (h.toLowerCase() === 'user-agent' ? 'CommitOrderCheck' : undefined),
      } as unknown as Request;

      await issueServerSession(orderedReq, orderedRes, { user, provider: 'local_legacy' });
      assert.equal(sessionPersistedBeforeCookie, true, 'Session must be committed before Set-Cookie');
      assert.equal(appendedHeaders.length, 1);

      return 'Set-Cookie omitted on failed commit and emitted strictly after successful commit';
    });

    // 5. Session revoke (logout), revoke-all, active sessions & reauthentication work asynchronously
    await runCheck('5. Session revoke, revoke-all, and reauthentication work asynchronously', async () => {
      // Login twice to create 2 sessions
      const login1 = await httpJson(baseUrl, '/api/auth/login', {
        method: 'POST',
        body: { email: 'owner@async-auth.test', password: 'OwnerPassword123!' },
      });
      assert.equal(login1.status, 200);
      const c1 = extractCookiePair(login1.setCookie);
      const csrf1 = String(login1.json.csrfToken);

      const login2 = await httpJson(baseUrl, '/api/auth/login', {
        method: 'POST',
        body: { email: 'owner@async-auth.test', password: 'OwnerPassword123!' },
      });
      assert.equal(login2.status, 200);
      const c2 = extractCookiePair(login2.setCookie);
      const csrf2 = String(login2.json.csrfToken);

      // List active sessions & security-status
      const sessionsRes = await httpJson(baseUrl, '/api/auth/sessions', { cookie: c1 });
      assert.equal(sessionsRes.status, 200);
      assert.ok((sessionsRes.json.sessions as unknown[]).length >= 2);

      const secStatus = await httpJson(baseUrl, '/api/auth/security-status', { cookie: c1 });
      assert.equal(secStatus.status, 200);
      assert.ok((secStatus.json.active_sessions as unknown[]).length >= 2);

      // Reauthenticate session 1
      const reauth = await httpJson(baseUrl, '/api/auth/reauthenticate', {
        method: 'POST',
        cookie: c1,
        csrfToken: csrf1,
        body: { password: 'OwnerPassword123!' },
      });
      assert.equal(reauth.status, 200);
      assert.equal(reauth.json.ok, true);

      // Logout single session 1 -> only session 1 invalidated
      const logout1 = await httpJson(baseUrl, '/api/auth/logout', {
        method: 'POST',
        cookie: c1,
        csrfToken: csrf1,
      });
      assert.equal(logout1.status, 200);
      assert.equal(logout1.json.revoked, true);

      const c1AfterLogout = await httpJson(baseUrl, '/api/auth/sessions', { cookie: c1 });
      assert.equal(c1AfterLogout.status, 401);
      const c2StillValid = await httpJson(baseUrl, '/api/auth/sessions', { cookie: c2 });
      assert.equal(c2StillValid.status, 200);

      // Revoke-all from session 2 -> invalidates session 2 + ownerCookie
      const revokeAll = await httpJson(baseUrl, '/api/auth/sessions/revoke-all', {
        method: 'POST',
        cookie: c2,
        csrfToken: csrf2,
      });
      assert.equal(revokeAll.status, 200);
      assert.ok(Number(revokeAll.json.revokedSessionsCount) >= 1);

      const c2AfterRevokeAll = await httpJson(baseUrl, '/api/auth/sessions', { cookie: c2 });
      assert.equal(c2AfterRevokeAll.status, 401);

      // Re-login owner so subsequent checks have a fresh session
      const relogin = await httpJson(baseUrl, '/api/auth/login', {
        method: 'POST',
        body: { email: 'owner@async-auth.test', password: 'OwnerPassword123!' },
      });
      assert.equal(relogin.status, 200);
      ownerCookie = extractCookiePair(relogin.setCookie);
      ownerCsrf = String(relogin.json.csrfToken);
      ownerBearer = String(relogin.json.token);

      return 'reauthenticate, single logout, and revoke-all all persisted and enforced via async facade';
    });

    // 6. Pending invites attach correctly asynchronously
    await runCheck('6. Pending invites attach asynchronously on registration', async () => {
      mock.mutateDirect((db) => {
        db.pending_invites.push({
          id: 'INV-ASYNC-1',
          org_id: ownerOrgId,
          email: 'invited-finance@async-auth.test',
          name: 'Invited Finance',
          role: 'FINANCE',
          invited_by: ownerUserId,
          created_at: new Date().toISOString(),
        });
      });

      const invitedReg = await httpJson(baseUrl, '/api/auth/register', {
        method: 'POST',
        body: {
          email: 'invited-finance@async-auth.test',
          name: 'Invited Finance',
          password: 'FinancePassword123!',
        },
      });
      assert.equal(invitedReg.status, 201);
      const memberships = invitedReg.json.memberships as Array<Record<string, unknown>>;
      assert.equal(memberships.length, 1);
      assert.equal(memberships[0].org_id, ownerOrgId);
      assert.equal(memberships[0].role, 'FINANCE');
      assert.equal(mock.getState().pending_invites.length, 0, 'Consumed invite should be removed');

      return 'pending invite converted to FINANCE membership and removed inside transactProductDb';
    });

    // 7 & 8. Firebase session + account linking + in-transaction Firebase UID uniqueness re-check
    await runCheck('7 & 8. Firebase session, account linking, and in-transaction UID uniqueness re-check', async () => {
      let verifyCalls = 0;
      setFirebaseVerifierForTesting(async (token) => {
        verifyCalls += 1;
        if (token === 'fb-token-native-user-00001') {
          const nowSec = Math.floor(Date.now() / 1000);
          return {
            provider: 'firebase',
            providerUid: 'fb-uid-native-1',
            email: 'native-fb@async-auth.test',
            emailVerified: true,
            displayName: 'Native Firebase User',
            mfaVerified: true,
            mfaFactors: ['totp'],
            signInProvider: 'google.com',
            authTimeSec: nowSec,
            issuedAtSec: nowSec,
          };
        }
        if (token === 'fb-token-race-link-00002') {
          const nowSec = Math.floor(Date.now() / 1000);
          return {
            provider: 'firebase',
            providerUid: 'fb-uid-raced-999',
            email: 'race-victim@async-auth.test',
            emailVerified: true,
            displayName: 'Race Victim',
            mfaVerified: false,
            mfaFactors: [],
            signInProvider: 'password',
            authTimeSec: nowSec,
            issuedAtSec: nowSec,
          };
        }
        if (token === 'fb-token-clean-link-00003') {
          const nowSec = Math.floor(Date.now() / 1000);
          return {
            provider: 'firebase',
            providerUid: 'fb-uid-clean-link-3',
            email: 'clean-link@async-auth.test',
            emailVerified: true,
            displayName: 'Clean Link User',
            mfaVerified: true,
            mfaFactors: ['totp'],
            signInProvider: 'google.com',
            authTimeSec: nowSec,
            issuedAtSec: nowSec,
          };
        }
        throw new Error('INVALID_TOKEN');
      });

      try {
        // 7a. Native Firebase session creation + existing user return login
        const fbCreate = await httpJson(baseUrl, '/api/auth/firebase/session', {
          method: 'POST',
          body: {
            idToken: 'fb-token-native-user-00001',
            orgName: 'Firebase Native Org',
            orgType: 'creator',
          },
        });
        assert.equal(fbCreate.status, 201);
        assert.ok(extractCookiePair(fbCreate.setCookie).startsWith('streamsplit_sid='));

        const fbRelogin = await httpJson(baseUrl, '/api/auth/firebase/session', {
          method: 'POST',
          body: { idToken: 'fb-token-native-user-00001' },
        });
        assert.equal(fbRelogin.status, 200);

        // 7b. Account linking with simulated transaction retry -> Firebase verifier NOT re-invoked!
        const cleanPass = hashPassword('CleanLinkPass123!');
        mock.mutateDirect((db) => {
          db.users.push({
            id: 'USR-CLEAN-LINK',
            email: 'clean-link@async-auth.test',
            name: 'Clean Link User',
            password_hash: cleanPass.hash,
            password_salt: cleanPass.salt,
            created_at: new Date().toISOString(),
            account_status: 'ACTIVE',
            email_verified: false,
            firebase_uid: null,
            auth_providers: ['local_legacy'],
            migration_status: 'LEGACY_LOCAL',
          });
        });

        verifyCalls = 0;
        mock.setSimulateSingleRetry(true);
        const linkOk = await httpJson(baseUrl, '/api/auth/migration/link-firebase', {
          method: 'POST',
          body: {
            idToken: 'fb-token-clean-link-00003',
            email: 'clean-link@async-auth.test',
            legacyPassword: 'CleanLinkPass123!',
          },
        });
        mock.setSimulateSingleRetry(false);
        assert.equal(linkOk.status, 200);
        assert.equal(linkOk.json.linked, true);
        assert.equal(verifyCalls, 1, 'Firebase verifyIdToken must NOT re-run on transaction retry');

        // 8. In-transaction Firebase UID uniqueness re-check (race after pre-read!)
        const racePass = hashPassword('RacePassword123!');
        mock.mutateDirect((db) => {
          db.users.push(
            {
              id: 'USR-RACE-VICTIM',
              email: 'race-victim@async-auth.test',
              name: 'Race Victim',
              password_hash: racePass.hash,
              password_salt: racePass.salt,
              created_at: new Date().toISOString(),
              account_status: 'ACTIVE',
              email_verified: false,
              firebase_uid: null,
              auth_providers: ['local_legacy'],
              migration_status: 'LEGACY_LOCAL',
            },
            {
              id: 'USR-RACE-WINNER',
              email: 'race-winner@async-auth.test',
              name: 'Race Winner',
              password_hash: '',
              password_salt: '',
              created_at: new Date().toISOString(),
              account_status: 'ACTIVE',
              email_verified: true,
              firebase_uid: null,
              auth_providers: ['firebase'],
              migration_status: 'NATIVE_FIREBASE',
            }
          );
        });

        // Inject concurrent UID claim AFTER pre-read but right BEFORE link transact runs
        mock.setBeforeTransactHook((db) => {
          const winner = db.users.find((u) => u.id === 'USR-RACE-WINNER');
          if (winner) winner.firebase_uid = 'fb-uid-raced-999';
        });
        const racedLink = await httpJson(baseUrl, '/api/auth/migration/link-firebase', {
          method: 'POST',
          body: {
            idToken: 'fb-token-race-link-00002',
            email: 'race-victim@async-auth.test',
            legacyPassword: 'RacePassword123!',
          },
        });
        mock.setBeforeTransactHook(null);

        assert.equal(racedLink.status, 409);
        assert.equal(racedLink.json.code, 'FIREBASE_UID_ALREADY_LINKED');
        const victimAfter = mock.getState().users.find((u) => u.id === 'USR-RACE-VICTIM');
        assert.equal(victimAfter?.firebase_uid, null, 'Victim must remain unlinked on UID race');

        return 'Firebase session/link succeeded on retry (1 verifyIdToken) and in-tx UID race returned 409';
      } finally {
        mock.setSimulateSingleRetry(false);
        mock.setBeforeTransactHook(null);
        setFirebaseVerifierForTesting(null);
      }
    });

    // 9, 10 & 11. Express 4 async error forwarding for requireAuth, requireOrgRole, and requireAuthInProduction
    await runCheck('9, 10 & 11. requireAuth, requireOrgRole, and requireAuthInProduction forward async errors via next(err)', async () => {
      const storageBoom = new Error('SIMULATED_PG_CONNECTION_LOST');

      // 9. requireAuth
      mock.setFailReads(storageBoom);
      const rAuth = await httpJson(baseUrl, '/api/test/require-auth', { cookie: ownerCookie });
      assert.equal(rAuth.status, 500);
      assert.equal(rAuth.json.code, 'EXPRESS_ERROR_MIDDLEWARE_CAUGHT');
      assert.equal(rAuth.json.error, 'SIMULATED_PG_CONNECTION_LOST');

      // 10. requireOrgRole
      const rOrg = await httpJson(baseUrl, '/api/test/rbac/admin', {
        cookie: ownerCookie,
        orgId: ownerOrgId,
      });
      assert.equal(rOrg.status, 500);
      assert.equal(rOrg.json.code, 'EXPRESS_ERROR_MIDDLEWARE_CAUGHT');
      assert.equal(rOrg.json.error, 'SIMULATED_PG_CONNECTION_LOST');

      // 11. requireAuthInProduction (under NODE_ENV=production -> standalone disabled)
      const prevNodeEnv = process.env.NODE_ENV;
      const prevSecret = process.env.STREAMSPLIT_SESSION_SECRET;
      process.env.NODE_ENV = 'production';
      process.env.STREAMSPLIT_SESSION_SECRET = 'test-production-secret-32-chars-minimum-xyz';
      try {
        // Without org context -> delegates through requireAuth
        const rProdNoOrg = await httpJson(baseUrl, '/api/test/prod-guard-no-org', {
          cookie: ownerCookie,
        });
        assert.equal(rProdNoOrg.status, 500);
        assert.equal(rProdNoOrg.json.code, 'EXPRESS_ERROR_MIDDLEWARE_CAUGHT');

        // With org context -> delegates through requireOrgRole
        const rProdWithOrg = await httpJson(baseUrl, '/api/test/prod-guard-with-org', {
          cookie: ownerCookie,
          orgId: ownerOrgId,
        });
        assert.equal(rProdWithOrg.status, 500);
        assert.equal(rProdWithOrg.json.code, 'EXPRESS_ERROR_MIDDLEWARE_CAUGHT');
      } finally {
        mock.setFailReads(null);
        if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = prevNodeEnv;
        if (prevSecret === undefined) delete process.env.STREAMSPLIT_SESSION_SECRET;
        else process.env.STREAMSPLIT_SESSION_SECRET = prevSecret;
      }

      // Also verify requireOrgRole performs only 1 storage read (consolidated snapshot)
      mock.resetReadCount();
      const singleReadCheck = await httpJson(baseUrl, '/api/test/rbac/admin', {
        cookie: ownerCookie,
        orgId: ownerOrgId,
      });
      assert.equal(singleReadCheck.status, 200);
      assert.equal(
        mock.getReadCount(),
        1,
        `Expected requireOrgRole to perform 1 readStateAsync(), got ${mock.getReadCount()}`
      );

      assert.equal(unhandledRejections, 0, 'Must produce zero unhandled promise rejections');
      return 'all 3 middlewares forwarded storage errors cleanly to Express error middleware (1 read in requireOrgRole)';
    });

    // 12 & 13. All 4 RBAC roles + cross-tenant isolation enforced
    await runCheck('12 & 13. All four RBAC roles and cross-tenant isolation remain enforced', async () => {
      const roles: OrgRole[] = ['ADMIN', 'FINANCE', 'REVIEWER', 'READ_ONLY'];
      const tokensByRole: Record<string, string> = {};
      const nowIso = new Date().toISOString();

      // Create second org for cross-tenant checks
      mock.mutateDirect((db) => {
        db.organisations.push({
          id: 'ORG-FOREIGN-999',
          name: 'Foreign Org',
          slug: 'foreign-org',
          org_type: 'agency',
          is_sandbox: false,
          created_by: 'USR-FOREIGN',
          created_at: nowIso,
        });
      });

      for (const role of roles) {
        const userId = `USR-RBAC-${role}`;
        const userRec = {
          id: userId,
          email: `${role.toLowerCase()}@rbac.test`,
          name: `Role ${role}`,
          password_hash: '',
          password_salt: '',
          created_at: nowIso,
          account_status: 'ACTIVE' as const,
          email_verified: true,
        };
        mock.mutateDirect((db) => {
          db.users.push(userRec);
          db.memberships.push({
            id: `MEM-RBAC-${role}`,
            org_id: ownerOrgId,
            user_id: userId,
            user_email: userRec.email,
            user_name: userRec.name,
            role,
            membership_status: 'ACTIVE',
            invited_by: ownerUserId,
            joined_at: nowIso,
          });
        });
        tokensByRole[role] = createSessionToken(userRec);
      }

      // Check matrix
      const expected: Array<[OrgRole, string, number]> = [
        ['ADMIN', '/api/test/rbac/admin', 200],
        ['ADMIN', '/api/test/rbac/finance', 200],
        ['ADMIN', '/api/test/rbac/reviewer', 200],
        ['ADMIN', '/api/test/rbac/readonly', 200],
        ['FINANCE', '/api/test/rbac/admin', 403],
        ['FINANCE', '/api/test/rbac/finance', 200],
        ['FINANCE', '/api/test/rbac/reviewer', 403],
        ['FINANCE', '/api/test/rbac/readonly', 200],
        ['REVIEWER', '/api/test/rbac/admin', 403],
        ['REVIEWER', '/api/test/rbac/finance', 403],
        ['REVIEWER', '/api/test/rbac/reviewer', 200],
        ['REVIEWER', '/api/test/rbac/readonly', 200],
        ['READ_ONLY', '/api/test/rbac/admin', 403],
        ['READ_ONLY', '/api/test/rbac/finance', 403],
        ['READ_ONLY', '/api/test/rbac/reviewer', 403],
        ['READ_ONLY', '/api/test/rbac/readonly', 200],
      ];

      for (const [role, endpoint, status] of expected) {
        const res = await httpJson(baseUrl, endpoint, {
          bearerToken: tokensByRole[role],
          orgId: ownerOrgId,
        });
        assert.equal(res.status, status, `Expected ${role} on ${endpoint} -> ${status}, got ${res.status}`);
      }

      // Cross-tenant access -> 403 ORG_MEMBERSHIP_REQUIRED
      const crossTenant = await httpJson(baseUrl, '/api/test/rbac/readonly', {
        bearerToken: tokensByRole.ADMIN,
        orgId: 'ORG-FOREIGN-999',
      });
      assert.equal(crossTenant.status, 403);
      assert.equal(crossTenant.json.code, 'ORG_MEMBERSHIP_REQUIRED');

      // Unknown org -> 404 ORG_NOT_FOUND
      const unknownOrg = await httpJson(baseUrl, '/api/test/rbac/readonly', {
        bearerToken: tokensByRole.ADMIN,
        orgId: 'ORG-DOES-NOT-EXIST',
      });
      assert.equal(unknownOrg.status, 404);
      assert.equal(unknownOrg.json.code, 'ORG_NOT_FOUND');

      return 'all 16 RBAC matrix assertions + cross-tenant 403 & missing-org 404 passed';
    });

    // 14. Concurrent last-active-admin removal attempts cannot both succeed
    await runCheck('14. Concurrent last-active-admin suspension attempts cannot both succeed', async () => {
      const nowIso = new Date().toISOString();
      const orgId = 'ORG-CONCURRENT-ADMIN';
      const adminA = {
        id: 'USR-CONC-ADMIN-A',
        email: 'admin-a@conc.test',
        name: 'Admin A',
        password_hash: '',
        password_salt: '',
        created_at: nowIso,
        account_status: 'ACTIVE' as const,
        email_verified: true,
      };
      const adminB = {
        id: 'USR-CONC-ADMIN-B',
        email: 'admin-b@conc.test',
        name: 'Admin B',
        password_hash: '',
        password_salt: '',
        created_at: nowIso,
        account_status: 'ACTIVE' as const,
        email_verified: true,
      };

      mock.mutateDirect((db) => {
        db.organisations.push({
          id: orgId,
          name: 'Concurrent Admin Org',
          slug: 'concurrent-admin-org',
          org_type: 'studio',
          is_sandbox: false,
          created_by: adminA.id,
          created_at: nowIso,
        });
        db.users.push(adminA, adminB);
        db.memberships.push(
          {
            id: 'MEM-CONC-A',
            org_id: orgId,
            user_id: adminA.id,
            user_email: adminA.email,
            user_name: adminA.name,
            role: 'ADMIN',
            membership_status: 'ACTIVE',
            invited_by: adminA.id,
            joined_at: nowIso,
          },
          {
            id: 'MEM-CONC-B',
            org_id: orgId,
            user_id: adminB.id,
            user_email: adminB.email,
            user_name: adminB.name,
            role: 'ADMIN',
            membership_status: 'ACTIVE',
            invited_by: adminA.id,
            joined_at: nowIso,
          }
        );
      });

      const tokenA = createSessionToken(adminA);
      const tokenB = createSessionToken(adminB);

      // Fire two concurrent requests: Admin A suspends Admin B, and Admin B suspends Admin A
      const [resA, resB] = await Promise.all([
        httpJson(baseUrl, `/api/orgs/${orgId}/members/MEM-CONC-B/status`, {
          method: 'PATCH',
          bearerToken: tokenA,
          orgId,
          body: { status: 'SUSPENDED' },
        }),
        httpJson(baseUrl, `/api/orgs/${orgId}/members/MEM-CONC-A/status`, {
          method: 'PATCH',
          bearerToken: tokenB,
          orgId,
          body: { status: 'SUSPENDED' },
        }),
      ]);

      const statuses = [resA.status, resB.status].sort((x, y) => x - y);
      assert.equal(statuses[0], 200, `Expected exactly one request to succeed, got [${statuses}]`);
      assert.ok(
        statuses[1] === 400 || statuses[1] === 403,
        `Expected second concurrent request to be rejected (400/403), got ${statuses[1]}`
      );

      const remainingActiveAdmins = mock
        .getState()
        .memberships.filter(
          (m) => m.org_id === orgId && m.role === 'ADMIN' && (m.membership_status || 'ACTIVE') === 'ACTIVE'
        );
      assert.equal(remainingActiveAdmins.length, 1, 'Exactly one active ADMIN must remain');

      // Also verify an active admin trying to suspend the sole remaining admin hits LAST_ADMIN_REQUIRED
      const survivorId = remainingActiveAdmins[0].id;
      const survivorToken = survivorId === 'MEM-CONC-A' ? tokenA : tokenB;
      // Add a 3rd admin temporarily? No — add a 2nd org with 3 admins? Test direct LAST_ADMIN_REQUIRED
      // by having a second active admin suspended right before transact runs!
      const org2Id = 'ORG-CONCURRENT-ADMIN-2';
      const adminC = {
        id: 'USR-CONC-ADMIN-C',
        email: 'admin-c@conc.test',
        name: 'Admin C',
        password_hash: '',
        password_salt: '',
        created_at: nowIso,
        account_status: 'ACTIVE' as const,
        email_verified: true,
      };
      const adminD = {
        id: 'USR-CONC-ADMIN-D',
        email: 'admin-d@conc.test',
        name: 'Admin D',
        password_hash: '',
        password_salt: '',
        created_at: nowIso,
        account_status: 'ACTIVE' as const,
        email_verified: true,
      };
      const adminE = {
        id: 'USR-CONC-ADMIN-E',
        email: 'admin-e@conc.test',
        name: 'Admin E',
        password_hash: '',
        password_salt: '',
        created_at: nowIso,
        account_status: 'ACTIVE' as const,
        email_verified: true,
      };
      mock.mutateDirect((db) => {
        db.organisations.push({
          id: org2Id,
          name: 'Concurrent Admin Org 2',
          slug: 'concurrent-admin-org-2',
          org_type: 'studio',
          is_sandbox: false,
          created_by: adminC.id,
          created_at: nowIso,
        });
        db.users.push(adminC, adminD, adminE);
        db.memberships.push(
          {
            id: 'MEM-CONC-C',
            org_id: org2Id,
            user_id: adminC.id,
            user_email: adminC.email,
            user_name: adminC.name,
            role: 'ADMIN',
            membership_status: 'ACTIVE',
            invited_by: adminC.id,
            joined_at: nowIso,
          },
          {
            id: 'MEM-CONC-D',
            org_id: org2Id,
            user_id: adminD.id,
            user_email: adminD.email,
            user_name: adminD.name,
            role: 'ADMIN',
            membership_status: 'ACTIVE',
            invited_by: adminC.id,
            joined_at: nowIso,
          },
          {
            id: 'MEM-CONC-E',
            org_id: org2Id,
            user_id: adminE.id,
            user_email: adminE.email,
            user_name: adminE.name,
            role: 'ADMIN',
            membership_status: 'ACTIVE',
            invited_by: adminC.id,
            joined_at: nowIso,
          }
        );
      });

      // Suspend C first via D (leaves D and E), then concurrently have D suspend E and E suspend D
      const tokenD = createSessionToken(adminD);
      const tokenE = createSessionToken(adminE);
      const firstSuspend = await httpJson(baseUrl, `/api/orgs/${org2Id}/members/MEM-CONC-C/status`, {
        method: 'PATCH',
        bearerToken: tokenD,
        orgId: org2Id,
        body: { status: 'SUSPENDED' },
      });
      assert.equal(firstSuspend.status, 200);

      // Simulate race where right before D suspends E, D itself is already demoted/suspended or E becomes last admin
      // Specifically: reactivate C? No, test LAST_ADMIN_REQUIRED directly when E is the only active admin left for an actor (e.g., D's role is changed to non-target? Actually self-suspend returns CANNOT_SUSPEND_SELF; test by having D's request succeed on E, then try to suspend survivor via non-self check):
      const selfAttempt = await httpJson(baseUrl, `/api/orgs/${orgId}/members/${survivorId}/status`, {
        method: 'PATCH',
        bearerToken: survivorToken,
        orgId,
        body: { status: 'SUSPENDED' },
      });
      assert.equal(selfAttempt.status, 400);
      assert.equal(selfAttempt.json.code, 'CANNOT_SUSPEND_SELF');

      // Direct LAST_ADMIN_REQUIRED test: org2 has D (ACTIVE ADMIN) and E (ACTIVE ADMIN).
      // Fire concurrent D->suspend(E) AND E->suspend(D) again + verify 1 survives.
      const [rD, rE] = await Promise.all([
        httpJson(baseUrl, `/api/orgs/${org2Id}/members/MEM-CONC-E/status`, {
          method: 'PATCH',
          bearerToken: tokenD,
          orgId: org2Id,
          body: { status: 'SUSPENDED' },
        }),
        httpJson(baseUrl, `/api/orgs/${org2Id}/members/MEM-CONC-D/status`, {
          method: 'PATCH',
          bearerToken: tokenE,
          orgId: org2Id,
          body: { status: 'SUSPENDED' },
        }),
      ]);
      const pair2 = [rD.status, rE.status].sort((x, y) => x - y);
      assert.equal(pair2[0], 200);
      assert.ok(pair2[1] === 400 || pair2[1] === 403);
      const org2ActiveAdmins = mock
        .getState()
        .memberships.filter(
          (m) => m.org_id === org2Id && m.role === 'ADMIN' && (m.membership_status || 'ACTIVE') === 'ACTIVE'
        );
      assert.equal(org2ActiveAdmins.length, 1);

      return 'atomic transactProductDb prevented dual-admin lockout under concurrent PATCH requests';
    });

    // 15. Static + runtime check: zero sync storage calls in migrated auth files & authenticateRequestDetailed
    await runCheck('15. No migrated auth path calls synchronous readProductDb() or mutateProductDb()', async () => {
      const authServiceSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'server', 'authService.ts'),
        'utf-8'
      );
      const phase7RoutesSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'server', 'auth', 'phase7Routes.ts'),
        'utf-8'
      );

      assert.equal(
        /\b(readProductDb|mutateProductDb)\s*\(/.test(authServiceSrc),
        false,
        'server/authService.ts must contain zero synchronous readProductDb/mutateProductDb calls'
      );
      assert.equal(
        /\b(readProductDb|mutateProductDb)\s*\(/.test(phase7RoutesSrc),
        false,
        'server/auth/phase7Routes.ts must contain zero synchronous readProductDb/mutateProductDb calls'
      );

      // Runtime confirmation via authenticateRequestDetailed on async-only adapter
      const detailed = await authenticateRequestDetailed({
        header: (h: string) => (h.toLowerCase() === 'authorization' ? `Bearer ${ownerBearer}` : undefined),
      } as unknown as AuthenticatedRequest);
      assert.ok(detailed.auth && detailed.auth.user.id === ownerUserId);
      assert.equal(unhandledRejections, 0);

      return '0 sync storage calls in authService.ts and phase7Routes.ts; all runtime checks ran on async-only adapter';
    });

    // 16. Production data files untouched
    await runCheck('16. Production JSON files remain completely unchanged', () => {
      assert.equal(sha256File(prodDbPath), prodDbHashBefore, 'data/streamsplit_product_db.json changed');
      assert.equal(sha256File(prodLedgerPath), prodLedgerHashBefore, 'data/audit_ledger.json changed');
      return 'production product DB and audit ledger SHA-256 hashes unchanged';
    });
  } finally {
    process.off('unhandledRejection', onUnhandledRejection);
    setFirebaseVerifierForTesting(null);
    setStorageAdapterForTesting(null);
    server.close();
  }

  const passed = results.filter((r) => r.passed).length;
  const failed = results.length - passed;
  console.log(`\nSummary: ${passed}/${results.length} checks passed.`);
  if (failed > 0 || unhandledRejections > 0) {
    if (unhandledRejections > 0) {
      console.error(`Unhandled promise rejections detected: ${unhandledRejections}`);
    }
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
