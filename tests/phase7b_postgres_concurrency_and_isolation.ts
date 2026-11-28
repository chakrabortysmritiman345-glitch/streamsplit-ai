import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JsonFileStorageAdapter, runWithProductDbFile } from '../server/storage/jsonAdapter.ts';
import { CURRENT_SCHEMA_VERSION, MIGRATION_DEFINITIONS } from '../server/storage/migrations.ts';
import {
  PostgresPersistenceConflictError,
  PostgresStorageAdapter,
  isRetryablePostgresError,
  type PgClientLike,
  type PgErrorLike,
  type PgPoolLike,
} from '../server/storage/postgresAdapter.ts';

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

function makePgSqlError(code: string, message: string, detail?: string, constraint?: string): PgErrorLike {
  const err = new Error(message) as PgErrorLike;
  err.code = code;
  err.detail = detail;
  err.constraint = constraint;
  return err;
}

interface MockTableState {
  schema_migrations: Array<{ version: number; name: string; applied_at: Date }>;
  users: Record<string, unknown>[];
  organisations: Record<string, unknown>[];
  org_memberships: Record<string, unknown>[];
  pending_invites: Record<string, unknown>[];
  contracts: Record<string, unknown>[];
  contract_versions: Record<string, unknown>[];
  calculations: Record<string, unknown>[];
  webhook_audits: Record<string, unknown>[];
  idempotency_records: Record<string, unknown>[];
  auth_sessions: Record<string, unknown>[];
  activity_events: Record<string, unknown>[];
}

function createConcurrencyMockPool(initial?: Partial<MockTableState>) {
  let committed: MockTableState = {
    schema_migrations: MIGRATION_DEFINITIONS.map((m) => ({
      version: m.version,
      name: m.name,
      applied_at: new Date('2026-11-20T00:00:00.000Z'),
    })),
    users: [],
    organisations: [],
    org_memberships: [],
    pending_invites: [],
    contracts: [],
    contract_versions: [],
    calculations: [],
    webhook_audits: [],
    idempotency_records: [],
    auth_sessions: [],
    activity_events: [],
    ...(initial || {}),
  };

  let nextClientId = 1;
  let activeClients = 0;
  let connectCount = 0;
  let releaseCount = 0;
  let poolQueryCalls = 0;
  const queryLog: Array<{ clientId: number; sql: string; params: unknown[] }> = [];
  let hookBeforeQuery:
    | ((ctx: {
        clientId: number;
        sql: string;
        params: unknown[];
        committed: MockTableState;
      }) => void)
    | null = null;

  const pool: PgPoolLike = {
    async query() {
      poolQueryCalls++;
      throw new Error('Must never call pool.query() for transact() or tenant-scoped contract reads');
    },
    async connect(): Promise<PgClientLike> {
      connectCount++;
      activeClients++;
      const clientId = nextClientId++;
      let txCopy: MockTableState | null = null;
      let released = false;

      return {
        async query<R = Record<string, unknown>>(sql: string, params: unknown[] = []) {
          if (released) throw new Error(`Client #${clientId} queried after release()`);
          const trimmed = sql.trim();
          const upper = trimmed.toUpperCase();
          queryLog.push({ clientId, sql: trimmed, params: [...params] });

          if (hookBeforeQuery) {
            hookBeforeQuery({ clientId, sql: trimmed, params, committed });
          }

          if (upper.startsWith('BEGIN')) {
            txCopy = structuredClone(committed);
            return { rows: [] as R[], rowCount: 0 };
          }
          if (upper === 'COMMIT') {
            if (txCopy) {
              committed = txCopy;
              txCopy = null;
            }
            return { rows: [] as R[], rowCount: 0 };
          }
          if (upper === 'ROLLBACK') {
            txCopy = null;
            return { rows: [] as R[], rowCount: 0 };
          }
          if (upper.startsWith('CREATE TABLE') || upper.startsWith('INSERT INTO SCHEMA_MIGRATIONS')) {
            return { rows: [] as R[], rowCount: 0 };
          }

          const db = txCopy ?? committed;

          // Tenant-scoped SELECT on contracts
          if (upper === 'SELECT * FROM CONTRACTS WHERE ORG_ID = $1 ORDER BY UPDATED_AT DESC') {
            const orgId = String(params[0]);
            const rows = db.contracts
              .filter((c) => c.org_id === orgId)
              .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))
              .map((r) => ({ ...r }));
            return { rows: rows as R[], rowCount: rows.length };
          }
          if (upper === 'SELECT * FROM CONTRACTS WHERE ID = $1 AND ORG_ID = $2 LIMIT 1') {
            const contractId = String(params[0]);
            const orgId = String(params[1]);
            const found = db.contracts.find((c) => c.id === contractId && c.org_id === orgId);
            return { rows: (found ? [{ ...found }] : []) as R[], rowCount: found ? 1 : 0 };
          }
          if (upper === 'SELECT * FROM CONTRACT_VERSIONS WHERE ORG_ID = $1 ORDER BY VERSION_NUMBER ASC') {
            const orgId = String(params[0]);
            const rows = db.contract_versions
              .filter((v) => v.org_id === orgId)
              .map((r) => ({ ...r }));
            return { rows: rows as R[], rowCount: rows.length };
          }
          if (
            upper ===
            'SELECT * FROM CONTRACT_VERSIONS WHERE CONTRACT_RECORD_ID = $1 AND ORG_ID = $2 ORDER BY VERSION_NUMBER ASC'
          ) {
            const contractId = String(params[0]);
            const orgId = String(params[1]);
            const rows = db.contract_versions
              .filter((v) => v.contract_record_id === contractId && v.org_id === orgId)
              .map((r) => ({ ...r }));
            return { rows: rows as R[], rowCount: rows.length };
          }

          // Full-table SELECTs used by readStateOnClient
          if (upper.startsWith('SELECT')) {
            const m = trimmed.match(/FROM\s+([a-z_]+)/i);
            const tbl = m?.[1] as keyof MockTableState | undefined;
            if (!tbl || !(tbl in db)) return { rows: [] as R[], rowCount: 0 };
            const rows = (db[tbl] as Record<string, unknown>[]).map((r) => ({ ...r }));
            return { rows: rows as R[], rowCount: rows.length };
          }

          // Users upsert for concurrency tests
          if (upper.startsWith('INSERT INTO USERS')) {
            const [
              id,
              email,
              name,
              password_hash,
              password_salt,
              created_at,
              account_status,
              email_verified,
              firebase_uid,
              oidc_subject,
              auth_providers,
              migration_status,
              mfa_enrolled,
              mfa_factors,
              sessions_revoked_before,
              last_login_at,
              last_reauth_at,
            ] = params;
            const normEmail = String(email).trim().toLowerCase();
            if (db.users.some((u) => u.id !== id && String(u.email).trim().toLowerCase() === normEmail)) {
              throw makePgSqlError(
                '23505',
                'duplicate key value violates unique constraint',
                `Key (lower(btrim(email)))=(${normEmail}) already exists.`,
                'idx_users_email_ci_unique'
              );
            }
            const existing = db.users.find((u) => u.id === id);
            const row = {
              id,
              email,
              name,
              password_hash,
              password_salt,
              created_at: existing ? existing.created_at : created_at,
              account_status,
              email_verified,
              firebase_uid,
              oidc_subject,
              auth_providers: JSON.parse(String(auth_providers)),
              migration_status,
              mfa_enrolled,
              mfa_factors: JSON.parse(String(mfa_factors)),
              sessions_revoked_before,
              last_login_at,
              last_reauth_at,
            };
            if (existing) Object.assign(existing, row);
            else db.users.push(row);
            return { rows: [] as R[], rowCount: 1 };
          }

          // Calculations update
          if (upper.startsWith('UPDATE CALCULATIONS')) {
            const [payout_status, payment_reference, paid_confirmed_at, paid_confirmed_by, id, org_id] =
              params;
            const existing = db.calculations.find(
              (c) => c.id === id && c.org_id === org_id && c.payout_status !== 'PAYMENT_CONFIRMED'
            );
            if (!existing) return { rows: [] as R[], rowCount: 0 };
            Object.assign(existing, {
              payout_status,
              payment_reference,
              paid_confirmed_at,
              paid_confirmed_by,
            });
            return { rows: [{ id: existing.id } as R], rowCount: 1 };
          }

          return { rows: [] as R[], rowCount: 1 };
        },
        release() {
          if (!released) {
            released = true;
            activeClients--;
            releaseCount++;
          }
        },
      };
    },
    async end() {
      return;
    },
  };

  return {
    pool,
    getCommitted: () => committed,
    getQueryLog: () => queryLog,
    clearQueryLog: () => {
      queryLog.length = 0;
    },
    getStats: () => ({ connectCount, releaseCount, activeClients, poolQueryCalls }),
    setHookBeforeQuery: (fn: typeof hookBeforeQuery) => {
      hookBeforeQuery = fn;
    },
  };
}

function makeSampleUserRow(id: string, email: string, name: string) {
  return {
    id,
    email,
    name,
    password_hash: 'h',
    password_salt: 's',
    created_at: new Date('2026-11-20T00:00:00.000Z'),
    account_status: 'ACTIVE',
    email_verified: true,
    firebase_uid: null,
    oidc_subject: null,
    auth_providers: ['local_legacy'],
    migration_status: 'LEGACY_LOCAL',
    mfa_enrolled: false,
    mfa_factors: [],
    sessions_revoked_before: null,
    last_login_at: null,
    last_reauth_at: null,
  };
}

function makeContractRow(id: string, orgId: string, code: string, currency: string, updatedAt: string) {
  return {
    id,
    org_id: orgId,
    contract_code: code,
    title: `Contract ${code}`,
    counterparty: `Party ${code}`,
    contract_type: 'creator_studio',
    currency,
    status: 'APPROVED',
    created_by: 'USR-1',
    created_by_email: 'admin@example.com',
    created_at: new Date('2026-11-20T10:00:00.000Z'),
    updated_at: new Date(updatedAt),
    submitted_for_review_at: null,
    submitted_by: null,
    approved_at: new Date('2026-11-21T10:00:00.000Z'),
    approved_by: 'admin@example.com',
    rejected_at: null,
    rejected_by: null,
    rejection_reason: null,
    last_error: null,
    current_version_number: 2,
  };
}

function makeVersionRow(
  id: string,
  orgId: string,
  contractId: string,
  versionNumber: number,
  summary: string
) {
  return {
    id,
    org_id: orgId,
    contract_record_id: contractId,
    version_number: versionNumber,
    created_at: new Date(`2026-11-2${versionNumber}T10:00:00.000Z`),
    created_by: 'USR-1',
    created_by_email: 'admin@example.com',
    change_summary: summary,
    is_amendment: versionNumber > 1,
    original_file_name: `v${versionNumber}.txt`,
    original_text: `Body v${versionNumber}`,
    has_pdf_attachment: false,
    pdf_sha256: null,
    status: 'APPROVED',
    rules_graph: JSON.stringify({ contract_id: contractId, approved: true }),
    rules_hash: `${'a'.repeat(64)}   `,
    compile_error: null,
    telemetry: null,
  };
}

async function main() {
  console.log('\n=== StreamSplit AI Phase 7B.2b3: PostgreSQL Concurrency & Tenant Isolation ===');
  console.log(
    'Note: Tests use mocked PgClientLike / PgPoolLike with fault injection (no live PostgreSQL).\n'
  );

  const prodLedgerPath = path.resolve(process.cwd(), 'data/audit_ledger.json');
  const prodDbPath = path.resolve(process.cwd(), 'data/streamsplit_product_db.json');
  const prodLedgerHashBefore = sha256File(prodLedgerPath);
  const prodDbHashBefore = sha256File(prodDbPath);

  // 1. Retries SQLSTATE 40001 on COMMIT, rolls back, acquires fresh client, re-reads fresh state, succeeds
  await runCheck(
    'Retries SQLSTATE 40001 with ROLLBACK, fresh client, and fresh state re-read before succeeding',
    async () => {
      const sim = createConcurrencyMockPool({
        users: [makeSampleUserRow('USR-1', 'a@example.com', 'Initial Name')],
      });
      const sleepDelays: number[] = [];
      let activeDuringSleep = -1;

      const adapter = new PostgresStorageAdapter(sim.pool, {
        baseBackoffMs: 10,
        maxBackoffMs: 100,
        random: () => 0.5,
        sleep: async (ms) => {
          activeDuringSleep = sim.getStats().activeClients;
          sleepDelays.push(ms);
        },
      });
      await adapter.initialize();
      sim.clearQueryLog();

      let commitHits = 0;
      sim.setHookBeforeQuery(({ sql, committed }) => {
        if (sql === 'COMMIT') {
          commitHits++;
          if (commitHits === 1) {
            // Simulate concurrent transaction committing a new user before retry attempt 2
            committed.users.push(makeSampleUserRow('USR-CONCURRENT', 'c@example.com', 'Concurrent'));
            throw makePgSqlError(
              '40001',
              'could not serialize access due to read/write dependencies among transactions',
              'Reason code: Canceled on identification as a pivot.'
            );
          }
        }
      });

      const observedUserCounts: number[] = [];
      const result = await adapter.transact((db) => {
        observedUserCounts.push(db.users.length);
        const u = db.users.find((x) => x.id === 'USR-1')!;
        u.name = `Updated after seeing ${db.users.length} users`;
        return db.users.length;
      });

      assert.equal(result, 2, 'Retry must observe fresh committed state from concurrent tx');
      assert.deepEqual(observedUserCounts, [1, 2]);
      assert.deepEqual(sleepDelays, [15], 'Attempt 1 backoff: round(10 + 0.5 * 10) = 15ms');
      assert.equal(activeDuringSleep, 0, 'Client must be released BEFORE backoff sleep');

      const log = sim.getQueryLog();
      const beginClients = log.filter((q) => q.sql.startsWith('BEGIN')).map((q) => q.clientId);
      assert.equal(beginClients.length, 2);
      assert.notEqual(beginClients[0], beginClients[1], 'Retry must acquire a brand-new client');
      assert.equal(log.filter((q) => q.sql === 'ROLLBACK').length, 1);
      assert.equal(log.filter((q) => q.sql === 'COMMIT').length, 2); // 1 failed + 1 succeeded

      const stats = sim.getStats();
      assert.equal(stats.connectCount, stats.releaseCount);
      assert.equal(stats.activeClients, 0);
      assert.equal(
        sim.getCommitted().users.find((u) => u.id === 'USR-1')?.name,
        'Updated after seeing 2 users'
      );

      return '40001 rolled back, released client pre-sleep, acquired fresh client, observed fresh state, committed on attempt 2';
    }
  );

  // 2. Retries SQLSTATE 40P01 up to 4 total attempts with bounded exponential backoff + jitter
  await runCheck(
    'Retries SQLSTATE 40P01 with bounded exponential backoff + jitter and succeeds on attempt 4',
    async () => {
      const sim = createConcurrencyMockPool({
        users: [makeSampleUserRow('USR-1', 'a@example.com', 'Before')],
      });
      const sleepDelays: number[] = [];
      const randValues = [0.25, 0.5, 0.9];
      let randIdx = 0;

      const adapter = new PostgresStorageAdapter(sim.pool, {
        baseBackoffMs: 15,
        maxBackoffMs: 100,
        random: () => randValues[randIdx++] ?? 0.5,
        sleep: async (ms) => {
          sleepDelays.push(ms);
        },
      });
      await adapter.initialize();
      sim.clearQueryLog();

      let writeHits = 0;
      sim.setHookBeforeQuery(({ sql }) => {
        if (sql.startsWith('INSERT INTO users')) {
          writeHits++;
          if (writeHits <= 3) {
            throw makePgSqlError('40P01', 'deadlock detected', `Process deadlock #${writeHits}`);
          }
        }
      });

      let callbackRuns = 0;
      await adapter.transact((db) => {
        callbackRuns++;
        db.users[0].name = `Succeeded on attempt ${callbackRuns}`;
      });

      assert.equal(callbackRuns, 4);
      // Attempt 1: round(15 + 0.25*15)=19; Attempt 2: round(30 + 0.5*30)=45; Attempt 3: min(100, round(60 + 0.9*60))=100
      assert.deepEqual(sleepDelays, [19, 45, 100]);
      assert.equal(sim.getQueryLog().filter((q) => q.sql === 'ROLLBACK').length, 3);
      assert.equal(sim.getCommitted().users[0].name, 'Succeeded on attempt 4');
      assert.equal(sim.getStats().connectCount, sim.getStats().releaseCount);

      return `40P01 succeeded on attempt 4/4 with bounded jittered delays [${sleepDelays.join(', ')}]ms`;
    }
  );

  // 3. Exhausts at 4 total attempts max (even if maxAttempts > 4 requested) and preserves original PG error
  await runCheck(
    'Caps retries at 4 total attempts and preserves exact original PostgreSQL error when exhausted',
    async () => {
      const sim = createConcurrencyMockPool({
        users: [makeSampleUserRow('USR-1', 'a@example.com', 'Before')],
      });
      const sleepDelays: number[] = [];
      const adapter = new PostgresStorageAdapter(sim.pool, {
        baseBackoffMs: 10,
        maxBackoffMs: 80,
        random: () => 0,
        sleep: async (ms) => {
          sleepDelays.push(ms);
        },
      });
      await adapter.initialize();
      sim.clearQueryLog();

      let lastInjectedError: PgErrorLike | null = null;
      sim.setHookBeforeQuery(({ sql }) => {
        if (sql === 'COMMIT') {
          lastInjectedError = makePgSqlError(
            '40001',
            'persistent serialization failure',
            'SSI conflict detail'
          );
          throw lastInjectedError;
        }
      });

      let callbackRuns = 0;
      let thrown: unknown = null;
      try {
        await adapter.transact(
          (db) => {
            callbackRuns++;
            db.users[0].name = `Attempt ${callbackRuns}`;
          },
          { maxAttempts: 12 } // Must be clamped to 4!
        );
      } catch (err) {
        thrown = err;
      }

      assert.equal(callbackRuns, 4, 'Total attempts must be strictly capped at 4');
      assert.equal(sleepDelays.length, 3, 'Must sleep only between attempts (3 times for 4 attempts)');
      assert.ok(thrown instanceof Error, 'Exhausted retries must rethrow original PG error');
      assert.strictEqual(thrown, lastInjectedError, 'Must preserve exact original PG error object');
      const thrownPg = thrown as PgErrorLike;
      assert.equal(thrownPg.code, '40001');
      assert.equal(thrownPg.detail, 'SSI conflict detail');
      assert.equal(sim.getQueryLog().filter((q) => q.sql === 'ROLLBACK').length, 4);
      assert.equal(sim.getStats().connectCount, sim.getStats().releaseCount);
      assert.equal(sim.getStats().activeClients, 0);

      return 'Clamped at 4/4 attempts, 4 ROLLBACKs, 3 sleeps, exact PG 40001 error preserved';
    }
  );

  // 4. Never retries 23505 unique violations, financial conflicts, application errors, mutator throws, or retryOnConflict: false
  await runCheck(
    'Never retries 23505, financial conflicts, application errors, mutator throws, or retryOnConflict=false',
    async () => {
      const sim = createConcurrencyMockPool({
        users: [makeSampleUserRow('USR-1', 'existing@example.com', 'Existing')],
        calculations: [
          {
            id: 'CALC-CONFIRMED',
            org_id: 'ORG-1',
            contract_record_id: 'CTR-1',
            contract_code: 'SS-1',
            contract_title: 'T',
            version_number: 1,
            rules_hash: 'a'.repeat(64),
            period_label: '2026-Q4',
            period_start: '2026-10-01',
            period_end: '2026-12-31',
            inputs: {},
            result: {},
            payout_status: 'PAYMENT_CONFIRMED',
            payment_reference: 'WIRE-100',
            paid_confirmed_at: new Date('2026-11-20T00:00:00.000Z'),
            paid_confirmed_by: 'admin@example.com',
            calculated_by: 'USR-1',
            calculated_by_email: 'existing@example.com',
            calculated_at: new Date('2026-11-20T00:00:00.000Z'),
            ledger_entry_hash: null,
          },
        ],
      });
      const sleepDelays: number[] = [];
      const adapter = new PostgresStorageAdapter(sim.pool, {
        sleep: async (ms) => {
          sleepDelays.push(ms);
        },
      });
      await adapter.initialize();

      // 4a. Unique violation 23505 -> 1 attempt
      let runs = 0;
      await assert.rejects(
        () =>
          adapter.transact((db) => {
            runs++;
            db.users.push({
              ...db.users[0],
              id: 'USR-DUP',
              email: 'EXISTING@example.com',
            });
          }),
        (err: unknown) =>
          err instanceof PostgresPersistenceConflictError &&
          err.code === 'DUPLICATE_EMAIL' &&
          err.pgCode === '23505'
      );
      assert.equal(runs, 1);

      // 4b. Financial immutability conflict -> 1 attempt
      runs = 0;
      await assert.rejects(
        () =>
          adapter.transact((db) => {
            runs++;
            db.calculations[0].payout_status = 'PENDING_SETTLEMENT';
          }),
        (err: unknown) =>
          err instanceof PostgresPersistenceConflictError && err.code === 'PAYOUT_IMMUTABLE'
      );
      assert.equal(runs, 1);

      // 4c. Ordinary application error inside mutator -> 1 attempt
      runs = 0;
      await assert.rejects(
        () =>
          adapter.transact(() => {
            runs++;
            throw new Error('ORDINARY_VALIDATION_ERROR');
          }),
        /ORDINARY_VALIDATION_ERROR/
      );
      assert.equal(runs, 1);

      // 4d. Error thrown inside mutator carrying bogus .code = '40001' -> STILL 1 attempt (never retry mutator throw)
      runs = 0;
      await assert.rejects(
        () =>
          adapter.transact(() => {
            runs++;
            throw makePgSqlError('40001', 'fake mutator error');
          }),
        /fake mutator error/
      );
      assert.equal(runs, 1);

      // 4e. Side-effect opt-out { retryOnConflict: false } -> 1 attempt even on real PG 40001 COMMIT error
      sim.setHookBeforeQuery(({ sql }) => {
        if (sql === 'COMMIT') {
          throw makePgSqlError('40001', 'real commit conflict');
        }
      });
      runs = 0;
      await assert.rejects(
        () =>
          adapter.transact(
            (db) => {
              runs++;
              db.users[0].name = 'Side effect opt-out';
            },
            { retryOnConflict: false }
          ),
        (err: unknown) => (err as PgErrorLike).code === '40001'
      );
      sim.setHookBeforeQuery(null);
      assert.equal(runs, 1, 'retryOnConflict: false must NEVER re-run callback');

      assert.equal(sleepDelays.length, 0, 'Zero backoff sleeps across all non-retryable cases');
      assert.equal(sim.getStats().connectCount, sim.getStats().releaseCount);
      assert.equal(isRetryablePostgresError(makePgSqlError('23505', 'dup')), false);
      assert.equal(isRetryablePostgresError(makePgSqlError('40001', 'ser')), true);
      assert.equal(isRetryablePostgresError(makePgSqlError('40P01', 'dl')), true);

      return 'All 5 non-retryable / side-effect-opt-out scenarios executed strictly 1 attempt with 0 sleeps';
    }
  );

  // 5. Tenant-scoped getOrgContracts(orgId) queries ONLY contracts & contract_versions for that org
  await runCheck(
    'getOrgContracts(orgId) executes strictly tenant-scoped queries without full-state read or cross-tenant leaks',
    async () => {
      const sim = createConcurrencyMockPool({
        contracts: [
          makeContractRow('CTR-A1', 'ORG-A', 'SS-A1', 'USD   ', '2026-11-22T12:00:00.000Z'),
          makeContractRow('CTR-A2', 'ORG-A', 'SS-A2', 'EUR', '2026-11-25T12:00:00.000Z'),
          makeContractRow('CTR-B1', 'ORG-B', 'SS-B1', 'GBP', '2026-11-26T12:00:00.000Z'),
        ],
        contract_versions: [
          makeVersionRow('VER-A1-2', 'ORG-A', 'CTR-A1', 2, 'A1 v2'),
          makeVersionRow('VER-A1-1', 'ORG-A', 'CTR-A1', 1, 'A1 v1'),
          makeVersionRow('VER-A2-1', 'ORG-A', 'CTR-A2', 1, 'A2 v1'),
          makeVersionRow('VER-B1-1', 'ORG-B', 'CTR-B1', 1, 'B1 secret'),
        ],
      });
      const adapter = new PostgresStorageAdapter(sim.pool);
      await adapter.initialize();
      sim.clearQueryLog();

      const orgAContracts = await adapter.getOrgContracts('ORG-A');
      assert.equal(orgAContracts.length, 2);
      assert.deepEqual(
        orgAContracts.map((c) => c.id),
        ['CTR-A2', 'CTR-A1'],
        'Ordered by updated_at DESC'
      );
      assert.ok(orgAContracts.every((c) => c.org_id === 'ORG-A'));
      const ctrA1 = orgAContracts.find((c) => c.id === 'CTR-A1')!;
      assert.equal(ctrA1.currency, 'USD', 'CHAR(3) currency normalized');
      assert.deepEqual(
        ctrA1.versions.map((v) => v.version_number),
        [1, 2],
        'Versions grouped and sorted ascending'
      );
      assert.equal(ctrA1.versions[0].rules_hash, 'a'.repeat(64));

      // Inspect executed SQL: strictly 2 tenant-scoped queries, ZERO reads of other tables
      const log = sim.getQueryLog();
      assert.equal(log.length, 2);
      assert.equal(log[0].sql, 'SELECT * FROM contracts WHERE org_id = $1 ORDER BY updated_at DESC');
      assert.deepEqual(log[0].params, ['ORG-A']);
      assert.equal(
        log[1].sql,
        'SELECT * FROM contract_versions WHERE org_id = $1 ORDER BY version_number ASC'
      );
      assert.deepEqual(log[1].params, ['ORG-A']);
      assert.equal(log[0].clientId, log[1].clientId, 'Both queries share one dedicated client');

      // Empty org returns [] with only 1 query (skips contract_versions)
      sim.clearQueryLog();
      const emptyOrg = await adapter.getOrgContracts('ORG-EMPTY');
      assert.deepEqual(emptyOrg, []);
      assert.equal(sim.getQueryLog().length, 1);

      // Blank orgId returns [] with 0 queries
      sim.clearQueryLog();
      assert.deepEqual(await adapter.getOrgContracts('   '), []);
      assert.equal(sim.getQueryLog().length, 0);

      assert.equal(sim.getStats().poolQueryCalls, 0);
      assert.equal(sim.getStats().connectCount, sim.getStats().releaseCount);

      return '2 scoped queries for ORG-A, 1 for empty org, 0 for blank org; zero cross-tenant rows or unrelated table reads';
    }
  );

  // 6. Tenant-scoped getOrgContract(orgId, contractId) blocks cross-tenant reads & leaks
  await runCheck(
    'getOrgContract(orgId, contractId) enforces strict tenant isolation and releases client on error',
    async () => {
      const sim = createConcurrencyMockPool({
        contracts: [
          makeContractRow('CTR-A1', 'ORG-A', 'SS-A1', 'USD ', '2026-11-22T12:00:00.000Z'),
          makeContractRow('CTR-B1', 'ORG-B', 'SS-B1', 'GBP', '2026-11-26T12:00:00.000Z'),
        ],
        contract_versions: [
          makeVersionRow('VER-A1-2', 'ORG-A', 'CTR-A1', 2, 'A1 v2'),
          makeVersionRow('VER-A1-1', 'ORG-A', 'CTR-A1', 1, 'A1 v1'),
          makeVersionRow('VER-B1-1', 'ORG-B', 'CTR-B1', 1, 'B1 secret'),
        ],
      });
      const adapter = new PostgresStorageAdapter(sim.pool);
      await adapter.initialize();
      sim.clearQueryLog();

      // Valid tenant lookup
      const found = await adapter.getOrgContract('ORG-A', 'CTR-A1');
      assert.ok(found);
      assert.equal(found.id, 'CTR-A1');
      assert.equal(found.org_id, 'ORG-A');
      assert.equal(found.currency, 'USD');
      assert.deepEqual(
        found.versions.map((v) => v.version_number),
        [1, 2]
      );
      let log = sim.getQueryLog();
      assert.equal(log.length, 2);
      assert.equal(log[0].sql, 'SELECT * FROM contracts WHERE id = $1 AND org_id = $2 LIMIT 1');
      assert.deepEqual(log[0].params, ['CTR-A1', 'ORG-A']);
      assert.equal(
        log[1].sql,
        'SELECT * FROM contract_versions WHERE contract_record_id = $1 AND org_id = $2 ORDER BY version_number ASC'
      );
      assert.deepEqual(log[1].params, ['CTR-A1', 'ORG-A']);

      // Cross-tenant lookup returns null and does NOT query contract_versions
      sim.clearQueryLog();
      const crossTenant = await adapter.getOrgContract('ORG-B', 'CTR-A1');
      assert.equal(crossTenant, null);
      log = sim.getQueryLog();
      assert.equal(log.length, 1, 'Cross-tenant miss must not query contract_versions');

      // Error during query still releases client
      sim.setHookBeforeQuery(({ sql }) => {
        if (sql.includes('FROM contract_versions')) {
          throw new Error('SIMULATED_READ_FAILURE');
        }
      });
      await assert.rejects(() => adapter.getOrgContract('ORG-A', 'CTR-A1'), /SIMULATED_READ_FAILURE/);
      sim.setHookBeforeQuery(null);

      const stats = sim.getStats();
      assert.equal(stats.poolQueryCalls, 0);
      assert.equal(stats.connectCount, stats.releaseCount);
      assert.equal(stats.activeClients, 0);

      return 'Same-org contract+versions loaded with 2 scoped queries; cross-tenant denied with 0 leaks; client released on error';
    }
  );

  // 7. JsonFileStorageAdapter regression protection on isolated temp file
  await runCheck(
    'JsonFileStorageAdapter transact/getOrgContracts/getOrgContract remain unchanged on isolated temp storage',
    async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'streamsplit-7b2b3-json-'));
      const tmpFile = path.join(tmpDir, 'product_db.json');
      try {
        await runWithProductDbFile(tmpFile, async () => {
          const jsonAdapter = new JsonFileStorageAdapter();
          await jsonAdapter.initialize();
          await jsonAdapter.transact((db) => {
            db.contracts.push({
              id: 'CTR-JSON-1',
              org_id: 'ORG-JSON-A',
              contract_code: 'SS-J1',
              title: 'JSON Contract',
              counterparty: 'CP',
              contract_type: 'creator_studio',
              currency: 'USD',
              status: 'DRAFT',
              created_by: 'USR-1',
              created_by_email: 'a@example.com',
              created_at: '2026-11-26T00:00:00.000Z',
              updated_at: '2026-11-26T00:00:00.000Z',
              submitted_for_review_at: null,
              submitted_by: null,
              approved_at: null,
              approved_by: null,
              rejected_at: null,
              rejected_by: null,
              rejection_reason: null,
              last_error: null,
              current_version_number: 1,
              versions: [],
            });
          });
          assert.equal((await jsonAdapter.getOrgContracts('ORG-JSON-A')).length, 1);
          assert.equal((await jsonAdapter.getOrgContracts('ORG-JSON-B')).length, 0);
          assert.equal((await jsonAdapter.getOrgContract('ORG-JSON-A', 'CTR-JSON-1'))?.id, 'CTR-JSON-1');
          assert.equal(await jsonAdapter.getOrgContract('ORG-JSON-B', 'CTR-JSON-1'), null);
        });
        return `JsonFileStorageAdapter unchanged (schema_version=${CURRENT_SCHEMA_VERSION})`;
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  );

  // 8. Production JSON files untouched
  await runCheck('Production JSON data files remained byte-for-byte untouched', () => {
    assert.equal(sha256File(prodLedgerPath), prodLedgerHashBefore);
    assert.equal(sha256File(prodDbPath), prodDbHashBefore);
    return 'audit_ledger.json & streamsplit_product_db.json untouched';
  });

  const passedCount = results.filter((r) => r.passed).length;
  console.log(`\nPhase 7B.2b3 Verification Summary: ${passedCount}/${results.length} checks passed.`);
  if (passedCount !== results.length) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('Fatal error in phase7b_postgres_concurrency_and_isolation.ts:', err);
  process.exit(1);
});
