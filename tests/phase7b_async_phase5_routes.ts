import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import type {
  ContractRecord,
  PersistedWebhookAuditRecord,
  StorageHealthReport,
  WebhookPayload,
} from '../src/types/streamsplit.ts';
import { createSessionToken, hashPassword } from '../server/authService.ts';
import { runWithLedgerFile } from '../server/ledgerStore.ts';
import { registerPhase5Routes } from '../server/phase5Routes.ts';
import {
  CURRENT_SCHEMA_VERSION,
  setStorageAdapterForTesting,
  type ProductDatabaseSchema,
  type StorageAdapter,
  type TransactOptions,
} from '../server/productStore.ts';
import { computeCanonicalHash } from '../server/idempotency.ts';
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

interface AsyncPhase5AdapterControls {
  adapter: StorageAdapter;
  getState: () => ProductDatabaseSchema;
  mutateDirect: (fn: (db: ProductDatabaseSchema) => void) => void;
  resetTelemetry: () => void;
  getReadStateAsyncCalls: () => number;
  getOrgContractsCalls: () => Array<{ orgId: string }>;
  getOrgContractCalls: () => Array<{ orgId: string; contractId: string }>;
  getTransactCalls: () => number;
  setFailReadOnCallNumber: (callNum: number | null, err?: Error | null) => void;
  setFailGetOrgContracts: (err: Error | null) => void;
  setFailGetOrgContract: (err: Error | null) => void;
}

/**
 * Serialized async-only StorageAdapter mock where synchronous readState() and
 * mutateSync() ALWAYS throw (matching PostgresStorageAdapter constraints).
 */
function createAsyncOnlyPhase5Adapter(initial?: ProductDatabaseSchema): AsyncPhase5AdapterControls {
  let state = cloneState(initial || createEmptyDb());
  let readStateAsyncCalls = 0;
  let orgContractsCalls: Array<{ orgId: string }> = [];
  let orgContractCalls: Array<{ orgId: string; contractId: string }> = [];
  let transactCalls = 0;
  let failReadOnCallNumber: number | null = null;
  let failReadErr: Error | null = null;
  let failGetOrgContracts: Error | null = null;
  let failGetOrgContract: Error | null = null;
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
        details: 'Mock async-only PostgreSQL adapter for Phase 7B.2c3 tests',
      };
    },
    readState(): ProductDatabaseSchema {
      throw new Error('SYNC_FORBIDDEN: readState() must not be called by migrated Phase 5 routes.');
    },
    async readStateAsync(): Promise<ProductDatabaseSchema> {
      readStateAsyncCalls += 1;
      await Promise.resolve();
      if (failReadOnCallNumber !== null && readStateAsyncCalls === failReadOnCallNumber) {
        throw failReadErr || new Error('Simulated async readStateAsync failure');
      }
      return cloneState(state);
    },
    mutateSync<T>(): T {
      throw new Error('SYNC_FORBIDDEN: mutateSync() must not be called by migrated Phase 5 routes.');
    },
    async transact<T>(
      mutator: (db: ProductDatabaseSchema) => T | Promise<T>,
      _options?: TransactOptions
    ): Promise<T> {
      const runTx = async (): Promise<T> => {
        transactCalls += 1;
        await Promise.resolve();
        const working = cloneState(state);
        const result = await mutator(working);
        state = working;
        return result;
      };
      const next = txQueue.then(runTx, runTx);
      txQueue = next.then(
        () => undefined,
        () => undefined
      );
      return next;
    },
    async getOrgContracts(orgId: string): Promise<ContractRecord[]> {
      orgContractsCalls.push({ orgId });
      await Promise.resolve();
      if (failGetOrgContracts) throw failGetOrgContracts;
      return cloneState(state.contracts.filter((c) => c.org_id === orgId));
    },
    async getOrgContract(orgId: string, contractId: string): Promise<ContractRecord | null> {
      orgContractCalls.push({ orgId, contractId });
      await Promise.resolve();
      if (failGetOrgContract) throw failGetOrgContract;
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
    resetTelemetry: () => {
      readStateAsyncCalls = 0;
      orgContractsCalls = [];
      orgContractCalls = [];
      transactCalls = 0;
    },
    getReadStateAsyncCalls: () => readStateAsyncCalls,
    getOrgContractsCalls: () => [...orgContractsCalls],
    getOrgContractCalls: () => [...orgContractCalls],
    getTransactCalls: () => transactCalls,
    setFailReadOnCallNumber: (callNum, err = null) => {
      failReadOnCallNumber = callNum;
      failReadErr = err;
    },
    setFailGetOrgContracts: (err) => {
      failGetOrgContracts = err;
    },
    setFailGetOrgContract: (err) => {
      failGetOrgContract = err;
    },
  };
}

async function httpRequest(
  baseUrl: string,
  method: string,
  routePath: string,
  options?: {
    body?: unknown;
    headers?: Record<string, string>;
  }
): Promise<{
  status: number;
  json: any;
  text: string;
  buffer: Buffer;
  headers: Headers;
}> {
  const headers: Record<string, string> = { ...(options?.headers || {}) };
  let body: string | undefined;
  if (options?.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  const response = await fetch(`${baseUrl}${routePath}`, {
    method,
    headers,
    body,
  });
  const arrayBuf = await response.arrayBuffer();
  const buffer = Buffer.from(arrayBuf);
  const text = buffer.toString('utf-8');
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, json, text, buffer, headers: response.headers };
}

async function main(): Promise<void> {
  console.log('\nStreamSplit AI — Phase 7B.2c3 Async Phase 5 Organisation & Contract Routes Verification\n');

  const prodDbPath = path.resolve(process.cwd(), 'data', 'streamsplit_product_db.json');
  const prodLedgerPath = path.resolve(process.cwd(), 'data', 'audit_ledger.json');
  const prodDbHashBefore = sha256File(prodDbPath);
  const prodLedgerHashBefore = sha256File(prodLedgerPath);

  const tmpLedgerPath = path.join(
    os.tmpdir(),
    `streamsplit-phase7b2c3-ledger-${crypto.randomBytes(6).toString('hex')}.json`
  );

  const unhandledRejections: unknown[] = [];
  const onUnhandledRejection = (reason: unknown) => {
    unhandledRejections.push(reason);
  };
  process.on('unhandledRejection', onUnhandledRejection);

  const controls = createAsyncOnlyPhase5Adapter();
  setStorageAdapterForTesting(controls.adapter);

  const capturedExpressErrors: Array<{ path: string; message: string }> = [];
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use((_req, _res, next) => {
    runWithLedgerFile(tmpLedgerPath, () => next());
  });
  registerPhase5Routes(app);
  app.use((err: Error, req: Request, res: Response, _next: NextFunction) => {
    capturedExpressErrors.push({ path: req.path, message: err.message });
    if (!res.headersSent) {
      res.status(500).json({ error: err.message, code: 'TEST_EXPRESS_ERROR' });
    }
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string', 'Server failed to bind ephemeral port.');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const now = new Date().toISOString();
    const passA = hashPassword('StrongPass!123');
    const passB = hashPassword('StrongPass!456');
    const userA = {
      id: 'USR-A',
      email: 'alice@org-a.example',
      name: 'Alice Finance',
      password_hash: passA.hash,
      password_salt: passA.salt,
      created_at: now,
      account_status: 'ACTIVE' as const,
      auth_providers: ['local_legacy' as const],
    };
    const userB = {
      id: 'USR-B',
      email: 'bob@org-b.example',
      name: 'Bob OtherOrg',
      password_hash: passB.hash,
      password_salt: passB.salt,
      created_at: now,
      account_status: 'ACTIVE' as const,
      auth_providers: ['local_legacy' as const],
    };
    const orgA = {
      id: 'ORG-A',
      name: 'Org Alpha Media',
      slug: 'org-alpha-media',
      org_type: 'studio' as const,
      is_sandbox: true,
      created_at: now,
      created_by: userA.id,
    };
    const orgB = {
      id: 'ORG-B',
      name: 'Org Beta Studios',
      slug: 'org-beta-studios',
      org_type: 'studio' as const,
      is_sandbox: true,
      created_at: now,
      created_by: userB.id,
    };

    controls.mutateDirect((db) => {
      db.users.push(userA, userB);
      db.organisations.push(orgA, orgB);
      db.memberships.push(
        {
          id: 'MEM-A',
          org_id: orgA.id,
          user_id: userA.id,
          user_email: userA.email,
          user_name: userA.name,
          role: 'ADMIN',
          membership_status: 'ACTIVE',
          invited_by: userA.id,
          joined_at: now,
        },
        {
          id: 'MEM-B',
          org_id: orgB.id,
          user_id: userB.id,
          user_email: userB.email,
          user_name: userB.name,
          role: 'ADMIN',
          membership_status: 'ACTIVE',
          invited_by: userB.id,
          joined_at: now,
        }
      );
    });

    const tokenA = createSessionToken(userA);
    const tokenB = createSessionToken(userB);

    const headersA = {
      Authorization: `Bearer ${tokenA}`,
      'x-streamsplit-org-id': orgA.id,
    };
    const headersB = {
      Authorization: `Bearer ${tokenB}`,
      'x-streamsplit-org-id': orgB.id,
    };

    // Seed isolated sandbox contracts for both orgA and orgB on the async-only adapter
    await runWithLedgerFile(tmpLedgerPath, async () => {
      await seedSandboxContractsForOrg({
        orgId: orgA.id,
        actorUserId: userA.id,
        actorEmail: userA.email,
        actorRole: 'ADMIN',
      });
      await seedSandboxContractsForOrg({
        orgId: orgB.id,
        actorUserId: userB.id,
        actorEmail: userB.email,
        actorRole: 'ADMIN',
      });
    });

    const seededState = controls.getState();
    const orgAContracts = seededState.contracts.filter((c) => c.org_id === orgA.id);
    const orgBContracts = seededState.contracts.filter((c) => c.org_id === orgB.id);
    const saasContractA = orgAContracts.find((c) => c.versions.length >= 2);
    const reviewContractA = orgAContracts.find((c) => c.status === 'NEEDS_REVIEW');
    const saasContractB = orgBContracts.find((c) => c.versions.length >= 2);
    const seededCalcA = seededState.calculations.find((c) => c.org_id === orgA.id);
    const seededCalcB = seededState.calculations.find((c) => c.org_id === orgB.id);

    assert(saasContractA, 'Expected Org A multi-version SaaS contract.');
    assert(reviewContractA, 'Expected Org A NEEDS_REVIEW contract.');
    assert(saasContractB, 'Expected Org B multi-version SaaS contract.');
    assert(seededCalcA, 'Expected Org A seeded calculation.');
    assert(seededCalcB, 'Expected Org B seeded calculation.');

    // 1. POST /api/orgs & GET /api/orgs/:orgId/members
    await runCheck('POST /api/orgs and GET /api/orgs/:orgId/members work on async-only adapter', async () => {
      controls.resetTelemetry();
      const createRes = await httpRequest(baseUrl, 'POST', '/api/orgs', {
        headers: { Authorization: `Bearer ${tokenA}` },
        body: { name: 'Gamma Publishing Co' },
      });
      assert.equal(createRes.status, 201, `Expected 201, got ${createRes.status}: ${createRes.text}`);
      assert.equal(createRes.json.organisation.name, 'Gamma Publishing Co');
      assert(Array.isArray(createRes.json.memberships), 'Expected enriched memberships array.');
      assert(
        createRes.json.memberships.some((m: any) => m.org_id === createRes.json.organisation.id),
        'Expected newly created org in enriched memberships.'
      );

      const newOrgId = createRes.json.organisation.id as string;
      const membersRes = await httpRequest(baseUrl, 'GET', `/api/orgs/${newOrgId}/members`, {
        headers: {
          Authorization: `Bearer ${tokenA}`,
          'x-streamsplit-org-id': newOrgId,
        },
      });
      assert.equal(membersRes.status, 200, `Expected 200, got ${membersRes.status}: ${membersRes.text}`);
      assert.equal(membersRes.json.members.length, 1);
      assert.equal(membersRes.json.members[0].user_id, userA.id);
      assert.equal(membersRes.json.members[0].role, 'ADMIN');

      // Cross-tenant access to Org B members by User A must fail 403
      const forbiddenMembers = await httpRequest(baseUrl, 'GET', `/api/orgs/${orgB.id}/members`, {
        headers: {
          Authorization: `Bearer ${tokenA}`,
          'x-streamsplit-org-id': orgB.id,
        },
      });
      assert.equal(forbiddenMembers.status, 403);
      return `POST /api/orgs -> 201, GET /members -> 200 (1 member), cross-org -> 403`;
    });

    // 2. GET /api/v1/dashboard & GET /api/v1/activity
    await runCheck('GET /api/v1/dashboard and GET /api/v1/activity return org-scoped data asynchronously', async () => {
      controls.resetTelemetry();
      const dashRes = await httpRequest(baseUrl, 'GET', '/api/v1/dashboard', { headers: headersA });
      assert.equal(dashRes.status, 200);
      assert.equal(dashRes.json.org.id, orgA.id);
      assert.equal(dashRes.json.contracts_total, orgAContracts.length);
      assert(
        dashRes.json.recent_contracts.every((c: any) => c.org_id === orgA.id),
        'Dashboard leaked contracts from another org.'
      );

      const actRes = await httpRequest(baseUrl, 'GET', '/api/v1/activity', { headers: headersA });
      assert.equal(actRes.status, 200);
      assert(Array.isArray(actRes.json.events) && actRes.json.events.length > 0);
      assert(
        actRes.json.events.every((e: any) => e.org_id === orgA.id),
        'Activity feed leaked events from another org.'
      );
      return `dashboard contracts=${dashRes.json.contracts_total}, activity events=${actRes.json.events.length}`;
    });

    // 3. GET /api/v1/contracts uses getOrgContracts(orgId) (NOT handler-level full-state read)
    await runCheck('GET /api/v1/contracts uses tenant-scoped getOrgContracts(orgId) without handler full-state read', async () => {
      controls.resetTelemetry();
      const listRes = await httpRequest(baseUrl, 'GET', '/api/v1/contracts?status=ALL&type=ALL', {
        headers: headersA,
      });
      assert.equal(listRes.status, 200);
      assert.equal(listRes.json.contracts.length, orgAContracts.length);
      assert(listRes.json.contracts.every((c: any) => c.org_id === orgA.id));

      // Verify tenant-scoped read was used and handler did not do a second readStateAsync
      assert.equal(controls.getOrgContractsCalls().length, 1, 'Expected exactly 1 getOrgContracts call.');
      assert.equal(controls.getOrgContractsCalls()[0].orgId, orgA.id);
      assert.equal(
        controls.getReadStateAsyncCalls(),
        1,
        'Expected only 1 readStateAsync call (from requireOrgRole), 0 from route handler.'
      );

      // Search & status filtering preserved
      const filteredRes = await httpRequest(
        baseUrl,
        'GET',
        `/api/v1/contracts?status=NEEDS_REVIEW&search=${encodeURIComponent(reviewContractA.contract_code)}`,
        { headers: headersA }
      );
      assert.equal(filteredRes.status, 200);
      assert.equal(filteredRes.json.contracts.length, 1);
      assert.equal(filteredRes.json.contracts[0].id, reviewContractA.id);
      return `getOrgContracts(${orgA.id}) called once, handler readStateAsync=0, filters verified`;
    });

    // 4. GET /api/v1/contracts/:contractId (async + cross-tenant 404)
    await runCheck('GET /api/v1/contracts/:contractId returns contract bundle and blocks cross-tenant IDs', async () => {
      const detailRes = await httpRequest(baseUrl, 'GET', `/api/v1/contracts/${saasContractA.id}`, {
        headers: headersA,
      });
      assert.equal(detailRes.status, 200);
      assert.equal(detailRes.json.contract.id, saasContractA.id);
      assert(Array.isArray(detailRes.json.calculations));
      assert(Array.isArray(detailRes.json.activity));

      // Cross-tenant contract ID must return 404
      const crossRes = await httpRequest(baseUrl, 'GET', `/api/v1/contracts/${saasContractB.id}`, {
        headers: headersA,
      });
      assert.equal(crossRes.status, 404);
      assert.equal(crossRes.json.code, 'CONTRACT_NOT_FOUND');
      return `own contract -> 200 (${detailRes.json.calculations.length} calcs), cross-org contract -> 404`;
    });

    // 5. GET /api/v1/contracts/:contractId/diff uses getOrgContract(orgId, contractId)
    await runCheck('GET /api/v1/contracts/:contractId/diff uses getOrgContract(orgId, contractId) and isolates tenants', async () => {
      controls.resetTelemetry();
      const diffRes = await httpRequest(
        baseUrl,
        'GET',
        `/api/v1/contracts/${saasContractA.id}/diff?from=1&to=2`,
        { headers: headersA }
      );
      assert.equal(diffRes.status, 200);
      assert.equal(diffRes.json.diff.from_version, 1);
      assert.equal(diffRes.json.diff.to_version, 2);
      assert.equal(controls.getOrgContractCalls().length, 1);
      assert.deepEqual(controls.getOrgContractCalls()[0], {
        orgId: orgA.id,
        contractId: saasContractA.id,
      });
      assert.equal(
        controls.getReadStateAsyncCalls(),
        1,
        'Expected only 1 readStateAsync call (from requireOrgRole), 0 from diff handler.'
      );

      // Cross-tenant diff must return 404
      const crossDiff = await httpRequest(
        baseUrl,
        'GET',
        `/api/v1/contracts/${saasContractB.id}/diff?from=1&to=2`,
        { headers: headersA }
      );
      assert.equal(crossDiff.status, 404);
      return `getOrgContract(${orgA.id}, ${saasContractA.id}) -> v1->v2 diff, cross-org -> 404`;
    });

    // 6. POST /api/v1/contracts/:contractId/approve uses getOrgContract(orgId, contractId)
    await runCheck('POST /api/v1/contracts/:contractId/approve uses getOrgContract and locks rules atomically', async () => {
      controls.resetTelemetry();
      const approveRes = await httpRequest(
        baseUrl,
        'POST',
        `/api/v1/contracts/${reviewContractA.id}/approve`,
        {
          headers: {
            ...headersA,
            'Idempotency-Key': 'phase7b2c3-approve-1',
          },
          body: {
            resolutions: {
              threshold_basis: 'net',
              deduction_order_confirmed: true,
              rule_confirmations: {},
            },
          },
        }
      );
      assert.equal(approveRes.status, 200, `Expected 200, got ${approveRes.status}: ${approveRes.text}`);
      assert.equal(approveRes.json.contract.status, 'APPROVED');
      assert(approveRes.json.rulesGraph.approved === true);
      assert(typeof approveRes.json.rulesGraph.rules_hash === 'string' && approveRes.json.rulesGraph.rules_hash.length === 64);

      assert.equal(controls.getOrgContractCalls().length, 1);
      assert.deepEqual(controls.getOrgContractCalls()[0], {
        orgId: orgA.id,
        contractId: reviewContractA.id,
      });

      // Cross-tenant approve must 404
      const crossApprove = await httpRequest(
        baseUrl,
        'POST',
        `/api/v1/contracts/${saasContractB.id}/approve`,
        {
          headers: headersA,
          body: { resolutions: { threshold_basis: 'net', deduction_order_confirmed: true } },
        }
      );
      assert.equal(crossApprove.status, 404);
      return `approved ${reviewContractA.contract_code} via getOrgContract + transact, cross-org -> 404`;
    });

    // 7. POST /api/v1/contracts/:contractId/simulate uses getOrgContract(orgId, contractId)
    await runCheck('POST /api/v1/contracts/:contractId/simulate uses getOrgContract and runs Python Decimal math', async () => {
      controls.resetTelemetry();
      const simRes = await httpRequest(
        baseUrl,
        'POST',
        `/api/v1/contracts/${saasContractA.id}/simulate`,
        {
          headers: headersA,
          body: {
            inputs: {
              gross_revenue: '25000.00',
              refunds: '0.00',
              chargebacks: '0.00',
              prior_cumulative_revenue: '0.00',
              prior_recouped_amount: '0.00',
            },
            sensitivityGrossAmounts: ['10000.00', '40000.00'],
          },
        }
      );
      assert.equal(simRes.status, 200, `Expected 200, got ${simRes.status}: ${simRes.text}`);
      assert.equal(simRes.json.result.reconciliation_check.balanced, true);
      assert.equal(simRes.json.sensitivity.length, 2);

      assert.equal(controls.getOrgContractCalls().length, 1);
      assert.deepEqual(controls.getOrgContractCalls()[0], {
        orgId: orgA.id,
        contractId: saasContractA.id,
      });
      assert.equal(
        controls.getReadStateAsyncCalls(),
        1,
        'Expected only 1 readStateAsync call (from requireOrgRole), 0 from simulate handler.'
      );

      // Cross-tenant simulate must 404
      const crossSim = await httpRequest(
        baseUrl,
        'POST',
        `/api/v1/contracts/${saasContractB.id}/simulate`,
        {
          headers: headersA,
          body: { inputs: { gross_revenue: '1000.00' } },
        }
      );
      assert.equal(crossSim.status, 404);
      return `getOrgContract used, balanced=${simRes.json.result.reconciliation_check.balanced}, sensitivity=2, cross-org -> 404`;
    });

    // 8. POST /api/v1/contracts/:contractId/calculate uses getOrgContract(orgId, contractId)
    let createdCalcId = '';
    await runCheck('POST /api/v1/contracts/:contractId/calculate uses getOrgContract and persists calculation', async () => {
      controls.resetTelemetry();
      const calcRes = await httpRequest(
        baseUrl,
        'POST',
        `/api/v1/contracts/${reviewContractA.id}/calculate`,
        {
          headers: {
            ...headersA,
            'Idempotency-Key': 'phase7b2c3-calc-1',
          },
          body: {
            period_label: '2026-11',
            period_start: '2026-11-01',
            period_end: '2026-11-30',
            inputs: {
              gross_revenue: '30000.00',
              refunds: '0.00',
              chargebacks: '0.00',
              prior_cumulative_revenue: '0.00',
              prior_recouped_amount: '0.00',
            },
          },
        }
      );
      assert.equal(calcRes.status, 201, `Expected 201, got ${calcRes.status}: ${calcRes.text}`);
      assert.equal(calcRes.json.contract.status, 'PROCESSED');
      assert.equal(calcRes.json.result.reconciliation_check.balanced, true);
      createdCalcId = calcRes.json.calculation.id;

      assert.equal(controls.getOrgContractCalls().length, 1);
      assert.deepEqual(controls.getOrgContractCalls()[0], {
        orgId: orgA.id,
        contractId: reviewContractA.id,
      });

      // Cross-tenant calculate must 404
      const crossCalc = await httpRequest(
        baseUrl,
        'POST',
        `/api/v1/contracts/${saasContractB.id}/calculate`,
        {
          headers: headersA,
          body: { inputs: { gross_revenue: '1000.00' } },
        }
      );
      assert.equal(crossCalc.status, 404);
      return `calculated ${createdCalcId} via getOrgContract + transact -> PROCESSED, cross-org -> 404`;
    });

    // 9. POST /api/v1/contracts/:contractId/audit-webhook uses readProductDbAsync (duplicate replay + conflict, no external AI call)
    await runCheck('POST /api/v1/contracts/:contractId/audit-webhook reads asynchronously and enforces duplicate prevention', async () => {
      const latestSaasVer = saasContractA.versions[saasContractA.versions.length - 1];
      const rulesHash = latestSaasVer.rules_hash!;
      const webhookPayload: WebhookPayload = {
        webhook_id: 'WH-PHASE7B2C3-001',
        provider: 'stripe_connect',
        event_type: 'payout.paid',
        timestamp: now,
        currency: 'USD',
        gross_reported: '20000.00',
        fees_reported: '1000.00',
        net_reported: '19000.00',
        prior_cumulative_revenue: '0.00',
        prior_recouped_by_recipient: {},
        payouts_reported: { Creator: '10000.00', Studio_A: '9000.00', Platform_Fee: '1000.00' },
      };
      const payloadHash = computeCanonicalHash({ webhook: webhookPayload, rules_hash: rulesHash });
      const seededAudit: PersistedWebhookAuditRecord = {
        id: 'WBA-SEEDED-1',
        org_id: orgA.id,
        contract_record_id: saasContractA.id,
        contract_code: saasContractA.contract_code,
        version_number: latestSaasVer.version_number,
        webhook_id: webhookPayload.webhook_id,
        provider: webhookPayload.provider,
        payload_hash: payloadHash,
        audit: {
          audit_id: 'AUD-SEEDED-1',
          webhook_id: webhookPayload.webhook_id,
          provider: webhookPayload.provider,
          status: 'MATCHED',
          auditor_model: 'test-model',
          total_expected_payout_pool: '20000.00',
          total_reported_payout_pool: '20000.00',
          net_variance: '0.00',
          python_expected: seededCalcA.result,
          discrepancies: [],
          party_comparison: [],
          executive_summary: 'Verified exact match.',
          audited_at: now,
        },
        model_id: 'test-model',
        telemetry: {
          model_id: 'test-model',
          thinking_level: 'LOW',
          complexity_tier: 'standard',
          complexity_reasons: [],
          input_tokens: 100,
          output_tokens: 50,
          thinking_tokens: 0,
          total_tokens: 150,
          estimated_cost_usd: '0.0001',
          elapsed_ms: 10,
        },
        ledger_entry_hash: 'a'.repeat(64),
        audited_by: userA.email,
        audited_at: now,
      };
      controls.mutateDirect((db) => {
        db.webhook_audits.push(seededAudit);
      });

      // Exact duplicate payload returns 200 duplicate_webhook_prevented=true without invoking AI
      const replayRes = await httpRequest(
        baseUrl,
        'POST',
        `/api/v1/contracts/${saasContractA.id}/audit-webhook`,
        {
          headers: headersA,
          body: { webhook: webhookPayload },
        }
      );
      assert.equal(replayRes.status, 200, `Expected 200, got ${replayRes.status}: ${replayRes.text}`);
      assert.equal(replayRes.json.duplicate_webhook_prevented, true);
      assert.equal(replayRes.headers.get('idempotent-replayed'), 'true');

      // Conflicting payload with same webhook_id returns 409
      const conflictRes = await httpRequest(
        baseUrl,
        'POST',
        `/api/v1/contracts/${saasContractA.id}/audit-webhook`,
        {
          headers: headersA,
          body: { webhook: { ...webhookPayload, gross_reported: '99999.00' } },
        }
      );
      assert.equal(conflictRes.status, 409);
      assert.equal(conflictRes.json.code, 'DUPLICATE_WEBHOOK_PAYLOAD_CONFLICT');

      // Cross-tenant contract returns 404
      const crossWebhook = await httpRequest(
        baseUrl,
        'POST',
        `/api/v1/contracts/${saasContractB.id}/audit-webhook`,
        {
          headers: headersA,
          body: { webhook: webhookPayload },
        }
      );
      assert.equal(crossWebhook.status, 404);
      return `duplicate replay -> 200, conflict -> 409, cross-org -> 404 (0 AI calls)`;
    });

    // 10. GET /api/v1/reports, GET /api/v1/reports/export.csv, GET /api/v1/reports/:calcId/statement.pdf
    await runCheck('GET /api/v1/reports, export.csv, and statement.pdf work asynchronously and isolate tenants', async () => {
      const reportsRes = await httpRequest(baseUrl, 'GET', '/api/v1/reports', { headers: headersA });
      assert.equal(reportsRes.status, 200);
      assert(reportsRes.json.calculations.length >= 2);
      assert(reportsRes.json.calculations.every((c: any) => c.org_id === orgA.id));

      // CSV export for Org A
      const csvRes = await httpRequest(baseUrl, 'GET', '/api/v1/reports/export.csv', { headers: headersA });
      assert.equal(csvRes.status, 200);
      assert(csvRes.headers.get('content-type')?.includes('text/csv'));
      assert(csvRes.text.includes(createdCalcId), 'CSV missing newly calculated record.');
      assert(!csvRes.text.includes(seededCalcB.id), 'CSV leaked Org B calculation.');

      // CSV export with cross-tenant contractId must 404
      const crossCsv = await httpRequest(
        baseUrl,
        'GET',
        `/api/v1/reports/export.csv?contractId=${encodeURIComponent(saasContractB.id)}`,
        { headers: headersA }
      );
      assert.equal(crossCsv.status, 404);

      // PDF statement for Org A calculation
      const pdfRes = await httpRequest(
        baseUrl,
        'GET',
        `/api/v1/reports/${seededCalcA.id}/statement.pdf`,
        { headers: headersA }
      );
      assert.equal(pdfRes.status, 200);
      assert.equal(pdfRes.headers.get('content-type'), 'application/pdf');
      assert(pdfRes.buffer.subarray(0, 5).toString('utf-8') === '%PDF-', 'Expected valid %PDF- header.');

      // PDF statement for cross-tenant calculation must 404
      const crossPdf = await httpRequest(
        baseUrl,
        'GET',
        `/api/v1/reports/${seededCalcB.id}/statement.pdf`,
        { headers: headersA }
      );
      assert.equal(crossPdf.status, 404);

      const exportActivities = controls
        .getState()
        .activity_events.filter((e) => e.org_id === orgA.id && e.event_type === 'REPORT_EXPORTED');
      assert(exportActivities.length >= 2, 'Expected REPORT_EXPORTED activity entries for CSV and PDF.');
      return `reports=${reportsRes.json.calculations.length}, csv/pdf=200 (%PDF-), cross-org=404, activities=${exportActivities.length}`;
    });

    // 11. Express 4 async error forwarding across migrated routes (0 unhandled rejections)
    await runCheck('Express 4 async error forwarding catches rejected async reads via next(err)', async () => {
      capturedExpressErrors.length = 0;

      // A. Reject getOrgContracts on GET /api/v1/contracts
      controls.setFailGetOrgContracts(new Error('PG_SIM_LIST_FAIL'));
      const errList = await httpRequest(baseUrl, 'GET', '/api/v1/contracts', { headers: headersA });
      controls.setFailGetOrgContracts(null);
      assert.equal(errList.status, 500);
      assert.equal(errList.json.code, 'TEST_EXPRESS_ERROR');

      // B. Reject getOrgContract on GET /api/v1/contracts/:contractId/diff and POST /simulate
      controls.setFailGetOrgContract(new Error('PG_SIM_CONTRACT_FAIL'));
      const errDiff = await httpRequest(
        baseUrl,
        'GET',
        `/api/v1/contracts/${saasContractA.id}/diff?from=1&to=2`,
        { headers: headersA }
      );
      const errSim = await httpRequest(
        baseUrl,
        'POST',
        `/api/v1/contracts/${saasContractA.id}/simulate`,
        { headers: headersA, body: { inputs: { gross_revenue: '1000.00' } } }
      );
      controls.setFailGetOrgContract(null);
      assert.equal(errDiff.status, 500);
      assert.equal(errSim.status, 500);

      // C. Reject 2nd readStateAsync call (handler read after requireOrgRole succeeds on call #1)
      controls.resetTelemetry();
      controls.setFailReadOnCallNumber(2, new Error('PG_SIM_DASHBOARD_FAIL'));
      const errDash = await httpRequest(baseUrl, 'GET', '/api/v1/dashboard', { headers: headersA });
      controls.setFailReadOnCallNumber(null);
      assert.equal(errDash.status, 500);
      assert.equal(errDash.json.code, 'TEST_EXPRESS_ERROR');

      controls.resetTelemetry();
      controls.setFailReadOnCallNumber(2, new Error('PG_SIM_REPORTS_FAIL'));
      const errReports = await httpRequest(baseUrl, 'GET', '/api/v1/reports', { headers: headersA });
      controls.setFailReadOnCallNumber(null);
      assert.equal(errReports.status, 500);
      assert.equal(errReports.json.code, 'TEST_EXPRESS_ERROR');

      // D. Reject readStateAsync inside audit-webhook (call #1 = requireOrgRole, #2 = handler read when no Idempotency-Key)
      controls.resetTelemetry();
      controls.setFailReadOnCallNumber(2, new Error('PG_SIM_WEBHOOK_READ_FAIL'));
      const errWebhook = await httpRequest(
        baseUrl,
        'POST',
        `/api/v1/contracts/${saasContractA.id}/audit-webhook`,
        {
          headers: headersA,
          body: {
            webhook: {
              webhook_id: 'WH-ERR-TEST',
              provider: 'stripe',
              received_at: now,
              gross_revenue: '1000.00',
              currency: 'USD',
              reported_payouts: {},
            },
          },
        }
      );
      controls.setFailReadOnCallNumber(null);
      assert.equal(errWebhook.status, 500, `Expected 500 from Express error middleware, got ${errWebhook.status}: ${errWebhook.text}`);
      assert.equal(errWebhook.json.code, 'TEST_EXPRESS_ERROR');

      assert.equal(unhandledRejections.length, 0, 'Detected unhandledRejection during async error tests.');
      assert(capturedExpressErrors.length >= 6, `Expected >=6 captured Express errors, got ${capturedExpressErrors.length}`);
      return `${capturedExpressErrors.length} rejected async storage reads forwarded via next(err), 0 unhandledRejections`;
    });

    // 12. Static check: zero active sync callers across server/ and server.ts
    await runCheck('Zero active readProductDb()/mutateProductDb() callers remain in server/ or server.ts', () => {
      const serverRoot = path.resolve(process.cwd(), 'server');
      const filesToScan: string[] = [path.resolve(process.cwd(), 'server.ts')];
      const walk = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(full);
          else if (entry.name.endsWith('.ts') && full !== path.join(serverRoot, 'productStore.ts')) {
            filesToScan.push(full);
          }
        }
      };
      walk(serverRoot);

      const offenders: string[] = [];
      for (const file of filesToScan) {
        const content = fs.readFileSync(file, 'utf-8');
        if (/\b(readProductDb|mutateProductDb)\b/.test(content)) {
          offenders.push(path.relative(process.cwd(), file));
        }
      }
      assert.deepEqual(offenders, [], `Found remaining sync facade references in: ${offenders.join(', ')}`);
      return `scanned ${filesToScan.length} server files — 0 active sync callers outside server/productStore.ts`;
    });

    // 13. Production data file integrity check
    await runCheck('Production JSON storage files remain untouched', () => {
      const prodDbHashAfter = sha256File(prodDbPath);
      const prodLedgerHashAfter = sha256File(prodLedgerPath);
      assert.equal(prodDbHashAfter, prodDbHashBefore, 'data/streamsplit_product_db.json was modified!');
      assert.equal(prodLedgerHashAfter, prodLedgerHashBefore, 'data/audit_ledger.json was modified!');
      return 'SHA-256 hashes of streamsplit_product_db.json and audit_ledger.json unchanged';
    });
  } finally {
    process.off('unhandledRejection', onUnhandledRejection);
    setStorageAdapterForTesting(null);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (fs.existsSync(tmpLedgerPath)) {
      fs.unlinkSync(tmpLedgerPath);
    }
  }

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(`\nPhase 7B.2c3 Async Phase 5 Routes Summary: ${passed}/${results.length} passed, ${failed} failed.\n`);
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Fatal test runner error:', err);
  process.exit(1);
});
