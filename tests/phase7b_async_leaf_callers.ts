import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Request, Response } from 'express';
import type { ContractRecord, StorageHealthReport } from '../src/types/streamsplit.ts';
import { executeWithIdempotency } from '../server/idempotency.ts';
import { runWithLedgerFile } from '../server/ledgerStore.ts';
import {
  CURRENT_SCHEMA_VERSION,
  getOrgScopedContracts,
  readProductDbAsync,
  runWithProductDbFile,
  setStorageAdapterForTesting,
  transactProductDb,
  type ProductDatabaseSchema,
  type StorageAdapter,
  type TransactOptions,
} from '../server/productStore.ts';
import { seedSandboxContractsForOrg } from '../server/sandboxSeeder.ts';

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

function makeSampleContract(id: string, orgId: string, code: string): ContractRecord {
  const now = new Date().toISOString();
  return {
    id,
    org_id: orgId,
    contract_code: code,
    title: `Contract ${code}`,
    counterparty: 'Test Partner',
    contract_type: 'saas_partnership',
    currency: 'USD',
    status: 'APPROVED',
    created_by: 'USR-TEST-1',
    created_by_email: 'tester@example.com',
    created_at: now,
    updated_at: now,
    submitted_for_review_at: now,
    submitted_by: 'tester@example.com',
    approved_at: now,
    approved_by: 'tester@example.com',
    rejected_at: null,
    rejected_by: null,
    rejection_reason: null,
    last_error: null,
    current_version_number: 1,
    versions: [],
  };
}

interface MockAsyncAdapterControls {
  adapter: StorageAdapter;
  getState: () => ProductDatabaseSchema;
  readStateAsyncCalls: () => number;
  getOrgContractsCalls: () => string[];
  transactCalls: () => number;
  callbackInvocations: () => number;
  callbackReturnedPromiseCount: () => number;
}

/**
 * Simulates an async-only adapter (like PostgresStorageAdapter) where synchronous
 * readState() and mutateSync() throw unconditionally.
 */
function createAsyncOnlyMockAdapter(options?: {
  initialState?: ProductDatabaseSchema;
  simulateSingleRetryOnTransact?: boolean;
  onBeforeEachTransactAttempt?: (attempt: number) => void;
}): MockAsyncAdapterControls {
  let state = cloneState(options?.initialState || createEmptyDb());
  let readAsyncCount = 0;
  const orgContractCalls: string[] = [];
  let transactCount = 0;
  let callbackCount = 0;
  let promiseReturnCount = 0;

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
        details: 'Mock async-only adapter',
      };
    },
    readState(): ProductDatabaseSchema {
      throw new Error('Synchronous readState() is unsupported on async-only adapter.');
    },
    async readStateAsync(): Promise<ProductDatabaseSchema> {
      readAsyncCount += 1;
      return cloneState(state);
    },
    mutateSync<T>(): T {
      throw new Error('Synchronous mutateSync() is unsupported on async-only adapter.');
    },
    async transact<T>(
      mutator: (db: ProductDatabaseSchema) => T | Promise<T>,
      _opts?: TransactOptions
    ): Promise<T> {
      transactCount += 1;
      const totalAttempts = options?.simulateSingleRetryOnTransact ? 2 : 1;
      let finalResult!: T;

      for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
        options?.onBeforeEachTransactAttempt?.(attempt);
        const workingCopy = cloneState(state);
        callbackCount += 1;
        const maybePromise = mutator(workingCopy);
        if (maybePromise && typeof (maybePromise as Promise<unknown>).then === 'function') {
          promiseReturnCount += 1;
        }
        const resolved = await maybePromise;
        if (attempt === totalAttempts) {
          state = workingCopy;
          finalResult = resolved;
        }
      }

      return finalResult;
    },
    async getOrgContracts(orgId: string): Promise<ContractRecord[]> {
      orgContractCalls.push(orgId);
      return cloneState(state.contracts.filter((c) => c.org_id === orgId));
    },
    async getOrgContract(orgId: string, contractId: string): Promise<ContractRecord | null> {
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
    readStateAsyncCalls: () => readAsyncCount,
    getOrgContractsCalls: () => [...orgContractCalls],
    transactCalls: () => transactCount,
    callbackInvocations: () => callbackCount,
    callbackReturnedPromiseCount: () => promiseReturnCount,
  };
}

function makeMockReqRes(idempotencyKey?: string): {
  req: Request;
  res: Response;
  captured: { statusCode: number; body: unknown; headers: Record<string, string> };
} {
  const headersMap: Record<string, string> = {};
  if (idempotencyKey) {
    headersMap['idempotency-key'] = idempotencyKey;
  }

  const req = {
    body: {},
    header(name: string): string | undefined {
      return headersMap[name.toLowerCase()];
    },
  } as unknown as Request;

  const captured: { statusCode: number; body: unknown; headers: Record<string, string> } = {
    statusCode: 200,
    body: null,
    headers: {},
  };

  const res = {
    setHeader(name: string, value: string) {
      captured.headers[name.toLowerCase()] = String(value);
      return res;
    },
    status(code: number) {
      captured.statusCode = code;
      return res;
    },
    json(payload: unknown) {
      captured.body = payload;
      return res;
    },
  } as unknown as Response;

  return { req, res, captured };
}

async function main(): Promise<void> {
  console.log('\nPhase 7B.2c1 — Storage Facade Helpers & Async Leaf Callers Verification\n');

  const prodDbPath = path.resolve(process.cwd(), 'data', 'streamsplit_product_db.json');
  const prodLedgerPath = path.resolve(process.cwd(), 'data', 'audit_ledger.json');
  const prodDbHashBefore = sha256File(prodDbPath);
  const prodLedgerHashBefore = sha256File(prodLedgerPath);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'streamsplit-7b2c1-'));

  try {
    // 1. readProductDbAsync() delegates to active adapter readStateAsync()
    await runCheck('1. readProductDbAsync() delegates to active adapter', async () => {
      const seeded = createEmptyDb();
      seeded.contracts.push(makeSampleContract('CTR-ALPHA-1', 'ORG-ALPHA', 'SS-ALPHA-001'));
      const mock = createAsyncOnlyMockAdapter({ initialState: seeded });
      setStorageAdapterForTesting(mock.adapter);
      try {
        const state = await readProductDbAsync();
        assert.equal(mock.readStateAsyncCalls(), 1, 'Expected exactly 1 readStateAsync() call');
        assert.equal(state.schema_version, CURRENT_SCHEMA_VERSION);
        assert.equal(state.contracts.length, 1);
        assert.equal(state.contracts[0].id, 'CTR-ALPHA-1');
        return 'delegated to readStateAsync() without calling sync readState()';
      } finally {
        setStorageAdapterForTesting(null);
      }
    });

    // 2. getOrgScopedContracts() delegates with exact orgId
    await runCheck('2. getOrgScopedContracts() delegates with correct orgId', async () => {
      const seeded = createEmptyDb();
      seeded.contracts.push(
        makeSampleContract('CTR-A1', 'ORG-A', 'SS-A-001'),
        makeSampleContract('CTR-B1', 'ORG-B', 'SS-B-001'),
        makeSampleContract('CTR-A2', 'ORG-A', 'SS-A-002')
      );
      const mock = createAsyncOnlyMockAdapter({ initialState: seeded });
      setStorageAdapterForTesting(mock.adapter);
      try {
        const orgAContracts = await getOrgScopedContracts('ORG-A');
        assert.deepEqual(mock.getOrgContractsCalls(), ['ORG-A']);
        assert.equal(orgAContracts.length, 2);
        assert.ok(orgAContracts.every((c) => c.org_id === 'ORG-A'));
        return 'delegated getOrgContracts("ORG-A") and returned 2 tenant-scoped contracts';
      } finally {
        setStorageAdapterForTesting(null);
      }
    });

    // 3 & 4. executeWithIdempotency() works when sync readState() throws + first execution & replay
    await runCheck('3 & 4. executeWithIdempotency() async-only first execution and replay', async () => {
      const mock = createAsyncOnlyMockAdapter();
      setStorageAdapterForTesting(mock.adapter);
      try {
        let handlerExecutions = 0;
        const payload = { contractId: 'CTR-001', gross_revenue: '12500.00', period: '2026-11' };

        // First execution
        const first = makeMockReqRes('IDEM-KEY-0001');
        await executeWithIdempotency({
          req: first.req,
          res: first.res,
          orgId: 'ORG-FIN-1',
          operation: 'calculate_payout',
          requestPayload: payload,
          handler: async () => {
            handlerExecutions += 1;
            return {
              statusCode: 201,
              body: { calculationId: 'CALC-001', total: '12500.00' },
            };
          },
        });

        assert.equal(handlerExecutions, 1);
        assert.equal(first.captured.statusCode, 201);
        assert.equal(first.captured.headers['idempotent-replayed'], 'false');
        assert.deepEqual(first.captured.body, { calculationId: 'CALC-001', total: '12500.00' });
        assert.equal(mock.readStateAsyncCalls(), 1);
        assert.equal(mock.transactCalls(), 1);
        assert.equal(mock.getState().idempotency_records.length, 1);

        // Replay with identical key and canonical payload (different key order)
        const replay = makeMockReqRes('IDEM-KEY-0001');
        await executeWithIdempotency({
          req: replay.req,
          res: replay.res,
          orgId: 'ORG-FIN-1',
          operation: 'calculate_payout',
          requestPayload: { period: '2026-11', gross_revenue: '12500.00', contractId: 'CTR-001' },
          handler: async () => {
            handlerExecutions += 1;
            return { statusCode: 201, body: { calculationId: 'SHOULD-NOT-RUN' } };
          },
        });

        assert.equal(handlerExecutions, 1, 'Handler must not re-run on replay');
        assert.equal(replay.captured.statusCode, 201);
        assert.equal(replay.captured.headers['idempotent-replayed'], 'true');
        assert.deepEqual(replay.captured.body, { calculationId: 'CALC-001', total: '12500.00' });
        assert.equal(mock.readStateAsyncCalls(), 2);
        assert.equal(mock.transactCalls(), 1, 'Replay must not write a duplicate idempotency record');
        return 'first call persisted via transact(), replay served cached 201 without sync readState()';
      } finally {
        setStorageAdapterForTesting(null);
      }
    });

    // 5. Reusing an idempotency key with a different payload returns 409 conflict
    await runCheck('5. executeWithIdempotency() rejects reused key with different payload', async () => {
      const mock = createAsyncOnlyMockAdapter();
      setStorageAdapterForTesting(mock.adapter);
      try {
        let handlerExecutions = 0;

        const first = makeMockReqRes('IDEM-KEY-CONFLICT');
        await executeWithIdempotency({
          req: first.req,
          res: first.res,
          orgId: 'ORG-FIN-1',
          operation: 'calculate_payout',
          requestPayload: { gross_revenue: '10000.00' },
          handler: async () => {
            handlerExecutions += 1;
            return { statusCode: 200, body: { ok: true } };
          },
        });
        assert.equal(handlerExecutions, 1);

        const conflict = makeMockReqRes('IDEM-KEY-CONFLICT');
        await executeWithIdempotency({
          req: conflict.req,
          res: conflict.res,
          orgId: 'ORG-FIN-1',
          operation: 'calculate_payout',
          requestPayload: { gross_revenue: '99999.00' },
          handler: async () => {
            handlerExecutions += 1;
            return { statusCode: 200, body: { ok: false } };
          },
        });

        assert.equal(handlerExecutions, 1, 'Conflicting payload must not execute handler');
        assert.equal(conflict.captured.statusCode, 409);
        assert.equal((conflict.captured.body as { code?: string }).code, 'IDEMPOTENCY_KEY_MISMATCH');
        assert.equal(mock.getState().idempotency_records.length, 1);
        return 'returned 409 IDEMPOTENCY_KEY_MISMATCH without invoking handler';
      } finally {
        setStorageAdapterForTesting(null);
      }
    });

    // 6. seedSandboxContractsForOrg() succeeds when sync mutateSync() throws
    await runCheck('6. seedSandboxContractsForOrg() works when sync mutateSync() throws', async () => {
      const isolatedLedger = path.join(tmpDir, 'ledger-mock.json');
      const mock = createAsyncOnlyMockAdapter();
      setStorageAdapterForTesting(mock.adapter);
      try {
        const result = await runWithLedgerFile(isolatedLedger, () =>
          seedSandboxContractsForOrg({
            orgId: 'ORG-SANDBOX-ASYNC',
            actorUserId: 'USR-ADMIN-1',
            actorEmail: 'admin@sandbox.test',
            actorRole: 'ADMIN',
          })
        );

        assert.deepEqual(result, { contractsCreated: 2, calculationsCreated: 1 });
        assert.equal(mock.transactCalls(), 1);
        const finalState = mock.getState();
        assert.equal(finalState.contracts.length, 2);
        assert.ok(finalState.contracts.every((c) => c.org_id === 'ORG-SANDBOX-ASYNC'));
        assert.equal(finalState.calculations.length, 1);
        assert.equal(finalState.calculations[0].org_id, 'ORG-SANDBOX-ASYNC');
        assert.equal(finalState.activity_events.length, 1);
        assert.equal(finalState.activity_events[0].event_type, 'SANDBOX_SEEDED');
        return 'seeded 2 contracts, 1 Python Decimal calculation, and 1 activity event via transact()';
      } finally {
        setStorageAdapterForTesting(null);
      }
    });

    // 7. Sandbox transaction callback remains strictly in-memory & retry-safe (no external side effects)
    await runCheck('7. Sandbox transaction callback is pure and free of external side effects', async () => {
      const isolatedLedger = path.join(tmpDir, 'ledger-retry-check.json');
      const ledgerCountsBeforeAttempt: number[] = [];

      const mock = createAsyncOnlyMockAdapter({
        simulateSingleRetryOnTransact: true,
        onBeforeEachTransactAttempt: () => {
          const entries = fs.existsSync(isolatedLedger)
            ? (JSON.parse(fs.readFileSync(isolatedLedger, 'utf-8')) as unknown[])
            : [];
          ledgerCountsBeforeAttempt.push(entries.length);
        },
      });

      setStorageAdapterForTesting(mock.adapter);
      try {
        const result = await runWithLedgerFile(isolatedLedger, () =>
          seedSandboxContractsForOrg({
            orgId: 'ORG-SANDBOX-RETRY',
            actorUserId: 'USR-ADMIN-2',
            actorEmail: 'retry@sandbox.test',
            actorRole: 'ADMIN',
          })
        );

        assert.deepEqual(result, { contractsCreated: 2, calculationsCreated: 1 });
        assert.equal(mock.callbackInvocations(), 2, 'Expected simulated 2-attempt transaction retry');
        assert.equal(
          mock.callbackReturnedPromiseCount(),
          0,
          'Transaction callback must be synchronous in-memory mutation (no async I/O inside callback)'
        );

        // Ledger entry must have been written ONCE before transact() started, and NEVER inside callback retries
        assert.deepEqual(ledgerCountsBeforeAttempt, [1, 1]);
        const finalLedgerEntries = JSON.parse(fs.readFileSync(isolatedLedger, 'utf-8')) as unknown[];
        assert.equal(finalLedgerEntries.length, 1, 'Retry must not duplicate ledger entries');

        const finalState = mock.getState();
        assert.equal(finalState.contracts.length, 2);
        assert.equal(finalState.calculations.length, 1);
        assert.equal(finalState.activity_events.length, 1);
        return 'simulated retry ran callback twice synchronously with 0 extra ledger writes and exact final counts';
      } finally {
        setStorageAdapterForTesting(null);
      }
    });

    // 8. JSON adapter regression check (isolated temp files)
    await runCheck('8. JSON adapter regression behaviour remains unchanged', async () => {
      setStorageAdapterForTesting(null); // Use default json_file adapter
      const isolatedProductDb = path.join(tmpDir, 'product-db-json.json');
      const isolatedLedger = path.join(tmpDir, 'ledger-json.json');

      await runWithProductDbFile(isolatedProductDb, () =>
        runWithLedgerFile(isolatedLedger, async () => {
          const seedResult = await seedSandboxContractsForOrg({
            orgId: 'ORG-JSON-1',
            actorUserId: 'USR-JSON-1',
            actorEmail: 'json@sandbox.test',
            actorRole: 'ADMIN',
          });
          assert.deepEqual(seedResult, { contractsCreated: 2, calculationsCreated: 1 });

          // Add a second org contract via transactProductDb to test org scoping
          await transactProductDb((db) => {
            db.contracts.push(makeSampleContract('CTR-JSON-OTHER', 'ORG-JSON-2', 'SS-OTHER-001'));
          });

          const fullDb = await readProductDbAsync();
          assert.equal(fullDb.contracts.length, 3);
          assert.equal(fullDb.calculations.length, 1);

          const org1Contracts = await getOrgScopedContracts('ORG-JSON-1');
          assert.equal(org1Contracts.length, 2);
          assert.ok(org1Contracts.every((c) => c.org_id === 'ORG-JSON-1'));

          // Verify idempotency first-run + replay on JSON adapter
          let calls = 0;
          const r1 = makeMockReqRes('JSON-IDEM-001');
          await executeWithIdempotency({
            req: r1.req,
            res: r1.res,
            orgId: 'ORG-JSON-1',
            operation: 'test_op',
            requestPayload: { amount: '500.00' },
            handler: async () => {
              calls += 1;
              return { statusCode: 200, body: { saved: true } };
            },
          });
          const r2 = makeMockReqRes('JSON-IDEM-001');
          await executeWithIdempotency({
            req: r2.req,
            res: r2.res,
            orgId: 'ORG-JSON-1',
            operation: 'test_op',
            requestPayload: { amount: '500.00' },
            handler: async () => {
              calls += 1;
              return { statusCode: 200, body: { saved: false } };
            },
          });

          assert.equal(calls, 1);
          assert.equal(r1.captured.headers['idempotent-replayed'], 'false');
          assert.equal(r2.captured.headers['idempotent-replayed'], 'true');
          assert.deepEqual(r2.captured.body, { saved: true });
        })
      );

      return 'JSON adapter readProductDbAsync, getOrgScopedContracts, idempotency, and sandbox seeding all passed';
    });

    // Integrity check: verify production data files were completely untouched
    await runCheck('9. Production data files untouched', () => {
      assert.equal(sha256File(prodDbPath), prodDbHashBefore, 'data/streamsplit_product_db.json changed');
      assert.equal(sha256File(prodLedgerPath), prodLedgerHashBefore, 'data/audit_ledger.json changed');
      return 'production product DB and audit ledger hashes unchanged';
    });
  } finally {
    setStorageAdapterForTesting(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const passed = results.filter((r) => r.passed).length;
  const failed = results.length - passed;
  console.log(`\nSummary: ${passed}/${results.length} checks passed.`);
  if (failed > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
