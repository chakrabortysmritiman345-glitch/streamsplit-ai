import assert from 'node:assert/strict';
import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createStreamSplitApp } from '../server.ts';
import {
  firebaseIdentityProvider,
  setFirebaseVerifierForTesting,
} from '../server/auth/firebaseProvider.ts';
import { registerPhase7AuthRoutes } from '../server/auth/phase7Routes.ts';
import {
  isLegacyLocalAuthAllowed,
  isStandaloneModeAllowed,
  validateRuntimeConfig,
} from '../server/config.ts';
import {
  appendLedgerEntry,
  evaluateLedgerClearPolicy,
  getIsolatedTestLedgerPath,
  runWithLedgerFile,
} from '../server/ledgerStore.ts';
import { createRateLimiter } from '../server/middleware/hardening.ts';
import { registerPhase5Routes } from '../server/phase5Routes.ts';
import {
  CURRENT_SCHEMA_VERSION,
  getIsolatedTestProductDbPath,
  mutateProductDb,
  readProductDb,
  runMigrations,
  runWithProductDbFile,
} from '../server/productStore.ts';
import { PostgresStorageAdapter, type PgPoolLike } from '../server/storage/postgresAdapter.ts';
import { runWithUsageFile } from '../server/tokenTracker.ts';

const BASE_URL = process.env.STREAMSPLIT_TEST_BASE_URL || 'http://localhost:3000';
const TEST_LEDGER_ID = `phase7_auth_${Date.now()}`;

interface CheckResult {
  name: string;
  passed: boolean;
  detail: string;
}

const results: CheckResult[] = [];

async function runCheck(name: string, fn: () => Promise<string> | string) {
  try {
    const detail = await fn();
    results.push({ name, passed: true, detail });
    console.log(`  PASS  ${name} — ${detail}`);
  } catch (err) {
    const detail = (err as Error).message;
    results.push({ name, passed: false, detail });
    console.error(`  FAIL  ${name} — ${detail}`);
  }
}

function extractSetCookieHeader(res: Response): string {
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

async function apiJson(
  baseUrl: string,
  route: string,
  options: {
    method?: string;
    cookie?: string;
    bearer?: string;
    csrfToken?: string;
    orgId?: string;
    origin?: string;
    body?: unknown;
    useTestLedger?: boolean;
  } = {}
) {
  const headers: Record<string, string> = {};
  if (options.useTestLedger !== false) {
    headers['x-streamsplit-test-ledger'] = TEST_LEDGER_ID;
  }
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (options.cookie) headers.Cookie = options.cookie;
  if (options.bearer) headers.Authorization = `Bearer ${options.bearer}`;
  if (options.csrfToken) headers['X-CSRF-Token'] = options.csrfToken;
  if (options.orgId) headers['x-streamsplit-org-id'] = options.orgId;
  if (options.origin) headers.Origin = options.origin;

  const res = await fetch(`${baseUrl}${route}`, {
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
  return {
    status: res.status,
    json,
    setCookie: extractSetCookieHeader(res),
  };
}

async function main() {
  console.log('\n=== StreamSplit AI Phase 7: Production Auth & Identity Security Verification ===\n');

  const realLedgerPath = path.resolve(process.cwd(), 'data', 'audit_ledger.json');
  const realProductDbPath = path.resolve(process.cwd(), 'data', 'streamsplit_product_db.json');
  const ledgerBefore = fs.existsSync(realLedgerPath) ? fs.readFileSync(realLedgerPath, 'utf-8') : null;
  const productBefore = fs.existsSync(realProductDbPath)
    ? fs.readFileSync(realProductDbPath, 'utf-8')
    : null;

  // --- A. Live HTTP Server Auth, Cookie, CSRF, Suspension & Revocation Tests ---
  let adminCookie = '';
  let adminCsrf = '';
  let adminOrgId = '';
  let financeCookie = '';
  let financeMemberId = '';

  await runCheck('Health endpoint exposes IAM-safe Firebase Auth capability status without secrets', async () => {
    const res = await apiJson(BASE_URL, '/api/health');
    assert.equal(res.status, 200);
    const fb = res.json.firebaseAuth as Record<string, unknown>;
    assert.ok(fb && fb.configured === true, 'Expected firebaseAuth.configured=true');
    assert.equal(fb.project_id, 'geminisprints26blr-3842');
    assert.equal(fb.admin_privileged_mode_enabled, false, 'Privileged IAM mode must remain disabled by default');
    assert.equal(fb.token_revocation_check_enabled, false);
    assert.ok(Array.isArray(fb.required_iam_roles) && fb.required_iam_roles.length >= 2);
    const serialized = JSON.stringify(res.json);
    assert.ok(!serialized.includes('AIza'), 'Health output must never contain API keys');
    return `project=${String(fb.project_id)}, privileged=${String(fb.admin_privileged_mode_enabled)}`;
  });

  await runCheck('Registration issues HttpOnly Secure SameSite=None Partitioned session cookie', async () => {
    const res = await apiJson(BASE_URL, '/api/auth/register', {
      method: 'POST',
      body: {
        email: 'phase7-admin@studio.example',
        name: 'Phase7 Admin',
        password: 'StrongPassword123!',
        orgName: 'Phase7 Auth Org',
        orgType: 'studio',
      },
    });
    assert.equal(res.status, 201, `Expected 201, got ${res.status}: ${JSON.stringify(res.json)}`);
    assert.ok(res.setCookie.includes('streamsplit_sid='), 'Missing streamsplit_sid cookie');
    assert.ok(res.setCookie.includes('HttpOnly'), 'Missing HttpOnly flag');
    assert.ok(res.setCookie.includes('Secure'), 'Missing Secure flag');
    assert.ok(res.setCookie.includes('SameSite=None'), 'Missing SameSite=None flag');
    assert.ok(res.setCookie.includes('Partitioned'), 'Missing Partitioned flag');
    assert.ok(res.setCookie.includes('Path=/'), 'Missing Path=/ flag');
    adminCookie = extractCookiePair(res.setCookie);
    adminCsrf = String(res.json.csrfToken || '');
    adminOrgId = String(res.json.activeOrgId || '');
    assert.ok(adminCsrf.length >= 32, 'Missing CSRF token');
    assert.ok(adminOrgId.startsWith('ORG-'));
    const userObj = res.json.user as Record<string, unknown>;
    assert.equal(userObj.password_hash, undefined, 'Never leak password_hash');
    assert.equal(userObj.password_salt, undefined, 'Never leak password_salt');
    return `cookie flags verified, csrf=${adminCsrf.slice(0, 8)}…`;
  });

  await runCheck('Cookie-only session restores user & security status without Bearer header', async () => {
    const sess = await apiJson(BASE_URL, '/api/auth/session', { cookie: adminCookie });
    assert.equal(sess.status, 200);
    assert.equal((sess.json.user as Record<string, unknown>)?.email, 'phase7-admin@studio.example');
    assert.equal(sess.json.authMethod, 'cookie');

    const sec = await apiJson(BASE_URL, '/api/auth/security-status', { cookie: adminCookie });
    assert.equal(sec.status, 200);
    assert.equal(sec.json.session_mode, 'server_httponly_session');
    assert.ok(Array.isArray(sec.json.active_sessions) && sec.json.active_sessions.length >= 1);
    return `restored via HttpOnly cookie (${(sec.json.active_sessions as unknown[]).length} active session)`;
  });

  await runCheck('CSRF protection blocks missing token, invalid token, and mismatched Origin on cookie mutations', async () => {
    const noCsrf = await apiJson(BASE_URL, '/api/orgs', {
      method: 'POST',
      cookie: adminCookie,
      body: { name: 'Should Fail No CSRF', org_type: 'studio' },
    });
    assert.equal(noCsrf.status, 403);
    assert.equal(noCsrf.json.code, 'CSRF_TOKEN_REQUIRED');

    const badCsrf = await apiJson(BASE_URL, '/api/orgs', {
      method: 'POST',
      cookie: adminCookie,
      csrfToken: 'invalid_csrf_token_value',
      body: { name: 'Should Fail Bad CSRF', org_type: 'studio' },
    });
    assert.equal(badCsrf.status, 403);
    assert.equal(badCsrf.json.code, 'CSRF_TOKEN_INVALID');

    const badOrigin = await apiJson(BASE_URL, '/api/orgs', {
      method: 'POST',
      cookie: adminCookie,
      csrfToken: adminCsrf,
      origin: 'https://malicious.attacker.example',
      body: { name: 'Should Fail Origin', org_type: 'studio' },
    });
    assert.equal(badOrigin.status, 403);
    assert.equal(badOrigin.json.code, 'CSRF_ORIGIN_MISMATCH');

    const okRes = await apiJson(BASE_URL, '/api/orgs', {
      method: 'POST',
      cookie: adminCookie,
      csrfToken: adminCsrf,
      origin: BASE_URL,
      body: { name: 'CSRF Verified Org', org_type: 'production' },
    });
    assert.equal(okRes.status, 201);
    return '403 missing/invalid/origin-mismatch -> 201 with valid CSRF + Origin';
  });

  await runCheck('Org member suspension immediately blocks workspace access and reactivation restores it', async () => {
    const finReg = await apiJson(BASE_URL, '/api/auth/register', {
      method: 'POST',
      body: {
        email: 'phase7-finance@studio.example',
        name: 'Phase7 Finance',
        password: 'StrongPassword123!',
      },
    });
    assert.equal(finReg.status, 201);
    financeCookie = extractCookiePair(finReg.setCookie);

    const addMem = await apiJson(BASE_URL, `/api/orgs/${adminOrgId}/members`, {
      method: 'POST',
      cookie: adminCookie,
      csrfToken: adminCsrf,
      body: { email: 'phase7-finance@studio.example', name: 'Phase7 Finance', role: 'FINANCE' },
    });
    assert.equal(addMem.status, 201);
    financeMemberId = String((addMem.json.membership as Record<string, unknown>)?.id || '');
    assert.ok(financeMemberId.startsWith('MEM-'));

    const dashBefore = await apiJson(BASE_URL, '/api/v1/dashboard', {
      cookie: financeCookie,
      orgId: adminOrgId,
    });
    assert.equal(dashBefore.status, 200);

    const suspendRes = await apiJson(
      BASE_URL,
      `/api/orgs/${adminOrgId}/members/${financeMemberId}/status`,
      {
        method: 'PATCH',
        cookie: adminCookie,
        csrfToken: adminCsrf,
        body: { status: 'SUSPENDED' },
      }
    );
    assert.equal(suspendRes.status, 200);

    const dashSuspended = await apiJson(BASE_URL, '/api/v1/dashboard', {
      cookie: financeCookie,
      orgId: adminOrgId,
    });
    assert.equal(dashSuspended.status, 403);
    assert.equal(dashSuspended.json.code, 'ORG_MEMBERSHIP_SUSPENDED');

    const reactivateRes = await apiJson(
      BASE_URL,
      `/api/orgs/${adminOrgId}/members/${financeMemberId}/status`,
      {
        method: 'PATCH',
        cookie: adminCookie,
        csrfToken: adminCsrf,
        body: { status: 'ACTIVE' },
      }
    );
    assert.equal(reactivateRes.status, 200);

    const dashAfter = await apiJson(BASE_URL, '/api/v1/dashboard', {
      cookie: financeCookie,
      orgId: adminOrgId,
    });
    assert.equal(dashAfter.status, 200);
    return '200 active -> 403 ORG_MEMBERSHIP_SUSPENDED -> 200 reactivated';
  });

  await runCheck('Logout revokes HttpOnly session server-side & revoke-all invalidates all sessions + Bearer tokens', async () => {
    // Logout requires CSRF on cookie auth
    const logoutNoCsrf = await apiJson(BASE_URL, '/api/auth/logout', {
      method: 'POST',
      cookie: adminCookie,
    });
    assert.equal(logoutNoCsrf.status, 403);

    const logoutOk = await apiJson(BASE_URL, '/api/auth/logout', {
      method: 'POST',
      cookie: adminCookie,
      csrfToken: adminCsrf,
    });
    assert.equal(logoutOk.status, 200);
    assert.ok(logoutOk.setCookie.includes('Max-Age=0'));

    const afterLogout = await apiJson(BASE_URL, '/api/auth/security-status', {
      cookie: adminCookie,
    });
    assert.equal(afterLogout.status, 401);

    // Login twice to create two distinct sessions and verify revoke-all kills both cookie & bearer
    const login1 = await apiJson(BASE_URL, '/api/auth/login', {
      method: 'POST',
      body: { email: 'phase7-admin@studio.example', password: 'StrongPassword123!' },
    });
    const login2 = await apiJson(BASE_URL, '/api/auth/login', {
      method: 'POST',
      body: { email: 'phase7-admin@studio.example', password: 'StrongPassword123!' },
    });
    assert.equal(login1.status, 200);
    assert.equal(login2.status, 200);

    const cookie1 = extractCookiePair(login1.setCookie);
    const cookie2 = extractCookiePair(login2.setCookie);
    const csrf2 = String(login2.json.csrfToken || '');
    const bearer1 = String(login1.json.token || '');

    const revokeAll = await apiJson(BASE_URL, '/api/auth/sessions/revoke-all', {
      method: 'POST',
      cookie: cookie2,
      csrfToken: csrf2,
    });
    assert.equal(revokeAll.status, 200);
    assert.ok(Number(revokeAll.json.revokedSessionsCount) >= 2);
    assert.equal(revokeAll.json.firebaseRefreshTokensRevoked, false);

    const checkC1 = await apiJson(BASE_URL, '/api/auth/security-status', { cookie: cookie1 });
    const checkC2 = await apiJson(BASE_URL, '/api/auth/security-status', { cookie: cookie2 });
    const checkB1 = await apiJson(BASE_URL, '/api/auth/security-status', { bearer: bearer1 });
    assert.equal(checkC1.status, 401);
    assert.equal(checkC2.status, 401);
    assert.equal(checkB1.status, 401);
    return 'logout + revoke-all invalidated all cookies and Bearer tokens';
  });

  // --- B. In-Process Isolated Firebase Identity Flow Tests (Safe Linking, Invite Gating, MFA No-Bypass) ---
  const tempDbFile = path.join(os.tmpdir(), `streamsplit_phase7_inproc_${Date.now()}.json`);
  const inProcApp = express();
  inProcApp.use(express.json());
  inProcApp.use((_req, _res, next) => {
    runWithProductDbFile(tempDbFile, () => next());
  });
  registerPhase5Routes(inProcApp);
  registerPhase7AuthRoutes(inProcApp);

  const server = http.createServer(inProcApp);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const inProcUrl =
    typeof addr === 'object' && addr ? `http://127.0.0.1:${addr.port}` : 'http://127.0.0.1:0';

  try {
    setFirebaseVerifierForTesting(async (idToken) => {
      if (idToken === 'mock-fb-token-unverified-invite') {
        return {
          provider: 'firebase',
          providerUid: 'fb_uid_unverified_01',
          email: 'invited-fb@studio.example',
          emailVerified: false,
          displayName: 'Unverified Invited',
          signInProvider: 'password',
          authTimeSec: Math.floor(Date.now() / 1000),
          issuedAtSec: Math.floor(Date.now() / 1000),
          mfaVerified: false,
          mfaFactors: [],
        };
      }
      if (idToken === 'mock-fb-token-verified-invite') {
        return {
          provider: 'firebase',
          providerUid: 'fb_uid_unverified_01',
          email: 'invited-fb@studio.example',
          emailVerified: true,
          displayName: 'Verified Invited',
          signInProvider: 'google.com',
          authTimeSec: Math.floor(Date.now() / 1000),
          issuedAtSec: Math.floor(Date.now() / 1000),
          mfaVerified: false,
          mfaFactors: [],
        };
      }
      if (idToken === 'mock-fb-token-legacy-collision') {
        return {
          provider: 'firebase',
          providerUid: 'fb_uid_legacy_owner_01',
          email: 'legacy-owner@studio.example',
          emailVerified: true,
          displayName: 'Legacy Owner',
          signInProvider: 'google.com',
          authTimeSec: Math.floor(Date.now() / 1000),
          issuedAtSec: Math.floor(Date.now() / 1000),
          mfaVerified: true,
          mfaFactors: ['totp'],
        };
      }
      throw new Error('Invalid test Firebase ID token');
    });

    await runCheck('Pending org invites require verified email for Firebase Auth users', async () => {
      const ownerReg = await apiJson(inProcUrl, '/api/auth/register', {
        method: 'POST',
        useTestLedger: false,
        body: {
          email: 'legacy-owner@studio.example',
          name: 'Legacy Owner',
          password: 'OwnerPassword123!',
          orgName: 'Legacy Migration Studio',
          orgType: 'studio',
        },
      });
      assert.equal(ownerReg.status, 201);
      const ownerCookie = extractCookiePair(ownerReg.setCookie);
      const ownerCsrf = String(ownerReg.json.csrfToken);
      const ownerOrgId = String(ownerReg.json.activeOrgId);

      // Invite invited-fb@studio.example
      const invRes = await apiJson(inProcUrl, `/api/orgs/${ownerOrgId}/members`, {
        method: 'POST',
        useTestLedger: false,
        cookie: ownerCookie,
        csrfToken: ownerCsrf,
        body: { email: 'invited-fb@studio.example', name: 'Invited FB', role: 'REVIEWER' },
      });
      assert.equal(invRes.status, 201);

      // Unverified Firebase user signs in -> invite MUST NOT auto-attach
      const unverifiedRes = await apiJson(inProcUrl, '/api/auth/firebase/session', {
        method: 'POST',
        useTestLedger: false,
        body: { idToken: 'mock-fb-token-unverified-invite' },
      });
      assert.equal(unverifiedRes.status, 201);
      assert.equal((unverifiedRes.json.memberships as unknown[]).length, 0);
      assert.equal(unverifiedRes.json.pendingInvitesHeldForVerification, true);

      // Same Firebase user signs in after email verification -> invite attaches as REVIEWER
      const verifiedRes = await apiJson(inProcUrl, '/api/auth/firebase/session', {
        method: 'POST',
        useTestLedger: false,
        body: { idToken: 'mock-fb-token-verified-invite' },
      });
      assert.equal(verifiedRes.status, 200);
      const mems = verifiedRes.json.memberships as Array<Record<string, unknown>>;
      assert.equal(mems.length, 1);
      assert.equal(mems[0].role, 'REVIEWER');
      return 'unverified held (0 orgs) -> verified attached (REVIEWER)';
    });

    await runCheck('Firebase email match NEVER auto-merges; explicit safe link preserves USR-* ID & blocks legacy bypass', async () => {
      // Get existing legacy owner user ID
      let legacyUserId = '';
      runWithProductDbFile(tempDbFile, () => {
        const u = readProductDb().users.find((x) => x.email === 'legacy-owner@studio.example');
        assert.ok(u);
        legacyUserId = u.id;
      });

      // Attempt Firebase sign-in with matching email -> must return 409 ACCOUNT_LINK_REQUIRED
      const collisionRes = await apiJson(inProcUrl, '/api/auth/firebase/session', {
        method: 'POST',
        useTestLedger: false,
        body: { idToken: 'mock-fb-token-legacy-collision' },
      });
      assert.equal(collisionRes.status, 409);
      assert.equal(collisionRes.json.code, 'ACCOUNT_LINK_REQUIRED');
      assert.equal(collisionRes.setCookie, '', 'Must NOT issue session cookie on unlinked email collision');

      // Wrong legacy password -> rejected 401
      const wrongPass = await apiJson(inProcUrl, '/api/auth/migration/link-firebase', {
        method: 'POST',
        useTestLedger: false,
        body: {
          idToken: 'mock-fb-token-legacy-collision',
          email: 'legacy-owner@studio.example',
          legacyPassword: 'WrongPassword999!',
        },
      });
      assert.equal(wrongPass.status, 401);

      // Correct legacy password -> safe link preserving USR-* ID and ADMIN org membership
      const linkedRes = await apiJson(inProcUrl, '/api/auth/migration/link-firebase', {
        method: 'POST',
        useTestLedger: false,
        body: {
          idToken: 'mock-fb-token-legacy-collision',
          email: 'legacy-owner@studio.example',
          legacyPassword: 'OwnerPassword123!',
        },
      });
      assert.equal(linkedRes.status, 200);
      assert.equal(linkedRes.json.linked, true);
      const linkedUser = linkedRes.json.user as Record<string, unknown>;
      assert.equal(linkedUser.id, legacyUserId, 'Internal USR-* ID must be preserved across migration');
      assert.equal(linkedUser.migration_status, 'MIGRATED_FIREBASE');
      assert.equal(linkedUser.mfa_enrolled, true);
      assert.ok(Array.isArray(linkedRes.json.memberships) && linkedRes.json.memberships.length === 1);

      // Attempt legacy password login after migration/MFA -> MUST BE BLOCKED (no MFA bypass!)
      const legacyBypass = await apiJson(inProcUrl, '/api/auth/login', {
        method: 'POST',
        useTestLedger: false,
        body: {
          email: 'legacy-owner@studio.example',
          password: 'OwnerPassword123!',
        },
      });
      assert.equal(legacyBypass.status, 403);
      assert.equal(legacyBypass.json.code, 'LEGACY_LOGIN_DISABLED_FOR_ACCOUNT');

      // Disable user account -> active Firebase cookie & Firebase login immediately blocked
      const linkedCookie = extractCookiePair(linkedRes.setCookie);
      runWithProductDbFile(tempDbFile, () => {
        mutateProductDb((db) => {
          const u = db.users.find((x) => x.id === legacyUserId);
          if (u) u.account_status = 'DISABLED';
        });
      });

      const disabledCookieCheck = await apiJson(inProcUrl, '/api/auth/security-status', {
        useTestLedger: false,
        cookie: linkedCookie,
      });
      assert.equal(disabledCookieCheck.status, 403);
      assert.equal(disabledCookieCheck.json.code, 'ACCOUNT_DISABLED');

      const disabledFbLogin = await apiJson(inProcUrl, '/api/auth/firebase/session', {
        method: 'POST',
        useTestLedger: false,
        body: { idToken: 'mock-fb-token-legacy-collision' },
      });
      assert.equal(disabledFbLogin.status, 403);
      assert.equal(disabledFbLogin.json.code, 'ACCOUNT_DISABLED');

      return `409 collision -> safe link kept ${legacyUserId} -> 403 legacy bypass & disabled account blocked`;
    });
  } finally {
    setFirebaseVerifierForTesting(null);
    server.close();
    try {
      fs.unlinkSync(tempDbFile);
    } catch {
      // ignore cleanup error
    }
  }

  // --- C. Privileged IAM Guard, Production Secret Policy & v2->v3 Migrations ---
  await runCheck('Privileged Firebase Admin hooks stay safely disabled until IAM flag is explicitly enabled', async () => {
    let cookieErrCode = '';
    try {
      await firebaseIdentityProvider.createPrivilegedSessionCookie('fake-token', 3600_000);
    } catch (err) {
      cookieErrCode = (err as Error & { code?: string }).code || '';
    }
    assert.equal(cookieErrCode, 'FIREBASE_ADMIN_IAM_NOT_ENABLED');

    let verifyErrCode = '';
    try {
      await firebaseIdentityProvider.verifyPrivilegedSessionCookie('fake-cookie');
    } catch (err) {
      verifyErrCode = (err as Error & { code?: string }).code || '';
    }
    assert.equal(verifyErrCode, 'FIREBASE_ADMIN_IAM_NOT_ENABLED');

    const revokedExternal = await firebaseIdentityProvider.revokeExternalRefreshTokensIfEnabled('uid_123');
    assert.equal(revokedExternal, false);
    return 'createPrivilegedSessionCookie / verifyPrivilegedSessionCookie / revokeExternalRefreshTokens safely gated';
  });

  await runCheck('Production runtime config blocks ephemeral session secret, legacy local auth, and standalone mode', async () => {
    const prevEnv = {
      NODE_ENV: process.env.NODE_ENV,
      STREAMSPLIT_SESSION_SECRET: process.env.STREAMSPLIT_SESSION_SECRET,
      STREAMSPLIT_ALLOW_LEGACY_LOCAL_AUTH: process.env.STREAMSPLIT_ALLOW_LEGACY_LOCAL_AUTH,
      STREAMSPLIT_FIREBASE_ADMIN_PRIVILEGED_MODE: process.env.STREAMSPLIT_FIREBASE_ADMIN_PRIVILEGED_MODE,
    };
    try {
      process.env.NODE_ENV = 'production';
      delete process.env.STREAMSPLIT_SESSION_SECRET;
      delete process.env.STREAMSPLIT_ALLOW_LEGACY_LOCAL_AUTH;
      delete process.env.STREAMSPLIT_FIREBASE_ADMIN_PRIVILEGED_MODE;

      const cfg = validateRuntimeConfig();
      assert.equal(cfg.valid, false, 'Production without STREAMSPLIT_SESSION_SECRET must fail validation');
      assert.ok(cfg.errors.some((e) => e.includes('STREAMSPLIT_SESSION_SECRET')));
      assert.equal(isLegacyLocalAuthAllowed(), false);
      assert.equal(isStandaloneModeAllowed(), false);
      return 'production validation rejected ephemeral secret & disabled legacy/standalone modes';
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  await runCheck('Schema migration v2 -> v3 preserves existing users & SQL 003 runs on PostgreSQL adapter', async () => {
    const legacyV2 = {
      schema_version: 2,
      users: [
        {
          id: 'USR-LEGACY-1',
          email: 'old@studio.example',
          name: 'Old User',
          password_hash: 'abcd',
          password_salt: '1234',
          created_at: '2026-01-01T00:00:00.000Z',
        },
      ],
      organisations: [],
      memberships: [
        {
          id: 'MEM-LEGACY-1',
          org_id: 'ORG-1',
          user_id: 'USR-LEGACY-1',
          user_email: 'old@studio.example',
          user_name: 'Old User',
          role: 'ADMIN' as const,
          invited_by: 'USR-LEGACY-1',
          joined_at: '2026-01-01T00:00:00.000Z',
        },
      ],
      pending_invites: [],
      contracts: [],
      calculations: [],
      activity_events: [],
      idempotency_records: [],
      webhook_audits: [],
    };
    const migrated = runMigrations(legacyV2);
    assert.equal(migrated.toVersion, CURRENT_SCHEMA_VERSION);
    assert.equal(CURRENT_SCHEMA_VERSION, 5);
    assert.equal(migrated.db.users[0].id, 'USR-LEGACY-1');
    assert.equal(migrated.db.users[0].account_status, 'ACTIVE');
    assert.equal(migrated.db.users[0].migration_status, 'LEGACY_LOCAL');
    assert.equal(migrated.db.memberships[0].membership_status, 'ACTIVE');
    assert.ok(Array.isArray(migrated.db.auth_sessions));

    const executedSql: string[] = [];
    const appliedVersions = new Set<number>();
    const queryFn = async <R = Record<string, unknown>>(sql: string, params?: unknown[]) => {
      executedSql.push(sql);
      if (sql.includes('SELECT version FROM schema_migrations')) {
        return { rows: Array.from(appliedVersions).map((v) => ({ version: v })) as unknown as R[] };
      }
      if (sql.includes('INSERT INTO schema_migrations') && params?.[0]) {
        appliedVersions.add(Number(params[0]));
      }
      if (sql.includes('MAX(version)')) {
        return { rows: [{ max_ver: Math.max(0, ...Array.from(appliedVersions)) }] as unknown as R[] };
      }
      return { rows: [] as R[] };
    };
    const mockPool: PgPoolLike = {
      query: queryFn,
      async connect() {
        return {
          query: queryFn,
          release() {},
        };
      },
      async end() {},
    };

    const pgAdapter = new PostgresStorageAdapter(mockPool);
    await pgAdapter.initialize();
    const health = await pgAdapter.healthCheck();
    assert.equal(health.schema_version, CURRENT_SCHEMA_VERSION);
    assert.ok(executedSql.some((s) => s.includes('CREATE TABLE IF NOT EXISTS auth_sessions')));
    assert.ok(executedSql.some((s) => s.includes('auth_sessions_provider_check')));
    assert.ok(executedSql.some((s) => s.includes('ADD COLUMN IF NOT EXISTS provider')));
    return 'JSON v2->v5 preserved legacy user; SQL 001..005 applied cleanly';
  });

  // --- D. Phase 7A: Critical Production Hardening Tests (Real createStreamSplitApp in NODE_ENV=production) ---
  await runCheck('Phase 7A: Production blocks all standalone-only endpoints & enforces auth/RBAC on shared SaaS routes', async () => {
    const prevEnv = {
      NODE_ENV: process.env.NODE_ENV,
      STREAMSPLIT_SESSION_SECRET: process.env.STREAMSPLIT_SESSION_SECRET,
      STREAMSPLIT_BACKUP_DIR: process.env.STREAMSPLIT_BACKUP_DIR,
      STREAMSPLIT_ALLOW_LEDGER_CLEAR: process.env.STREAMSPLIT_ALLOW_LEDGER_CLEAR,
    };
    const stamp = Date.now();
    const sentinelDb = path.join(os.tmpdir(), `streamsplit_prod_sentinel_db_${stamp}.json`);
    const sentinelLedger = path.join(os.tmpdir(), `streamsplit_prod_sentinel_ledger_${stamp}.json`);
    const sentinelUsage = path.join(os.tmpdir(), `streamsplit_prod_sentinel_usage_${stamp}.json`);
    const sentinelBackups = path.join(os.tmpdir(), `streamsplit_prod_sentinel_backups_${stamp}`);

    const wrapper = express();
    wrapper.use((_req, _res, next) => {
      runWithLedgerFile(sentinelLedger, () =>
        runWithUsageFile(sentinelUsage, () =>
          runWithProductDbFile(sentinelDb, () => next())
        )
      );
    });
    wrapper.use(createStreamSplitApp());

    const prodServer = http.createServer(wrapper);
    await new Promise<void>((resolve) => prodServer.listen(0, '127.0.0.1', () => resolve()));
    const prodAddr = prodServer.address();
    const prodUrl =
      typeof prodAddr === 'object' && prodAddr ? `http://127.0.0.1:${prodAddr.port}` : 'http://127.0.0.1:0';

    try {
      process.env.NODE_ENV = 'production';
      process.env.STREAMSPLIT_SESSION_SECRET = 'phase7a-deterministic-test-secret-at-least-32-bytes';
      process.env.STREAMSPLIT_BACKUP_DIR = sentinelBackups;

      setFirebaseVerifierForTesting(async (idToken) => {
        if (idToken === 'prod-fb-admin-token-000000000001') {
          return {
            provider: 'firebase',
            providerUid: 'fb_prod_admin_1',
            email: 'prod-admin@studio.example',
            emailVerified: true,
            displayName: 'Prod Admin',
            signInProvider: 'google.com',
            authTimeSec: Math.floor(Date.now() / 1000),
            issuedAtSec: Math.floor(Date.now() / 1000),
            mfaVerified: false,
            mfaFactors: [],
          };
        }
        if (idToken === 'prod-fb-readonly-token-000000002') {
          return {
            provider: 'firebase',
            providerUid: 'fb_prod_readonly_2',
            email: 'prod-readonly@studio.example',
            emailVerified: true,
            displayName: 'Prod ReadOnly',
            signInProvider: 'google.com',
            authTimeSec: Math.floor(Date.now() / 1000),
            issuedAtSec: Math.floor(Date.now() / 1000),
            mfaVerified: false,
            mfaFactors: [],
          };
        }
        throw new Error('Invalid token');
      });

      // 1. All 6 standalone-only endpoints MUST return 403 STANDALONE_MODE_DISABLED in production
      const standaloneRoutes = [
        '/api/contracts/compile',
        '/api/contracts/approve',
        '/api/engine/calculate',
        '/api/engine/simulate',
        '/api/engine/commit-simulation',
        '/api/webhooks/audit',
      ];
      for (const route of standaloneRoutes) {
        const blocked = await apiJson(prodUrl, route, {
          method: 'POST',
          useTestLedger: false,
          body: {},
        });
        assert.equal(blocked.status, 403, `Expected 403 on ${route} in prod, got ${blocked.status}`);
        assert.equal(blocked.json.code, 'STANDALONE_MODE_DISABLED');
      }

      // 2. Shared SaaS routes MUST reject unauthenticated requests with 401 AUTH_REQUIRED in production
      const sharedUnauthChecks: Array<{ method: string; route: string }> = [
        { method: 'GET', route: '/api/usage' },
        { method: 'GET', route: '/api/ledger' },
        { method: 'GET', route: '/api/ledger/verify' },
        { method: 'POST', route: '/api/ledger/backup' },
        { method: 'POST', route: '/api/ledger/clear' },
        { method: 'POST', route: '/api/contracts/extract-pdf' },
      ];
      for (const chk of sharedUnauthChecks) {
        const res = await apiJson(prodUrl, chk.route, {
          method: chk.method,
          useTestLedger: false,
          body: chk.method === 'POST' ? {} : undefined,
        });
        assert.equal(res.status, 401, `Expected 401 on unauth ${chk.method} ${chk.route}, got ${res.status}`);
      }

      // 3. Legacy local auth MUST be rejected in production (403 LEGACY_LOCAL_AUTH_DISABLED)
      const legacyReg = await apiJson(prodUrl, '/api/auth/register', {
        method: 'POST',
        useTestLedger: false,
        body: { email: 'blocked@studio.example', name: 'Blocked', password: 'Password123!' },
      });
      assert.equal(legacyReg.status, 403);
      assert.equal(legacyReg.json.code, 'LEGACY_LOCAL_AUTH_DISABLED');

      // 4. Sign in as ADMIN via Firebase -> org created, shared SaaS routes succeed with permissions
      const adminAuth = await apiJson(prodUrl, '/api/auth/firebase/session', {
        method: 'POST',
        useTestLedger: false,
        body: {
          idToken: 'prod-fb-admin-token-000000000001',
          orgName: 'Prod Secured Org',
          orgType: 'studio',
        },
      });
      assert.equal(adminAuth.status, 201);
      const pAdminCookie = extractCookiePair(adminAuth.setCookie);
      const pAdminCsrf = String(adminAuth.json.csrfToken || '');
      const pOrgId = String(adminAuth.json.activeOrgId || '');

      // Invite READ_ONLY user & sign them in
      const inv = await apiJson(prodUrl, `/api/orgs/${pOrgId}/members`, {
        method: 'POST',
        useTestLedger: false,
        cookie: pAdminCookie,
        csrfToken: pAdminCsrf,
        body: { email: 'prod-readonly@studio.example', name: 'Prod ReadOnly', role: 'READ_ONLY' },
      });
      assert.equal(inv.status, 201);

      const roAuth = await apiJson(prodUrl, '/api/auth/firebase/session', {
        method: 'POST',
        useTestLedger: false,
        body: { idToken: 'prod-fb-readonly-token-000000002' },
      });
      assert.equal(roAuth.status, 201);
      const pRoCookie = extractCookiePair(roAuth.setCookie);
      const pRoCsrf = String(roAuth.json.csrfToken || '');

      // READ_ONLY can read dashboard, usage, ledger, ledger/verify
      assert.equal((await apiJson(prodUrl, '/api/v1/dashboard', { useTestLedger: false, cookie: pRoCookie, orgId: pOrgId })).status, 200);
      assert.equal((await apiJson(prodUrl, '/api/usage', { useTestLedger: false, cookie: pRoCookie, orgId: pOrgId })).status, 200);
      assert.equal((await apiJson(prodUrl, '/api/ledger', { useTestLedger: false, cookie: pRoCookie, orgId: pOrgId })).status, 200);
      assert.equal((await apiJson(prodUrl, '/api/ledger/verify', { useTestLedger: false, cookie: pRoCookie, orgId: pOrgId })).status, 200);

      // READ_ONLY is rejected on ADMIN/FINANCE mutations (backup, clear, extract-pdf)
      const roBackup = await apiJson(prodUrl, '/api/ledger/backup', {
        method: 'POST',
        useTestLedger: false,
        cookie: pRoCookie,
        csrfToken: pRoCsrf,
        orgId: pOrgId,
      });
      assert.equal(roBackup.status, 403);
      assert.equal(roBackup.json.code, 'INSUFFICIENT_ORG_ROLE');

      const roExtract = await apiJson(prodUrl, '/api/contracts/extract-pdf', {
        method: 'POST',
        useTestLedger: false,
        cookie: pRoCookie,
        csrfToken: pRoCsrf,
        orgId: pOrgId,
        body: {},
      });
      assert.equal(roExtract.status, 403);
      assert.equal(roExtract.json.code, 'INSUFFICIENT_ORG_ROLE');

      // ADMIN succeeds on backup & reaches extract-pdf handler (400 missing pdfBase64 proves auth+RBAC passed)
      const adminBackup = await apiJson(prodUrl, '/api/ledger/backup', {
        method: 'POST',
        useTestLedger: false,
        cookie: pAdminCookie,
        csrfToken: pAdminCsrf,
        orgId: pOrgId,
      });
      assert.equal(adminBackup.status, 200);

      const adminExtractNoCsrf = await apiJson(prodUrl, '/api/contracts/extract-pdf', {
        method: 'POST',
        useTestLedger: false,
        cookie: pAdminCookie,
        orgId: pOrgId,
        body: {},
      });
      assert.equal(adminExtractNoCsrf.status, 403);
      assert.equal(adminExtractNoCsrf.json.code, 'CSRF_TOKEN_REQUIRED');

      const adminExtract = await apiJson(prodUrl, '/api/contracts/extract-pdf', {
        method: 'POST',
        useTestLedger: false,
        cookie: pAdminCookie,
        csrfToken: pAdminCsrf,
        orgId: pOrgId,
        body: {},
      });
      assert.equal(adminExtract.status, 400);

      // 5. Phase 7A.1: Production HTTP ledger clearing MUST remain permanently blocked even with
      //    STREAMSPLIT_ALLOW_LEDGER_CLEAR=true, authenticated ADMIN, valid CSRF, and test-ledger header.
      const policyProdWithAllBypassFlags = evaluateLedgerClearPolicy({
        isProduction: true,
        allowLedgerClearFlag: true,
        isIsolatedTestLedger: true,
        isAuthenticatedAdmin: true,
      });
      assert.equal(policyProdWithAllBypassFlags.allowed, false);
      assert.equal(policyProdWithAllBypassFlags.status, 403);
      assert.equal(policyProdWithAllBypassFlags.code, 'LEDGER_CLEAR_DISABLED');

      const policyDevPreserved = evaluateLedgerClearPolicy({
        isProduction: false,
        allowLedgerClearFlag: false,
        isIsolatedTestLedger: false,
        isAuthenticatedAdmin: false,
      });
      assert.equal(policyDevPreserved.allowed, true);
      assert.equal(policyDevPreserved.status, 200);

      // Seed a record in the isolated sentinel ledger and prove clearing fails without modifying it
      runWithLedgerFile(sentinelLedger, () => {
        appendLedgerEntry({
          event_type: 'PAYOUT_CALCULATED',
          contract_id: 'CTR-SENTINEL-7A1',
          actor: 'prod-admin@studio.example',
          summary: 'Sentinel ledger record must survive production clear attempt',
          snapshot: { rules_hash: 'sentinel_hash_7a1', gross: '1000.00' },
        });
      });
      const sentinelLedgerBeforeClear = fs.readFileSync(sentinelLedger, 'utf-8');

      process.env.STREAMSPLIT_ALLOW_LEDGER_CLEAR = 'true';
      const attackTestId = `prod_redirect_attack_${stamp}`;
      const attackLedgerPath = getIsolatedTestLedgerPath(attackTestId);
      const attackDbPath = getIsolatedTestProductDbPath(attackTestId);

      const clearOverrideAttempt = await fetch(`${prodUrl}/api/ledger/clear`, {
        method: 'POST',
        headers: {
          Cookie: pAdminCookie,
          'X-CSRF-Token': pAdminCsrf,
          'x-streamsplit-org-id': pOrgId,
        },
      });
      assert.equal(clearOverrideAttempt.status, 403);
      const clearOverrideBody = (await clearOverrideAttempt.json()) as Record<string, unknown>;
      assert.equal(clearOverrideBody.code, 'LEDGER_CLEAR_DISABLED');

      const clearBypassAttempt = await fetch(`${prodUrl}/api/ledger/clear`, {
        method: 'POST',
        headers: {
          Cookie: pAdminCookie,
          'X-CSRF-Token': pAdminCsrf,
          'x-streamsplit-org-id': pOrgId,
          'x-streamsplit-test-ledger': attackTestId,
        },
      });
      assert.equal(clearBypassAttempt.status, 403);
      const clearBody = (await clearBypassAttempt.json()) as Record<string, unknown>;
      assert.equal(clearBody.code, 'LEDGER_CLEAR_DISABLED');

      assert.equal(
        fs.readFileSync(sentinelLedger, 'utf-8'),
        sentinelLedgerBeforeClear,
        'Sentinel production ledger MUST remain untouched after blocked clear attempts'
      );

      // 6. Phase 7A.1: Verify real cookie + CSRF PDF extraction succeeds in production & frontend uses workspaceFetch
      const minimalPdf = [
        '%PDF-1.4',
        '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
        '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
        '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj',
        '4 0 obj << /Length 55 >> stream',
        'BT /F1 12 Tf 20 80 Td (StreamSplit Phase 7A1 PDF Test) Tj ET',
        'endstream endobj',
        '5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj',
        'xref',
        '0 6',
        '0000000000 65535 f ',
        '0000000009 00000 n ',
        '0000000058 00000 n ',
        '0000000115 00000 n ',
        '0000000241 00000 n ',
        '0000000346 00000 n ',
        'trailer << /Size 6 /Root 1 0 R >>',
        'startxref',
        '416',
        '%%EOF',
      ].join('\n');
      const minimalPdfBase64 = Buffer.from(minimalPdf, 'utf-8').toString('base64');

      const adminExtractValidPdf = await apiJson(prodUrl, '/api/contracts/extract-pdf', {
        method: 'POST',
        useTestLedger: false,
        cookie: pAdminCookie,
        csrfToken: pAdminCsrf,
        orgId: pOrgId,
        body: { pdfBase64: minimalPdfBase64, fileName: 'phase7a1-test.pdf' },
      });
      assert.equal(adminExtractValidPdf.status, 200, `Expected 200 on authenticated PDF extract, got ${adminExtractValidPdf.status}`);
      assert.equal(adminExtractValidPdf.json.totalPages, 1);
      assert.ok(
        String(adminExtractValidPdf.json.text || '').includes('StreamSplit Phase 7A1 PDF Test'),
        'Expected extracted PDF text in production response'
      );

      // Static wiring check: all 3 frontend upload components must route through App.tsx workspaceFetch helper
      const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf-8');
      const dirSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/ContractsDirectoryView.tsx'), 'utf-8');
      const detSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/ContractDetailView.tsx'), 'utf-8');
      const compSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/ContractCompilerView.tsx'), 'utf-8');
      assert.ok(appSrc.includes("workspaceFetch('/api/contracts/extract-pdf'"), 'App.tsx must call extract-pdf via workspaceFetch');
      assert.ok(!dirSrc.includes("fetch('/api/contracts/extract-pdf'"), 'ContractsDirectoryView must not raw-fetch extract-pdf');
      assert.ok(!detSrc.includes("fetch('/api/contracts/extract-pdf'"), 'ContractDetailView must not raw-fetch extract-pdf');
      assert.ok(dirSrc.includes('onExtractPdf('), 'ContractsDirectoryView must call onExtractPdf');
      assert.ok(detSrc.includes('onExtractPdf('), 'ContractDetailView must call onExtractPdf');
      assert.ok(compSrc.includes('onExtractPdf('), 'ContractCompilerView must call onExtractPdf');

      // Verify sending x-streamsplit-test-ledger on a write does NOT create isolated temp files
      const orgWriteWithTestHeader = await fetch(`${prodUrl}/api/orgs`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: pAdminCookie,
          'X-CSRF-Token': pAdminCsrf,
          'x-streamsplit-test-ledger': attackTestId,
        },
        body: JSON.stringify({ name: 'Sentinel Prod Org 2', org_type: 'agency' }),
      });
      assert.equal(orgWriteWithTestHeader.status, 201);
      assert.equal(fs.existsSync(attackDbPath), false, 'Production must NEVER redirect product DB via x-streamsplit-test-ledger');
      assert.equal(fs.existsSync(attackLedgerPath), false, 'Production must NEVER redirect ledger via x-streamsplit-test-ledger');
      const sentinelContents = fs.readFileSync(sentinelDb, 'utf-8');
      assert.ok(sentinelContents.includes('Sentinel Prod Org 2'), 'Write must land in primary sentinel DB');

      return '6 standalone routes 403, ledger clear permanently 403 even with env override, cookie+CSRF PDF extract 200';
    } finally {
      setFirebaseVerifierForTesting(null);
      prodServer.close();
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      for (const f of [sentinelDb, sentinelLedger, sentinelUsage]) {
        try {
          fs.unlinkSync(f);
        } catch {
          // ignore cleanup
        }
      }
      try {
        fs.rmSync(sentinelBackups, { recursive: true, force: true });
      } catch {
        // ignore cleanup
      }
    }
  });

  await runCheck('Phase 7A: Production rate limiter ignores x-streamsplit-rate-scope & x-streamsplit-test-ledger headers', async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const rlApp = express();
    rlApp.set('trust proxy', 1);
    const limiter = createRateLimiter({ name: 'phase7a_prod_rl', windowMs: 60_000, maxRequests: 3 });
    rlApp.post('/probe', limiter, (_req, res) => {
      res.json({ ok: true });
    });

    const rlServer = http.createServer(rlApp);
    await new Promise<void>((resolve) => rlServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = rlServer.address();
    const rlUrl = typeof addr === 'object' && addr ? `http://127.0.0.1:${addr.port}` : 'http://127.0.0.1:0';

    try {
      // Production mode: rotating both scope headers MUST NOT create new buckets -> 4th call gets 429
      process.env.NODE_ENV = 'production';
      for (let i = 1; i <= 3; i += 1) {
        const r = await fetch(`${rlUrl}/probe`, {
          method: 'POST',
          headers: {
            'x-streamsplit-rate-scope': `attacker-scope-${i}`,
            'x-streamsplit-test-ledger': `attacker-ledger-${i}`,
          },
        });
        assert.equal(r.status, 200, `Request ${i} should succeed before limit`);
      }
      const fourth = await fetch(`${rlUrl}/probe`, {
        method: 'POST',
        headers: {
          'x-streamsplit-rate-scope': 'attacker-scope-bypass-4',
          'x-streamsplit-test-ledger': 'attacker-ledger-bypass-4',
        },
      });
      assert.equal(fourth.status, 429, '4th request must be rate-limited despite rotating client headers');
      assert.ok(fourth.headers.get('retry-after'), 'Expected Retry-After header on 429');

      // Non-production mode: test isolation via x-streamsplit-rate-scope still works
      process.env.NODE_ENV = 'development';
      const devScoped = await fetch(`${rlUrl}/probe`, {
        method: 'POST',
        headers: { 'x-streamsplit-rate-scope': 'isolated-dev-test-scope' },
      });
      assert.equal(devScoped.status, 200, 'Dev test isolation scope should remain functional');

      return 'prod ignored rotating scope headers (429 on 4th hit); dev isolation preserved';
    } finally {
      rlServer.close();
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
    }
  });

  await runCheck('Real audit_ledger.json and streamsplit_product_db.json remained untouched', async () => {
    const ledgerAfter = fs.existsSync(realLedgerPath) ? fs.readFileSync(realLedgerPath, 'utf-8') : null;
    const productAfter = fs.existsSync(realProductDbPath)
      ? fs.readFileSync(realProductDbPath, 'utf-8')
      : null;
    assert.equal(ledgerAfter, ledgerBefore, 'Real audit_ledger.json was modified!');
    assert.equal(productAfter, productBefore, 'Real streamsplit_product_db.json was modified!');
    return 'real data files byte-for-byte identical';
  });

  const failed = results.filter((r) => !r.passed);
  console.log(`\nPhase 7 Verification Summary: ${results.length - failed.length}/${results.length} checks passed.\n`);
  if (failed.length > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Phase 7 test runner fatal error:', err);
  process.exit(1);
});
