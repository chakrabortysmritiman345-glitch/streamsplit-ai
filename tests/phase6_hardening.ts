import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluateLedgerClearPolicy, getIsolatedTestLedgerPath } from '../server/ledgerStore.ts';
import { redactSensitiveData } from '../server/logger.ts';
import { getIsolatedTestProductDbPath, runWithProductDbFile } from '../server/productStore.ts';
import { JsonFileStorageAdapter } from '../server/storage/jsonAdapter.ts';
import { CURRENT_SCHEMA_VERSION, runMigrations } from '../server/storage/migrations.ts';
import type { ProductDatabaseSchema } from '../server/storage/types.ts';
import { PostgresStorageAdapter, type PgClientLike, type PgPoolLike } from '../server/storage/postgresAdapter.ts';
import { getIsolatedTestUsagePath } from '../server/tokenTracker.ts';
import type { ContractRecord } from '../src/types/streamsplit.ts';

const baseUrl = process.env.TEST_BASE_URL || 'http://localhost:3000';
const testId = `phase6_hard_${Date.now()}_${process.pid}`;
const isolatedLedgerPath = getIsolatedTestLedgerPath(testId);
const isolatedUsagePath = getIsolatedTestUsagePath(testId);
const isolatedProductDbPath = getIsolatedTestProductDbPath(testId);

function isoHeaders(
  token?: string,
  orgId?: string,
  extra: Record<string, string> = {}
): Record<string, string> {
  const h: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-streamsplit-test-ledger': testId,
    ...extra,
  };
  if (token) h.Authorization = `Bearer ${token}`;
  if (orgId) h['x-streamsplit-org-id'] = orgId;
  return h;
}

async function runPhase6HardeningTests() {
  console.log('=== PHASE 6 BACKEND HARDENING, STORAGE, CONCURRENCY & SECURITY TESTS ===');
  const realLedgerBefore = await (await fetch(`${baseUrl}/api/ledger`)).json();

  try {
    // 1. Operational Health, Config Hygiene & Uniform Error Format
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.database.provider, 'json_file');
    assert.equal(health.database.schema_version, CURRENT_SCHEMA_VERSION);
    assert.equal(health.pythonEngine.available, true);
    assert.equal(health.config.valid, true);
    const healthText = JSON.stringify(health);
    assert.ok(!healthText.includes('AIza'), 'Health endpoint must never expose API keys');
    assert.ok(!healthText.includes('password_hash'), 'Health endpoint must never expose password hashes');

    const notFoundRes = await fetch(`${baseUrl}/api/v1/does-not-exist`, {
      headers: isoHeaders(),
    });
    assert.equal(notFoundRes.status, 404);
    assert.ok(notFoundRes.headers.get('x-request-id'));
    const notFoundBody = await notFoundRes.json();
    assert.equal(notFoundBody.code, 'ROUTE_NOT_FOUND');
    assert.ok(notFoundBody.request_id);
    console.log('  [PASS] Operational /api/health, X-Request-Id, and JSON 404 verified');

    // 2. Malformed JSON & Strict Input Validation
    const badJsonRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-streamsplit-test-ledger': testId,
      },
      body: '{"email": "broken",',
    });
    assert.equal(badJsonRes.status, 400);
    const badJsonBody = await badJsonRes.json();
    assert.equal(badJsonBody.code, 'MALFORMED_JSON');
    assert.ok(badJsonBody.request_id);

    // Register Org A (Pilot Sandbox) & Org B (Production)
    const regARes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: isoHeaders(),
      body: JSON.stringify({
        email: 'p6.admin.a@northstar.test',
        name: 'Phase6 Admin A',
        password: 'StrongPassword!2026',
        orgName: 'Phase6 Studio A',
        orgType: 'studio',
        isSandbox: true,
        seedSandbox: true,
      }),
    });
    assert.equal(regARes.status, 201);
    const regA = await regARes.json();
    const tokenA: string = regA.token;
    const orgAId: string = regA.activeOrgId;

    const regBRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: isoHeaders(),
      body: JSON.stringify({
        email: 'p6.admin.b@solstice.test',
        name: 'Phase6 Admin B',
        password: 'StrongPassword!2026',
        orgName: 'Phase6 Prod B',
        orgType: 'production',
        isSandbox: false,
      }),
    });
    assert.equal(regBRes.status, 201);
    const regB = await regBRes.json();
    const tokenB: string = regB.token;
    const orgBId: string = regB.activeOrgId;

    // Invalid currency / contract_type rejected
    const badCurrency = await fetch(`${baseUrl}/api/v1/contracts`, {
      method: 'POST',
      headers: isoHeaders(tokenA, orgAId),
      body: JSON.stringify({
        title: 'Bad Currency Contract',
        currency: 'US',
        original_text: 'Creator gets 70%.',
      }),
    });
    assert.equal(badCurrency.status, 400);
    assert.equal((await badCurrency.json()).code, 'INVALID_CURRENCY');
    console.log('  [PASS] Malformed JSON (400) & strict contract validation verified');

    // 3. Concurrent Writes Protection (5 simultaneous version uploads -> zero lost updates)
    const createDraftRes = await fetch(`${baseUrl}/api/v1/contracts`, {
      method: 'POST',
      headers: isoHeaders(tokenA, orgAId),
      body: JSON.stringify({
        title: 'Concurrency Test Contract',
        counterparty: 'Concurrent Studio',
        contract_type: 'creator_studio',
        currency: 'USD',
        original_text: 'Base v1 contract text: 70% creator / 30% studio.',
      }),
    });
    assert.equal(createDraftRes.status, 201);
    const draftContract: ContractRecord = (await createDraftRes.json()).contract;

    const concurrentUploads = await Promise.all(
      [1, 2, 3, 4, 5].map((i) =>
        fetch(`${baseUrl}/api/v1/contracts/${draftContract.id}/versions`, {
          method: 'POST',
          headers: isoHeaders(tokenA, orgAId),
          body: JSON.stringify({
            original_text: `Amendment batch ${i}: updated terms.`,
            change_summary: `Concurrent amendment #${i}`,
            is_amendment: true,
          }),
        })
      )
    );
    for (const r of concurrentUploads) {
      assert.equal(r.status, 201, 'Every concurrent version upload must succeed cleanly');
    }
    const afterConcurrent = await (
      await fetch(`${baseUrl}/api/v1/contracts/${draftContract.id}`, {
        headers: isoHeaders(tokenA, orgAId),
      })
    ).json();
    assert.equal(afterConcurrent.contract.versions.length, 6);
    assert.deepEqual(
      afterConcurrent.contract.versions.map((v: { version_number: number }) => v.version_number),
      [1, 2, 3, 4, 5, 6]
    );
    console.log('  [PASS] Concurrent write protection verified (5 parallel version uploads -> v1..v6 intact)');

    // 4. Contract Lifecycle Transition Guards
    const approveDraftRes = await fetch(`${baseUrl}/api/v1/contracts/${draftContract.id}/approve`, {
      method: 'POST',
      headers: isoHeaders(tokenA, orgAId),
      body: JSON.stringify({ resolutions: { threshold_basis: 'net' } }),
    });
    assert.equal(approveDraftRes.status, 409);
    assert.equal((await approveDraftRes.json()).code, 'INVALID_STATUS_TRANSITION');

    const rejectDraftRes = await fetch(`${baseUrl}/api/v1/contracts/${draftContract.id}/reject`, {
      method: 'POST',
      headers: isoHeaders(tokenA, orgAId),
      body: JSON.stringify({ reason: 'Cannot reject draft directly' }),
    });
    assert.equal(rejectDraftRes.status, 409);
    assert.equal((await rejectDraftRes.json()).code, 'INVALID_STATUS_TRANSITION');

    const contractsList = (
      await (
        await fetch(`${baseUrl}/api/v1/contracts`, { headers: isoHeaders(tokenA, orgAId) })
      ).json()
    ).contracts as ContractRecord[];
    const saasContract = contractsList.find((c) => c.contract_code === 'SS-SAAS-002')!;
    const creatorContract = contractsList.find((c) => c.contract_code === 'SS-CREATOR-001')!;
    assert.ok(saasContract && creatorContract);

    // Cannot reject an already PROCESSED contract
    const rejectProcessed = await fetch(`${baseUrl}/api/v1/contracts/${saasContract.id}/reject`, {
      method: 'POST',
      headers: isoHeaders(tokenA, orgAId),
      body: JSON.stringify({ reason: 'Should fail on processed' }),
    });
    assert.equal(rejectProcessed.status, 409);

    // Reject NEEDS_REVIEW then verify REJECTED cannot be approved
    const rejectCreator = await fetch(`${baseUrl}/api/v1/contracts/${creatorContract.id}/reject`, {
      method: 'POST',
      headers: isoHeaders(tokenA, orgAId),
      body: JSON.stringify({ reason: 'Threshold ambiguity needs legal sign-off' }),
    });
    assert.equal(rejectCreator.status, 200);
    const approveRejected = await fetch(`${baseUrl}/api/v1/contracts/${creatorContract.id}/approve`, {
      method: 'POST',
      headers: isoHeaders(tokenA, orgAId),
      body: JSON.stringify({ resolutions: { threshold_basis: 'net' } }),
    });
    assert.equal(approveRejected.status, 409);
    console.log('  [PASS] Invalid contract lifecycle transitions blocked with HTTP 409');

    // 5. Idempotency-Key Protection (Replay & Mismatch) + Calculation Validation
    const badDateCalc = await fetch(`${baseUrl}/api/v1/contracts/${saasContract.id}/calculate`, {
      method: 'POST',
      headers: isoHeaders(tokenA, orgAId),
      body: JSON.stringify({
        inputs: { gross_revenue: '5000.00' },
        period_start: '12/01/2026',
      }),
    });
    assert.equal(badDateCalc.status, 400);
    assert.equal((await badDateCalc.json()).code, 'INVALID_PERIOD_DATE');

    const calcPayload = {
      inputs: {
        gross_revenue: '8000.00',
        prior_cumulative_revenue: '0.00',
        prior_recouped_by_recipient: { Studio_A: '4000.00' },
        rounding_mode: 'ROUND_HALF_EVEN',
      },
      period_label: '2026-11',
      period_start: '2026-11-01',
      period_end: '2026-11-30',
    };
    const idemCalc1 = await fetch(`${baseUrl}/api/v1/contracts/${saasContract.id}/calculate`, {
      method: 'POST',
      headers: isoHeaders(tokenA, orgAId, { 'Idempotency-Key': 'idem-calc-phase6-001' }),
      body: JSON.stringify(calcPayload),
    });
    assert.equal(idemCalc1.status, 201);
    assert.equal(idemCalc1.headers.get('idempotent-replayed'), 'false');
    const calc1Data = await idemCalc1.json();

    const idemCalcReplay = await fetch(`${baseUrl}/api/v1/contracts/${saasContract.id}/calculate`, {
      method: 'POST',
      headers: isoHeaders(tokenA, orgAId, { 'Idempotency-Key': 'idem-calc-phase6-001' }),
      body: JSON.stringify(calcPayload),
    });
    assert.equal(idemCalcReplay.status, 201);
    assert.equal(idemCalcReplay.headers.get('idempotent-replayed'), 'true');
    const calcReplayData = await idemCalcReplay.json();
    assert.equal(calcReplayData.calculation.id, calc1Data.calculation.id);

    const idemMismatch = await fetch(`${baseUrl}/api/v1/contracts/${saasContract.id}/calculate`, {
      method: 'POST',
      headers: isoHeaders(tokenA, orgAId, { 'Idempotency-Key': 'idem-calc-phase6-001' }),
      body: JSON.stringify({
        ...calcPayload,
        inputs: { ...calcPayload.inputs, gross_revenue: '9999.00' },
      }),
    });
    assert.equal(idemMismatch.status, 409);
    assert.equal((await idemMismatch.json()).code, 'IDEMPOTENCY_KEY_MISMATCH');
    console.log('  [PASS] Idempotency-Key replay (Idempotent-Replayed: true) and 409 payload mismatch verified');

    // 6. Immutable PAYMENT_CONFIRMED & Duplicate Payment Reference Prevention
    const calcId1 = calc1Data.calculation.id as string;
    const calc2Res = await fetch(`${baseUrl}/api/v1/contracts/${saasContract.id}/calculate`, {
      method: 'POST',
      headers: isoHeaders(tokenA, orgAId),
      body: JSON.stringify({
        ...calcPayload,
        period_label: '2026-12',
        period_start: '2026-12-01',
        period_end: '2026-12-31',
      }),
    });
    assert.equal(calc2Res.status, 201);
    const calcId2 = (await calc2Res.json()).calculation.id as string;

    const confirm1 = await fetch(`${baseUrl}/api/v1/reports/${calcId1}/payout-status`, {
      method: 'PATCH',
      headers: isoHeaders(tokenA, orgAId),
      body: JSON.stringify({
        payout_status: 'PAYMENT_CONFIRMED',
        payment_reference: 'WIRE-2026-PHASE6-8801',
      }),
    });
    assert.equal(confirm1.status, 200);

    const revertAttempt = await fetch(`${baseUrl}/api/v1/reports/${calcId1}/payout-status`, {
      method: 'PATCH',
      headers: isoHeaders(tokenA, orgAId),
      body: JSON.stringify({
        payout_status: 'PENDING_SETTLEMENT',
      }),
    });
    assert.equal(revertAttempt.status, 409);
    assert.equal((await revertAttempt.json()).code, 'PAYOUT_IMMUTABLE');

    const dupRefAttempt = await fetch(`${baseUrl}/api/v1/reports/${calcId2}/payout-status`, {
      method: 'PATCH',
      headers: isoHeaders(tokenA, orgAId),
      body: JSON.stringify({
        payout_status: 'PAYMENT_CONFIRMED',
        payment_reference: 'wire-2026-phase6-8801',
      }),
    });
    assert.equal(dupRefAttempt.status, 409);
    assert.equal((await dupRefAttempt.json()).code, 'DUPLICATE_PAYMENT_REFERENCE');
    console.log('  [PASS] Immutable PAYMENT_CONFIRMED and duplicate payment_reference protection (409) verified');

    // 7. Conflicting orgId Context Rejection & Cross-Tenant Export Isolation
    const conflictOrgRes = await fetch(`${baseUrl}/api/v1/contracts?orgId=${orgBId}`, {
      headers: isoHeaders(tokenA, orgAId),
    });
    assert.equal(conflictOrgRes.status, 400);
    assert.equal((await conflictOrgRes.json()).code, 'CONFLICTING_ORG_CONTEXT');

    const foreignExportCsv = await fetch(
      `${baseUrl}/api/v1/reports/export.csv?contractId=${saasContract.id}`,
      { headers: isoHeaders(tokenB, orgBId) }
    );
    assert.equal(foreignExportCsv.status, 404);
    assert.equal((await foreignExportCsv.json()).code, 'CONTRACT_NOT_FOUND');
    console.log('  [PASS] Conflicting orgId context (400) & cross-tenant CSV contractId check (404) verified');

    // 8. Auth Rate Limiting (429 RATE_LIMIT_EXCEEDED with Retry-After)
    const rateScope = `p6_rate_${Date.now()}`;
    let hit429 = false;
    for (let i = 0; i < 30; i++) {
      const r = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: isoHeaders(undefined, undefined, { 'x-streamsplit-rate-scope': rateScope }),
        body: JSON.stringify({ email: 'p6.admin.a@northstar.test', password: 'wrong-password' }),
      });
      if (r.status === 429) {
        assert.ok(r.headers.get('retry-after'));
        const body = await r.json();
        assert.equal(body.code, 'RATE_LIMIT_EXCEEDED');
        hit429 = true;
        break;
      }
    }
    assert.ok(hit429, 'Auth rate limiter must enforce 429 after exceeding window threshold');
    console.log('  [PASS] Auth endpoint rate limiting (429 + Retry-After) verified');

    // 9. Duplicate Webhook Prevention (live Gemini 4 Hydrogen once -> fast replay + 409 conflict)
    if (health.config.gemini_api_key_configured) {
      const whPayload = {
        webhook_id: 'wh-phase6-dup-001',
        provider: 'stripe_connect',
        event_type: 'payout.settled',
        timestamp: '2026-11-27T10:00:00Z',
        contract_id: saasContract.contract_code,
        currency: 'USD',
        gross_reported: '10000.00',
        fees_reported: '400.00',
        net_reported: '9600.00',
        payouts_reported: {
          Platform_Fee: '400.00',
          Creator: '6240.00',
          Studio_A: '3360.00',
        },
      };
      const wh1 = await fetch(`${baseUrl}/api/v1/contracts/${saasContract.id}/audit-webhook`, {
        method: 'POST',
        headers: isoHeaders(tokenA, orgAId),
        body: JSON.stringify({ webhook: whPayload }),
      });
      assert.equal(wh1.status, 200);
      const wh1Body = await wh1.json();
      assert.equal(wh1Body.duplicate_webhook_prevented, false);

      const t0 = Date.now();
      const whReplay = await fetch(`${baseUrl}/api/v1/contracts/${saasContract.id}/audit-webhook`, {
        method: 'POST',
        headers: isoHeaders(tokenA, orgAId),
        body: JSON.stringify({ webhook: whPayload }),
      });
      const replayElapsed = Date.now() - t0;
      assert.equal(whReplay.status, 200);
      assert.equal(whReplay.headers.get('idempotent-replayed'), 'true');
      const whReplayBody = await whReplay.json();
      assert.equal(whReplayBody.duplicate_webhook_prevented, true);
      assert.equal(whReplayBody.audit.audit_id, wh1Body.audit.audit_id);
      assert.ok(replayElapsed < 1000, `Duplicate webhook replay must short-circuit without LLM (${replayElapsed}ms)`);

      const whConflict = await fetch(`${baseUrl}/api/v1/contracts/${saasContract.id}/audit-webhook`, {
        method: 'POST',
        headers: isoHeaders(tokenA, orgAId),
        body: JSON.stringify({
          webhook: { ...whPayload, gross_reported: '9500.00' },
        }),
      });
      assert.equal(whConflict.status, 409);
      assert.equal((await whConflict.json()).code, 'DUPLICATE_WEBHOOK_PAYLOAD_CONFLICT');
      console.log(`  [PASS] Duplicate webhook prevention (fast ${replayElapsed}ms replay + 409 payload conflict) verified`);
    }

    // 10. Storage Adapter Transaction Rollback, Schema Migration v0->v2, PostgreSQL Mock, Log Redaction & Prod Ledger Guard
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'streamsplit-p6-adapter-'));
    try {
      const adapterFile = path.join(tempDir, 'adapter_test.json');
      const jsonAdapter = new JsonFileStorageAdapter();
      await runWithProductDbFile(adapterFile, async () => {
        await jsonAdapter.initialize();
        await jsonAdapter.transact((db) => {
          db.users.push({
            id: 'USR-1',
            email: 'keep@test.local',
            name: 'Keep User',
            password_hash: 'h',
            password_salt: 's',
            created_at: new Date().toISOString(),
          });
        });

        await assert.rejects(
          () =>
            jsonAdapter.transact((db) => {
              db.users.push({
                id: 'USR-2',
                email: 'rollback@test.local',
                name: 'Rollback User',
                password_hash: 'h',
                password_salt: 's',
                created_at: new Date().toISOString(),
              });
              throw new Error('SIMULATED_TX_FAILURE');
            }),
          /SIMULATED_TX_FAILURE/
        );
        const postRollback = jsonAdapter.readState();
        assert.equal(postRollback.users.length, 1);
        assert.equal(postRollback.users[0].id, 'USR-1');
      });

      // Migration v0/v1 -> v2 preserves existing records non-destructively
      const legacyPayload = {
        users: [
          {
            id: 'USR-LEGACY',
            email: 'legacy@test.local',
            name: 'Legacy',
            password_hash: 'h',
            password_salt: 's',
            created_at: '2026-01-01T00:00:00.000Z',
          },
        ],
        organisations: [{ id: 'ORG-LEGACY', name: 'Legacy Org' }],
        contracts: [{ id: 'CTR-LEGACY', org_id: 'ORG-LEGACY' }],
        calculations: [{ id: 'CALC-LEGACY', org_id: 'ORG-LEGACY' }],
      };
      const migrated = runMigrations(legacyPayload as unknown as Partial<ProductDatabaseSchema>);
      assert.equal(migrated.migrated, true);
      assert.equal(migrated.fromVersion, 0);
      assert.equal(migrated.toVersion, CURRENT_SCHEMA_VERSION);
      assert.equal(migrated.db.users.length, 1);
      assert.equal(migrated.db.contracts.length, 1);
      assert.ok(Array.isArray(migrated.db.webhook_audits));
      assert.ok(Array.isArray(migrated.db.idempotency_records));

      // PostgreSQL Adapter Migration & Parameterized Query Verification (Mock PgPoolLike)
      const recordedQueries: Array<{ sql: string; params?: unknown[] }> = [];
      const mockClient: PgClientLike = {
        async query<R>(sql: string, params?: unknown[]) {
          recordedQueries.push({ sql: sql.trim(), params });
          if (sql.includes('SELECT version FROM schema_migrations')) {
            return { rows: [] as R[] };
          }
          return { rows: [] as R[] };
        },
        release() {},
      };
      const mockPool: PgPoolLike = {
        async query<R>(sql: string, params?: unknown[]) {
          recordedQueries.push({ sql: sql.trim(), params });
          if (sql.includes('SELECT 1 AS ok')) return { rows: [{ ok: 1 }] as unknown as R[] };
          if (sql.includes('MAX(version)')) return { rows: [{ max_ver: 2 }] as unknown as R[] };
          if (sql.includes('COUNT(*)')) return { rows: [{ cnt: 2 }] as unknown as R[] };
          return { rows: [] as R[] };
        },
        async connect() {
          return mockClient;
        },
        async end() {},
      };
      const pgAdapter = new PostgresStorageAdapter(mockPool);
      await pgAdapter.initialize();
      assert.ok(
        recordedQueries.some((q) => q.sql.includes('CREATE TABLE IF NOT EXISTS webhook_audits')),
        'PostgresStorageAdapter must run 002_phase6_hardening.sql migration'
      );
      assert.ok(
        recordedQueries.some(
          (q) => q.sql.includes('INSERT INTO schema_migrations') && Array.isArray(q.params) && q.params.length === 2
        ),
        'PostgresStorageAdapter must parameterize migration inserts'
      );
      await pgAdapter.getOrgContract('ORG-TEST', 'CTR-TEST');
      assert.ok(
        recordedQueries.some(
          (q) =>
            q.sql.includes('WHERE id = $1 AND org_id = $2') &&
            q.params?.[0] === 'CTR-TEST' &&
            q.params?.[1] === 'ORG-TEST'
        ),
        'PostgresStorageAdapter must use parameterized tenant-scoped queries'
      );
      await assert.rejects(
        () =>
          pgAdapter.transact(async () => {
            throw new Error('PG_ROLLBACK_CHECK');
          }),
        /PG_ROLLBACK_CHECK/
      );
      assert.ok(recordedQueries.some((q) => q.sql === 'ROLLBACK'));
      const pgHealth = await pgAdapter.healthCheck();
      assert.equal(pgHealth.provider, 'postgresql');
      assert.equal(pgHealth.status, 'healthy');
      assert.equal(pgHealth.schema_version, 2);
      await pgAdapter.close();
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }

    // Log redaction checks
    const redacted = redactSensitiveData({
      password: 'MySecretPassword123',
      authorization: 'Bearer v1.abc.def',
      gemini_api_key: 'AIzaSyFakeKey1234567890',
      database_url: 'postgresql://appuser:supersecret@10.0.0.5:5432/streamsplit',
      pdfBase64: 'JVBERi0xLjQK...',
      safe_note: 'ok',
    }) as Record<string, unknown>;
    assert.equal(redacted.password, '[REDACTED]');
    assert.equal(redacted.authorization, '[REDACTED]');
    assert.equal(redacted.gemini_api_key, '[REDACTED]');
    assert.equal(redacted.database_url, '[REDACTED]');
    assert.equal(redacted.pdfBase64, '[REDACTED]');
    assert.equal(redacted.safe_note, 'ok');

    // Production ledger-clear policy guard
    const prodBlocked = evaluateLedgerClearPolicy({
      isProduction: true,
      allowLedgerClearFlag: false,
      isIsolatedTestLedger: false,
      isAuthenticatedAdmin: true,
    });
    assert.equal(prodBlocked.allowed, false);
    assert.equal(prodBlocked.status, 403);
    assert.equal(prodBlocked.code, 'LEDGER_CLEAR_DISABLED');

    const prodOverrideBlocked = evaluateLedgerClearPolicy({
      isProduction: true,
      allowLedgerClearFlag: true,
      isIsolatedTestLedger: true,
      isAuthenticatedAdmin: true,
    });
    assert.equal(prodOverrideBlocked.allowed, false);
    assert.equal(prodOverrideBlocked.status, 403);
    assert.equal(prodOverrideBlocked.code, 'LEDGER_CLEAR_DISABLED');

    console.log('  [PASS] Storage rollback, schema v0->v2 migration, PostgreSQL SQL/tx adapter, log redaction & prod ledger guard verified');

    // 11. Real Audit Ledger & Real Product DB Untouched
    const realLedgerAfter = await (await fetch(`${baseUrl}/api/ledger`)).json();
    assert.equal(realLedgerAfter.entries.length, realLedgerBefore.entries.length);
    assert.equal(realLedgerAfter.verification.head_hash, realLedgerBefore.verification.head_hash);
    console.log('  [PASS] Real production/user audit ledger remained 100% untouched');
  } finally {
    fs.rmSync(isolatedLedgerPath, { force: true });
    fs.rmSync(isolatedUsagePath, { force: true });
    fs.rmSync(isolatedProductDbPath, { force: true });
  }
}

await runPhase6HardeningTests();
