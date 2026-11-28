import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { ContractRecord, StorageHealthReport } from '../src/types/streamsplit.ts';
import { createStreamSplitApp } from '../server.ts';
import { createSessionToken, hashPassword } from '../server/authService.ts';
import { setFirebaseVerifierForTesting } from '../server/auth/firebaseProvider.ts';
import { getIsolatedTestLedgerPath, runWithLedgerFile } from '../server/ledgerStore.ts';
import {
  CURRENT_SCHEMA_VERSION,
  getIsolatedTestProductDbPath,
  runWithProductDbFile,
  setStorageAdapterForTesting,
  type ProductDatabaseSchema,
  type StorageAdapter,
  type TransactOptions,
} from '../server/productStore.ts';
import { getIsolatedTestUsagePath } from '../server/tokenTracker.ts';
import {
  PostgresPersistenceConflictError,
  PostgresStorageAdapter,
  type PgClientLike,
  type PgErrorLike,
  type PgPoolLike,
} from '../server/storage/postgresAdapter.ts';
import {
  mapPersistenceErrorToHttp,
  sanitizeErrorMessageForLog,
} from '../server/storage/postgresErrorMapper.ts';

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

function makePgError(params: {
  message: string;
  code: string;
  constraint?: string;
  table?: string;
  column?: string;
  detail?: string;
}): PgErrorLike {
  const err = new Error(params.message) as PgErrorLike;
  err.code = params.code;
  err.constraint = params.constraint;
  err.table = params.table;
  err.column = params.column;
  err.detail = params.detail;
  return err;
}

const FORBIDDEN_LEAK_TOKENS = [
  'SELECT ',
  'INSERT INTO',
  'UPDATE ',
  'DELETE FROM',
  'postgresql://',
  'postgres://',
  'supersecret_db_pass',
  '10.0.0.99:5432',
  'idx_users_email_ci_unique',
  'idx_calculations_org_payment_ref_ci_unique',
  'webhook_audits_org_id_contract_record_id_webhook_id_key',
  'idempotency_records_org_id_operation_idempotency_key_key',
  'fk_contracts_org_id',
  'chk_calculations_payout_status',
  'Key (',
  'SQLSTATE',
  'pg_catalog',
];

function assertNoSensitiveLeak(responseText: string, contextLabel: string): void {
  for (const token of FORBIDDEN_LEAK_TOKENS) {
    assert.ok(
      !responseText.includes(token),
      `[${contextLabel}] Sensitive database token "${token}" leaked in client response: ${responseText}`
    );
  }
}

async function httpRequest(
  baseUrl: string,
  method: string,
  routePath: string,
  options?: {
    body?: unknown;
    rawBody?: string;
    headers?: Record<string, string>;
  }
): Promise<{
  status: number;
  json: any;
  text: string;
  headers: Headers;
}> {
  const headers: Record<string, string> = { ...(options?.headers || {}) };
  let body: string | undefined;
  if (options?.rawBody !== undefined) {
    headers['Content-Type'] = headers['Content-Type'] || 'application/json';
    body = options.rawBody;
  } else if (options?.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  const response = await fetch(`${baseUrl}${routePath}`, { method, headers, body });
  const text = await response.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, json, text, headers: response.headers };
}

interface FaultInjectableAdapterControls {
  adapter: StorageAdapter;
  mutateDirect: (fn: (db: ProductDatabaseSchema) => void) => void;
  setNextTransactError: (err: unknown | null) => void;
  setNextReadError: (err: unknown | null) => void;
}

function createFaultInjectableAsyncAdapter(initial?: ProductDatabaseSchema): FaultInjectableAdapterControls {
  let state = cloneState(initial || createEmptyDb());
  let nextTransactError: unknown | null = null;
  let nextReadError: unknown | null = null;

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
        details: 'Mock fault-injectable async adapter for Phase 7B.2c4 tests',
      };
    },
    readState(): ProductDatabaseSchema {
      throw new Error('SYNC_FORBIDDEN');
    },
    async readStateAsync(): Promise<ProductDatabaseSchema> {
      await Promise.resolve();
      if (nextReadError) {
        const err = nextReadError;
        nextReadError = null;
        throw err;
      }
      return cloneState(state);
    },
    mutateSync<T>(): T {
      throw new Error('SYNC_FORBIDDEN');
    },
    async transact<T>(
      mutator: (db: ProductDatabaseSchema) => T | Promise<T>,
      _options?: TransactOptions
    ): Promise<T> {
      await Promise.resolve();
      if (nextTransactError) {
        const err = nextTransactError;
        nextTransactError = null;
        throw err;
      }
      const working = cloneState(state);
      const out = await mutator(working);
      state = working;
      return out;
    },
    async getOrgContracts(orgId: string): Promise<ContractRecord[]> {
      await Promise.resolve();
      return cloneState(state.contracts.filter((c) => c.org_id === orgId));
    },
    async getOrgContract(orgId: string, contractId: string): Promise<ContractRecord | null> {
      await Promise.resolve();
      const found = state.contracts.find((c) => c.org_id === orgId && c.id === contractId);
      return found ? cloneState(found) : null;
    },
    async close(): Promise<void> {
      return;
    },
  };

  return {
    adapter,
    mutateDirect: (fn) => fn(state),
    setNextTransactError: (err) => {
      nextTransactError = err;
    },
    setNextReadError: (err) => {
      nextReadError = err;
    },
  };
}

/**
 * Builds a real PostgresStorageAdapter backed by a mocked PgPoolLike that always fails COMMIT
 * with the specified retryable SQLSTATE (40001 or 40P01), proving bounded retries run first
 * and the exhausted error is mapped to HTTP 503 only after all 4 attempts fail.
 */
function createExhaustedRetryPostgresAdapter(
  sqlState: '40001' | '40P01',
  seededState: ProductDatabaseSchema
): { adapter: PostgresStorageAdapter; getAttempts: () => number } {
  let attempts = 0;
  let inSerializableTx = false;

  const client: PgClientLike = {
    async query<R = Record<string, unknown>>(sql: string): Promise<{ rows: R[]; rowCount?: number | null }> {
      const normalized = sql.trim().toUpperCase();
      if (normalized.startsWith('BEGIN ISOLATION LEVEL SERIALIZABLE')) {
        attempts += 1;
        inSerializableTx = true;
        return { rows: [], rowCount: 0 };
      }
      if (normalized === 'COMMIT') {
        if (inSerializableTx) {
          inSerializableTx = false;
          throw makePgError({
            code: sqlState,
            message:
              sqlState === '40001'
                ? 'could not serialize access due to concurrent update on INSERT INTO organisations postgresql://admin:supersecret_db_pass@10.0.0.99:5432/streamsplit'
                : 'deadlock detected on UPDATE calculations Key (id)=(CALC-1) SQLSTATE 40P01',
            detail: 'Key (id)=(ORG-1) conflicted in pg_catalog',
          });
        }
        return { rows: [], rowCount: 0 };
      }
      if (normalized === 'ROLLBACK') {
        inSerializableTx = false;
        return { rows: [], rowCount: 0 };
      }
      if (normalized === 'BEGIN' || normalized.startsWith('CREATE TABLE')) {
        return { rows: [], rowCount: 0 };
      }
      if (normalized.includes('FROM SCHEMA_MIGRATIONS')) {
        return {
          rows: [1, 2, 3, 4, 5].map((v) => ({
            version: v,
            name: `00${v}`,
            applied_at: new Date().toISOString(),
          })) as unknown as R[],
        };
      }
      if (normalized.includes('FROM USERS')) {
        return { rows: cloneState(seededState.users) as unknown as R[] };
      }
      if (normalized.includes('FROM ORGANISATIONS')) {
        return { rows: cloneState(seededState.organisations) as unknown as R[] };
      }
      if (normalized.includes('FROM ORG_MEMBERSHIPS')) {
        return { rows: cloneState(seededState.memberships) as unknown as R[] };
      }
      if (normalized.includes('FROM PENDING_INVITES')) {
        return { rows: cloneState(seededState.pending_invites) as unknown as R[] };
      }
      if (normalized.includes('FROM CONTRACTS')) {
        return { rows: cloneState(seededState.contracts) as unknown as R[] };
      }
      if (normalized.includes('FROM CONTRACT_VERSIONS')) {
        return { rows: [] as unknown as R[] };
      }
      if (normalized.includes('FROM CALCULATIONS')) {
        return { rows: cloneState(seededState.calculations) as unknown as R[] };
      }
      if (normalized.includes('FROM WEBHOOK_AUDITS')) {
        return { rows: cloneState(seededState.webhook_audits) as unknown as R[] };
      }
      if (normalized.includes('FROM IDEMPOTENCY_RECORDS')) {
        return { rows: cloneState(seededState.idempotency_records) as unknown as R[] };
      }
      if (normalized.includes('FROM AUTH_SESSIONS')) {
        return { rows: cloneState(seededState.auth_sessions) as unknown as R[] };
      }
      if (normalized.includes('FROM ACTIVITY_EVENTS')) {
        return { rows: cloneState(seededState.activity_events) as unknown as R[] };
      }
      return { rows: [], rowCount: 1 };
    },
    release(): void {
      return;
    },
  };

  const pool: PgPoolLike = {
    async query<R = Record<string, unknown>>(sql: string, params?: unknown[]) {
      return client.query<R>(sql, params);
    },
    async connect(): Promise<PgClientLike> {
      return client;
    },
    async end(): Promise<void> {
      return;
    },
  };

  const adapter = new PostgresStorageAdapter(pool, {
    baseBackoffMs: 1,
    maxBackoffMs: 2,
    sleep: async () => undefined,
    random: () => 0,
  });

  return { adapter, getAttempts: () => attempts };
}

async function main(): Promise<void> {
  console.log('\nStreamSplit AI — Phase 7B.2c4 Centralised PostgreSQL Error-to-HTTP Mapping Verification\n');

  const prodDbPath = path.resolve(process.cwd(), 'data', 'streamsplit_product_db.json');
  const prodLedgerPath = path.resolve(process.cwd(), 'data', 'audit_ledger.json');
  const prodDbHashBefore = sha256File(prodDbPath);
  const prodLedgerHashBefore = sha256File(prodLedgerPath);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'streamsplit-phase7b2c4-'));
  const tmpLedgerPath = path.join(tmpDir, 'ledger.json');
  const tmpJsonDbPath = path.join(tmpDir, 'product_db.json');

  const unhandledRejections: unknown[] = [];
  const onUnhandledRejection = (reason: unknown) => {
    unhandledRejections.push(reason);
  };
  process.on('unhandledRejection', onUnhandledRejection);

  const now = new Date().toISOString();
  const passAdmin = hashPassword('StrongPass!123');
  const passViewer = hashPassword('StrongPass!456');

  const adminUser = {
    id: 'USR-ADMIN',
    email: 'admin@errtest.example',
    name: 'Admin User',
    password_hash: passAdmin.hash,
    password_salt: passAdmin.salt,
    created_at: now,
    account_status: 'ACTIVE' as const,
    email_verified: true,
    auth_providers: ['local_legacy' as const],
  };
  const viewerUser = {
    id: 'USR-VIEWER',
    email: 'viewer@errtest.example',
    name: 'Viewer User',
    password_hash: passViewer.hash,
    password_salt: passViewer.salt,
    created_at: now,
    account_status: 'ACTIVE' as const,
    email_verified: true,
    auth_providers: ['local_legacy' as const],
  };
  const org = {
    id: 'ORG-ERR-1',
    name: 'Error Test Studio',
    slug: 'error-test-studio',
    org_type: 'studio' as const,
    is_sandbox: false,
    created_by: adminUser.id,
    created_at: now,
  };

  const baseState = createEmptyDb();
  baseState.users.push(adminUser, viewerUser);
  baseState.organisations.push(org);
  baseState.memberships.push(
    {
      id: 'MEM-ADMIN',
      org_id: org.id,
      user_id: adminUser.id,
      user_email: adminUser.email,
      user_name: adminUser.name,
      role: 'ADMIN',
      membership_status: 'ACTIVE',
      invited_by: adminUser.id,
      joined_at: now,
    },
    {
      id: 'MEM-VIEWER',
      org_id: org.id,
      user_id: viewerUser.id,
      user_email: viewerUser.email,
      user_name: viewerUser.name,
      role: 'READ_ONLY',
      membership_status: 'ACTIVE',
      invited_by: adminUser.id,
      joined_at: now,
    }
  );

  const faultControls = createFaultInjectableAsyncAdapter(baseState);
  setStorageAdapterForTesting(faultControls.adapter);

  const app = createStreamSplitApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert(addr && typeof addr !== 'string', 'Failed to bind ephemeral HTTP port.');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const adminToken = createSessionToken(adminUser);
  const viewerToken = createSessionToken(viewerUser);
  const adminHeaders = {
    Authorization: `Bearer ${adminToken}`,
    'x-streamsplit-org-id': org.id,
    'x-request-id': 'req_phase7b2c4_001',
  };
  const viewerHeaders = {
    Authorization: `Bearer ${viewerToken}`,
    'x-streamsplit-org-id': org.id,
    'x-request-id': 'req_phase7b2c4_002',
  };

  try {
    // 1. Recognised duplicate errors -> HTTP 409 (unit + full HTTP middleware boundary)
    await runCheck('1. Recognised duplicate errors map cleanly to HTTP 409 without leaking internals', async () => {
      const duplicateCases: Array<{
        label: string;
        err: unknown;
        expectedCode: string;
        method: string;
        path: string;
        body: unknown;
        headers: Record<string, string>;
      }> = [
        {
          label: 'duplicate_email_conflict_err',
          err: new PostgresPersistenceConflictError({
            code: 'DUPLICATE_EMAIL',
            message: 'Unique constraint violation on users (idx_users_email_ci_unique). INSERT INTO users',
            httpStatus: 409,
            pgCode: '23505',
            constraint: 'idx_users_email_ci_unique',
            table: 'users',
            detail: 'Key (lower(email))=(admin@errtest.example) already exists.',
          }),
          expectedCode: 'DUPLICATE_EMAIL',
          method: 'POST',
          path: '/api/auth/register',
          body: { email: 'newrace@errtest.example', name: 'New Race', password: 'StrongPassword123!' },
          headers: { 'x-request-id': 'req_dup_email_01' },
        },
        {
          label: 'duplicate_payment_ref_conflict_err',
          err: new PostgresPersistenceConflictError({
            code: 'DUPLICATE_PAYMENT_REFERENCE',
            message: 'Unique constraint violation on calculations (idx_calculations_org_payment_ref_ci_unique).',
            httpStatus: 409,
            pgCode: '23505',
            constraint: 'idx_calculations_org_payment_ref_ci_unique',
            table: 'calculations',
            detail: 'Key (org_id, lower(btrim(payment_reference)))=(ORG-ERR-1, wire-100) already exists.',
          }),
          expectedCode: 'DUPLICATE_PAYMENT_REFERENCE',
          method: 'PATCH',
          path: '/api/v1/reports/CALC-1/payout-status',
          body: { payout_status: 'PAYMENT_CONFIRMED', payment_reference: 'WIRE-100' },
          headers: adminHeaders,
        },
        {
          label: 'duplicate_webhook_audit_raw_23505',
          err: makePgError({
            code: '23505',
            constraint: 'webhook_audits_org_id_contract_record_id_webhook_id_key',
            table: 'webhook_audits',
            message: 'duplicate key value violates unique constraint "webhook_audits_org_id_contract_record_id_webhook_id_key"',
            detail: 'Key (org_id, contract_record_id, webhook_id)=(ORG-ERR-1, CTR-1, WH-1) already exists.',
          }),
          expectedCode: 'DUPLICATE_WEBHOOK_AUDIT',
          method: 'POST',
          path: '/api/orgs',
          body: { name: 'Webhook Dup Test Org' },
          headers: { Authorization: `Bearer ${adminToken}`, 'x-request-id': 'req_dup_wh_01' },
        },
        {
          label: 'duplicate_idempotency_key_raw_23505',
          err: makePgError({
            code: '23505',
            constraint: 'idempotency_records_org_id_operation_idempotency_key_key',
            table: 'idempotency_records',
            message: 'duplicate key value violates unique constraint "idempotency_records_org_id_operation_idempotency_key_key"',
            detail: 'Key (org_id, operation, idempotency_key)=(ORG-ERR-1, op, key1) already exists.',
          }),
          expectedCode: 'DUPLICATE_IDEMPOTENCY_KEY',
          method: 'POST',
          path: '/api/v1/contracts',
          body: { title: 'Test Contract', original_text: 'Creator gets 70%.' },
          headers: adminHeaders,
        },
      ];

      for (const tc of duplicateCases) {
        const direct = mapPersistenceErrorToHttp(tc.err);
        assert(direct, `Expected mapper result for ${tc.label}`);
        assert.equal(direct.status, 409);
        assert.equal(direct.code, tc.expectedCode);

        faultControls.setNextTransactError(tc.err);
        const res = await httpRequest(baseUrl, tc.method, tc.path, {
          headers: tc.headers,
          body: tc.body,
        });
        assert.equal(res.status, 409, `${tc.label}: expected 409, got ${res.status}: ${res.text}`);
        assert.equal(res.json.code, tc.expectedCode);
        assert.equal(typeof res.json.error, 'string');
        assert.ok(res.json.request_id, `${tc.label}: expected request_id in response envelope`);
        assertNoSensitiveLeak(res.text, tc.label);
      }

      // Also verify additional unique constraints in unit mapper
      const dupFb = mapPersistenceErrorToHttp(
        makePgError({ code: '23505', constraint: 'idx_users_firebase_uid_unique', message: 'raw' })
      );
      assert.equal(dupFb?.status, 409);
      assert.equal(dupFb?.code, 'DUPLICATE_FIREBASE_UID');
      const dupUnknown = mapPersistenceErrorToHttp(
        makePgError({ code: '23505', constraint: 'some_other_unique_idx', message: 'raw' })
      );
      assert.equal(dupUnknown?.status, 409);
      assert.equal(dupUnknown?.code, 'UNIQUE_VIOLATION');

      return 'DUPLICATE_EMAIL, DUPLICATE_PAYMENT_REFERENCE, DUPLICATE_WEBHOOK_AUDIT, DUPLICATE_IDEMPOTENCY_KEY, DUPLICATE_FIREBASE_UID, UNIQUE_VIOLATION -> 409';
    });

    // 2. Foreign-key violations -> HTTP 409
    await runCheck('2. Foreign-key violations (23503 & PostgresPersistenceConflictError) map to HTTP 409', async () => {
      const fkErr = new PostgresPersistenceConflictError({
        code: 'FOREIGN_KEY_VIOLATION',
        message: 'Foreign key constraint violation on contracts (fk_contracts_org_id). INSERT INTO contracts',
        httpStatus: 409,
        pgCode: '23503',
        constraint: 'fk_contracts_org_id',
        table: 'contracts',
        detail: 'Key (org_id)=(ORG-MISSING) is not present in table "organisations".',
      });
      faultControls.setNextTransactError(fkErr);
      const res1 = await httpRequest(baseUrl, 'POST', '/api/v1/contracts', {
        headers: adminHeaders,
        body: { title: 'FK Violation Test', original_text: 'Revenue split 50/50.' },
      });
      assert.equal(res1.status, 409);
      assert.equal(res1.json.code, 'FOREIGN_KEY_VIOLATION');
      assert.equal(res1.json.request_id, 'req_phase7b2c4_001');
      assertNoSensitiveLeak(res1.text, 'fk_conflict_err');

      // Raw 23503 SQLSTATE
      const rawFk = makePgError({
        code: '23503',
        constraint: 'fk_contracts_org_id',
        table: 'contracts',
        message: 'insert or update on table "contracts" violates foreign key constraint "fk_contracts_org_id"',
        detail: 'Key (org_id)=(ORG-X) is not present in table "organisations".',
      });
      faultControls.setNextTransactError(rawFk);
      const res2 = await httpRequest(baseUrl, 'POST', `/api/orgs/${org.id}/members`, {
        headers: adminHeaders,
        body: { email: 'newmember@errtest.example', role: 'FINANCE' },
      });
      assert.equal(res2.status, 409);
      assert.equal(res2.json.code, 'FOREIGN_KEY_VIOLATION');
      assertNoSensitiveLeak(res2.text, 'fk_raw_23503');
      return 'PostgresPersistenceConflictError(FOREIGN_KEY_VIOLATION) & raw 23503 -> 409 with zero leaks';
    });

    // 3. Check-constraint violations -> HTTP 422
    await runCheck('3. Check-constraint violations (23514 & PostgresPersistenceConflictError) map to HTTP 422', async () => {
      const chkErr = new PostgresPersistenceConflictError({
        code: 'CHECK_VIOLATION',
        message: 'Check constraint violation on calculations (chk_calculations_payout_status). UPDATE calculations',
        httpStatus: 422,
        pgCode: '23514',
        constraint: 'chk_calculations_payout_status',
        table: 'calculations',
        detail: 'Failing row contains (CALC-1, BAD).',
      });
      faultControls.setNextTransactError(chkErr);
      const res1 = await httpRequest(baseUrl, 'PATCH', '/api/v1/reports/CALC-1/payout-status', {
        headers: adminHeaders,
        body: { payout_status: 'PENDING_SETTLEMENT' },
      });
      assert.equal(res1.status, 422);
      assert.equal(res1.json.code, 'CHECK_VIOLATION');
      assertNoSensitiveLeak(res1.text, 'check_conflict_err');

      // Raw 23514 SQLSTATE
      const rawChk = makePgError({
        code: '23514',
        constraint: 'chk_calculations_payout_status',
        table: 'calculations',
        message: 'new row for relation "calculations" violates check constraint "chk_calculations_payout_status"',
      });
      faultControls.setNextTransactError(rawChk);
      const res2 = await httpRequest(baseUrl, 'POST', '/api/v1/contracts', {
        headers: adminHeaders,
        body: { title: 'Check Test', original_text: 'Agreement text.' },
      });
      assert.equal(res2.status, 422);
      assert.equal(res2.json.code, 'CHECK_VIOLATION');
      assertNoSensitiveLeak(res2.text, 'check_raw_23514');
      return 'PostgresPersistenceConflictError(CHECK_VIOLATION) & raw 23514 -> 422 with zero leaks';
    });

    // 4. Exhausted serialization failures (40001) after real PostgresStorageAdapter 4-attempt retry -> HTTP 503
    await runCheck('4. Exhausted serialization failure (40001) retries 4 times then maps to HTTP 503', async () => {
      const { adapter: pg40001Adapter, getAttempts } = createExhaustedRetryPostgresAdapter('40001', baseState);
      setStorageAdapterForTesting(pg40001Adapter);
      try {
        const res = await httpRequest(baseUrl, 'POST', '/api/orgs', {
          headers: { Authorization: `Bearer ${adminToken}`, 'x-request-id': 'req_pg_40001' },
          body: { name: 'Serialization Exhausted Org' },
        });
        assert.equal(getAttempts(), 4, `Expected 4 retry attempts before 503, got ${getAttempts()}`);
        assert.equal(res.status, 503, `Expected 503, got ${res.status}: ${res.text}`);
        assert.equal(res.json.code, 'SERIALIZATION_FAILURE');
        assert.equal(res.json.request_id, 'req_pg_40001');
        assert.equal(res.headers.get('retry-after'), '1');
        assertNoSensitiveLeak(res.text, 'pg_40001_503');
        return '4 attempts executed in PostgresStorageAdapter.transact(), then HTTP 503 SERIALIZATION_FAILURE + Retry-After: 1';
      } finally {
        setStorageAdapterForTesting(faultControls.adapter);
      }
    });

    // 5. Exhausted deadlocks (40P01) after real PostgresStorageAdapter 4-attempt retry -> HTTP 503
    await runCheck('5. Exhausted deadlock (40P01) retries 4 times then maps to HTTP 503', async () => {
      const { adapter: pg40P01Adapter, getAttempts } = createExhaustedRetryPostgresAdapter('40P01', baseState);
      setStorageAdapterForTesting(pg40P01Adapter);
      try {
        const res = await httpRequest(baseUrl, 'POST', '/api/orgs', {
          headers: { Authorization: `Bearer ${adminToken}`, 'x-request-id': 'req_pg_40P01' },
          body: { name: 'Deadlock Exhausted Org' },
        });
        assert.equal(getAttempts(), 4, `Expected 4 retry attempts before 503, got ${getAttempts()}`);
        assert.equal(res.status, 503, `Expected 503, got ${res.status}: ${res.text}`);
        assert.equal(res.json.code, 'DEADLOCK_DETECTED');
        assert.equal(res.json.request_id, 'req_pg_40P01');
        assert.equal(res.headers.get('retry-after'), '1');
        assertNoSensitiveLeak(res.text, 'pg_40P01_503');
        return '4 attempts executed in PostgresStorageAdapter.transact(), then HTTP 503 DEADLOCK_DETECTED + Retry-After: 1';
      } finally {
        setStorageAdapterForTesting(faultControls.adapter);
      }
    });

    // 6 & 7. Unknown database errors -> safe HTTP 500 with ZERO SQL/connection/metadata leakage + credential log scrubbing
    await runCheck('6 & 7. Unknown DB errors return safe HTTP 500 and never leak SQL, credentials, or PG metadata', async () => {
      const unknownDbErrors = [
        makePgError({
          code: '42P01',
          message: 'relation "contracts" does not exist in SELECT * FROM contracts WHERE org_id = $1',
        }),
        makePgError({
          code: '08006',
          message: 'connection to postgresql://admin:supersecret_db_pass@10.0.0.99:5432/streamsplit failed',
        }),
        makePgError({
          code: '53300',
          message: 'sorry, too many clients already on pg_catalog',
        }),
        new Error('INSERT INTO users failed: connection string postgres://root:supersecret_db_pass@10.0.0.99:5432/db'),
      ];

      for (let i = 0; i < unknownDbErrors.length; i += 1) {
        const dbErr = unknownDbErrors[i];
        assert.equal(
          mapPersistenceErrorToHttp(dbErr),
          null,
          `Unknown DB error #${i} must return null from mapper to hit safe 500 path`
        );

        faultControls.setNextTransactError(dbErr);
        const res = await httpRequest(baseUrl, 'POST', '/api/orgs', {
          headers: { Authorization: `Bearer ${adminToken}`, 'x-request-id': `req_unknown_db_${i}` },
          body: { name: `Unknown DB Err Org ${i}` },
        });
        assert.equal(res.status, 500, `Expected 500 for unknown DB error #${i}, got ${res.status}`);
        assert.equal(res.json.code, 'INTERNAL_ERROR');
        assert.equal(res.json.error, 'An unexpected internal error occurred.');
        assert.equal(res.json.request_id, `req_unknown_db_${i}`);
        assertNoSensitiveLeak(res.text, `unknown_db_${i}`);
      }

      // Verify log sanitizer scrubs credentials
      const scrubbed = sanitizeErrorMessageForLog(
        'connect failed for postgresql://admin:supersecret_db_pass@10.0.0.99:5432/streamsplit'
      );
      assert.ok(!scrubbed.includes('supersecret_db_pass'), 'Log sanitizer must redact password.');
      assert.ok(scrubbed.includes('postgresql://***:***@10.0.0.99:5432/streamsplit'));

      return '4 unknown DB/connection errors -> safe 500 INTERNAL_ERROR (0 leaked tokens) + credential log scrubbing verified';
    });

    // 8. Existing authentication and authorisation errors retain original status & codes
    await runCheck('8. Existing auth & authorisation errors retain original HTTP status and codes', async () => {
      // Missing auth -> 401 AUTH_REQUIRED
      const unauth = await httpRequest(baseUrl, 'GET', '/api/v1/contracts');
      assert.equal(unauth.status, 401);
      assert.equal(unauth.json.code, 'AUTH_REQUIRED');

      // Insufficient role (READ_ONLY calling ADMIN-only POST /members) -> 403 INSUFFICIENT_ROLE
      const forbiddenRole = await httpRequest(baseUrl, 'POST', `/api/orgs/${org.id}/members`, {
        headers: viewerHeaders,
        body: { email: 'someone@errtest.example', role: 'FINANCE' },
      });
      assert.equal(forbiddenRole.status, 403);
      assert.ok(
        forbiddenRole.json.code === 'INSUFFICIENT_ROLE' || forbiddenRole.json.code === 'INSUFFICIENT_ORG_ROLE',
        `Unexpected 403 code: ${forbiddenRole.json.code}`
      );

      // Invalid login credentials -> 401 INVALID_CREDENTIALS
      const badLogin = await httpRequest(baseUrl, 'POST', '/api/auth/login', {
        body: { email: adminUser.email, password: 'WrongPassword123!' },
      });
      assert.equal(badLogin.status, 401);
      assert.equal(badLogin.json.code, 'INVALID_CREDENTIALS');

      return `401 AUTH_REQUIRED, 403 ${forbiddenRole.json.code}, 401 INVALID_CREDENTIALS preserved`;
    });

    // 9. Existing validation/application errors preserved & arbitrary message text NEVER misclassified
    await runCheck('9. Existing validation/app errors preserved and arbitrary messages are never misclassified', async () => {
      // Message-text spoofing guard: errors whose text mentions PG codes or duplicate keywords must return null
      const spoofedMessages = [
        new Error('DUPLICATE_EMAIL occurred in user input'),
        new Error('SQLSTATE 23505 duplicate key value violates unique constraint idx_users_email_ci_unique'),
        new Error('40001 serialization_failure 40P01 deadlock detected'),
        new Error('23514 check_violation 23503 foreign_key_violation'),
      ];
      for (const e of spoofedMessages) {
        assert.equal(
          mapPersistenceErrorToHttp(e),
          null,
          `Arbitrary Error with message "${e.message}" must NOT be misclassified!`
        );
      }

      // Malformed JSON -> 400 MALFORMED_JSON
      const malformed = await httpRequest(baseUrl, 'POST', '/api/orgs', {
        headers: { Authorization: `Bearer ${adminToken}` },
        rawBody: '{"name": broken json',
      });
      assert.equal(malformed.status, 400);
      assert.equal(malformed.json.code, 'MALFORMED_JSON');

      // Validation error -> 400 INVALID_EMAIL
      const badEmail = await httpRequest(baseUrl, 'POST', `/api/orgs/${org.id}/members`, {
        headers: adminHeaders,
        body: { email: 'not-an-email', role: 'FINANCE' },
      });
      assert.equal(badEmail.status, 400);
      assert.equal(badEmail.json.code, 'INVALID_EMAIL');

      // Existing in-tx duplicate registration -> 409 EMAIL_EXISTS
      const existingEmail = await httpRequest(baseUrl, 'POST', '/api/auth/register', {
        body: { email: adminUser.email, name: 'Dup Admin', password: 'StrongPassword123!' },
      });
      assert.equal(existingEmail.status, 409);
      assert.equal(existingEmail.json.code, 'EMAIL_EXISTS');

      // Missing contract -> 404 CONTRACT_NOT_FOUND
      const missingContract = await httpRequest(baseUrl, 'GET', '/api/v1/contracts/CTR-DOES-NOT-EXIST', {
        headers: adminHeaders,
      });
      assert.equal(missingContract.status, 404);
      assert.equal(missingContract.json.code, 'CONTRACT_NOT_FOUND');

      return '4 message-spoofing errors ignored (null); 400 MALFORMED_JSON, 400 INVALID_EMAIL, 409 EMAIL_EXISTS, 404 CONTRACT_NOT_FOUND preserved';
    });

    // 10. Phase 7 Firebase auth routes forward persistence errors cleanly instead of swallowing as 500
    await runCheck('10. Phase 7 Firebase routes forward persistence conflicts via next(err) to central mapper', async () => {
      setFirebaseVerifierForTesting(async () => ({
        provider: 'firebase',
        providerUid: 'fb-uid-err-test-1',
        email: 'fbuser@errtest.example',
        emailVerified: true,
        displayName: 'FB Err User',
        signInProvider: 'password',
        mfaVerified: false,
        mfaFactors: [],
        authTimeSec: Math.floor(Date.now() / 1000),
        issuedAtSec: Math.floor(Date.now() / 1000),
      }));
      try {
        faultControls.setNextTransactError(
          new PostgresPersistenceConflictError({
            code: 'DUPLICATE_FIREBASE_UID',
            message: 'Unique constraint violation on users (idx_users_firebase_uid_unique).',
            httpStatus: 409,
            pgCode: '23505',
            constraint: 'idx_users_firebase_uid_unique',
            table: 'users',
          })
        );
        const fbRes = await httpRequest(baseUrl, 'POST', '/api/auth/firebase/session', {
          headers: { 'x-request-id': 'req_fb_dup_uid' },
          body: { idToken: 'mock-firebase-id-token-0123456789abcdef' },
        });
        assert.equal(fbRes.status, 409, `Expected 409, got ${fbRes.status}: ${fbRes.text}`);
        assert.equal(fbRes.json.code, 'DUPLICATE_FIREBASE_UID');
        assert.equal(fbRes.json.request_id, 'req_fb_dup_uid');
        assertNoSensitiveLeak(fbRes.text, 'firebase_session_dup_uid');

        // Exhausted 40001 on link-firebase -> 503 SERIALIZATION_FAILURE (not 500 ACCOUNT_LINK_ERROR)
        setFirebaseVerifierForTesting(async () => ({
          provider: 'firebase',
          providerUid: 'fb-uid-link-test-2',
          email: adminUser.email,
          emailVerified: true,
          displayName: adminUser.name,
          signInProvider: 'password',
          mfaVerified: false,
          mfaFactors: [],
          authTimeSec: Math.floor(Date.now() / 1000),
          issuedAtSec: Math.floor(Date.now() / 1000),
        }));
        faultControls.setNextTransactError(
          makePgError({
            code: '40001',
            message: 'could not serialize access due to concurrent update',
          })
        );
        const linkRes = await httpRequest(baseUrl, 'POST', '/api/auth/migration/link-firebase', {
          headers: { 'x-request-id': 'req_fb_link_40001' },
          body: {
            idToken: 'mock-firebase-id-token-0123456789abcdef',
            email: adminUser.email,
            legacyPassword: 'StrongPass!123',
          },
        });
        assert.equal(linkRes.status, 503, `Expected 503, got ${linkRes.status}: ${linkRes.text}`);
        assert.equal(linkRes.json.code, 'SERIALIZATION_FAILURE');
        assert.equal(linkRes.json.request_id, 'req_fb_link_40001');
        assertNoSensitiveLeak(linkRes.text, 'firebase_link_40001');

        return '/api/auth/firebase/session -> 409 DUPLICATE_FIREBASE_UID; /api/auth/migration/link-firebase -> 503 SERIALIZATION_FAILURE';
      } finally {
        setFirebaseVerifierForTesting(null);
      }
    });

    // 11. JSON adapter responses & behaviour remain completely unchanged on isolated temp file
    const jsonIsoId = `phase7b2c4_${crypto.randomBytes(5).toString('hex')}`;
    await runCheck('11. JSON file adapter errors and responses remain unchanged', async () => {
      setStorageAdapterForTesting(null); // restore default JsonFileStorageAdapter
      try {
        await runWithProductDbFile(tmpJsonDbPath, async () => {
          await runWithLedgerFile(tmpLedgerPath, async () => {
            const reg1 = await httpRequest(baseUrl, 'POST', '/api/auth/register', {
              headers: { 'x-streamsplit-test-ledger': jsonIsoId },
              body: {
                email: 'jsonuser@errtest.example',
                name: 'JSON User',
                password: 'StrongPassword123!',
                orgName: 'JSON Studio',
              },
            });
            assert.equal(reg1.status, 201, `Expected 201 on JSON adapter, got ${reg1.status}: ${reg1.text}`);

            const regDup = await httpRequest(baseUrl, 'POST', '/api/auth/register', {
              headers: { 'x-streamsplit-test-ledger': jsonIsoId },
              body: {
                email: 'jsonuser@errtest.example',
                name: 'JSON User Dup',
                password: 'StrongPassword123!',
              },
            });
            assert.equal(regDup.status, 409);
            assert.equal(regDup.json.code, 'EMAIL_EXISTS');
          });
        });
        return 'JsonFileStorageAdapter register 201 & duplicate email 409 EMAIL_EXISTS unchanged';
      } finally {
        setStorageAdapterForTesting(faultControls.adapter);
        for (const p of [
          getIsolatedTestProductDbPath(jsonIsoId),
          getIsolatedTestLedgerPath(jsonIsoId),
          getIsolatedTestUsagePath(jsonIsoId),
        ]) {
          if (fs.existsSync(p)) fs.unlinkSync(p);
        }
      }
    });

    // 12. Zero unhandled promise rejections + production JSON files untouched
    await runCheck('12. Zero unhandled promise rejections and production JSON data files remain byte-for-byte unchanged', () => {
      assert.equal(unhandledRejections.length, 0, `Detected ${unhandledRejections.length} unhandledRejection(s).`);
      const prodDbHashAfter = sha256File(prodDbPath);
      const prodLedgerHashAfter = sha256File(prodLedgerPath);
      assert.equal(prodDbHashAfter, prodDbHashBefore, 'data/streamsplit_product_db.json was modified!');
      assert.equal(prodLedgerHashAfter, prodLedgerHashBefore, 'data/audit_ledger.json was modified!');
      return '0 unhandledRejections; SHA-256 hashes of streamsplit_product_db.json and audit_ledger.json identical';
    });
  } finally {
    process.off('unhandledRejection', onUnhandledRejection);
    setFirebaseVerifierForTesting(null);
    setStorageAdapterForTesting(null);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
    // Also clean up any isolated test temp files created via x-streamsplit-test-ledger
    const isoDirs = ['streamsplit-test-ledgers', 'streamsplit-test-product-dbs', 'streamsplit-test-usage'];
    for (const d of isoDirs) {
      const f = path.join(os.tmpdir(), d, 'phase7b2c4_json_iso.json');
      if (fs.existsSync(f)) fs.unlinkSync(f);
    }
  }

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(`\nPhase 7B.2c4 Centralised PostgreSQL HTTP Error Mapping Summary: ${passed}/${results.length} passed, ${failed} failed.\n`);
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Fatal test runner error:', err);
  process.exit(1);
});
