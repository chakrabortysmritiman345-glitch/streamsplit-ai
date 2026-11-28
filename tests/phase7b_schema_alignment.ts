import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  CURRENT_SCHEMA_VERSION,
  MIGRATION_DEFINITIONS,
  runMigrations,
} from '../server/storage/migrations.ts';
import {
  PostgresStorageAdapter,
  type PgPoolLike,
} from '../server/storage/postgresAdapter.ts';
import type { ProductDatabaseSchema } from '../server/storage/types.ts';
import type { IdentityProviderType } from '../src/types/streamsplit.ts';

interface CheckResult {
  name: string;
  mode: 'MOCKED_PG_SQL' | 'SQL_INSPECTION' | 'REAL_JSON_MIGRATION';
  passed: boolean;
  detail: string;
}

const results: CheckResult[] = [];

async function runCheck(
  name: string,
  mode: CheckResult['mode'],
  fn: () => Promise<string> | string
) {
  try {
    const detail = await fn();
    results.push({ name, mode, passed: true, detail });
    console.log(`  PASS  [${mode}] ${name} — ${detail}`);
  } catch (err) {
    const detail = (err as Error).message;
    results.push({ name, mode, passed: false, detail });
    console.error(`  FAIL  [${mode}] ${name} — ${detail}`);
  }
}

function createMockMigrationPool(preAppliedVersions: number[] = []) {
  const executedSql: string[] = [];
  const appliedOrder: number[] = [];
  const appliedVersions = new Set<number>(preAppliedVersions);

  const queryFn = async <R = Record<string, unknown>>(sql: string, params?: unknown[]) => {
    executedSql.push(sql);
    if (sql.includes('SELECT 1 AS ok')) {
      return { rows: [{ ok: 1 }] as unknown as R[] };
    }
    if (sql.includes('SELECT version FROM schema_migrations')) {
      return {
        rows: Array.from(appliedVersions)
          .sort((a, b) => a - b)
          .map((v) => ({ version: v })) as unknown as R[],
      };
    }
    if (sql.includes('INSERT INTO schema_migrations') && params?.[0] !== undefined) {
      const ver = Number(params[0]);
      if (!appliedVersions.has(ver)) {
        appliedVersions.add(ver);
        appliedOrder.push(ver);
      }
      return { rows: [] as R[] };
    }
    if (sql.includes('MAX(version)')) {
      const maxVer = appliedVersions.size > 0 ? Math.max(...Array.from(appliedVersions)) : 0;
      return { rows: [{ max_ver: maxVer }] as unknown as R[] };
    }
    if (sql.includes('COUNT(*)')) {
      return { rows: [{ cnt: appliedVersions.size }] as unknown as R[] };
    }
    return { rows: [] as R[] };
  };

  const pool: PgPoolLike = {
    query: queryFn,
    async connect() {
      return { query: queryFn, release() {} };
    },
    async end() {},
  };

  return { pool, executedSql, appliedOrder, appliedVersions };
}

async function main() {
  console.log('\n=== StreamSplit AI Phase 7B.1: PostgreSQL Schema Alignment Verification ===');
  console.log('Note: No live PostgreSQL / Cloud SQL instance is connected. SQL checks use');
  console.log('mocked PgPoolLike migration execution + deterministic SQL inspection.\n');

  const realLedgerPath = path.resolve(process.cwd(), 'data', 'audit_ledger.json');
  const realProductDbPath = path.resolve(process.cwd(), 'data', 'streamsplit_product_db.json');
  const ledgerBefore = fs.existsSync(realLedgerPath) ? fs.readFileSync(realLedgerPath, 'utf-8') : null;
  const productBefore = fs.existsSync(realProductDbPath)
    ? fs.readFileSync(realProductDbPath, 'utf-8')
    : null;

  const sql001 = fs.readFileSync(
    path.resolve(process.cwd(), 'server/db/migrations/001_initial_schema.sql'),
    'utf-8'
  );
  const sql002 = fs.readFileSync(
    path.resolve(process.cwd(), 'server/db/migrations/002_phase6_hardening.sql'),
    'utf-8'
  );
  const sql003 = fs.readFileSync(
    path.resolve(process.cwd(), 'server/db/migrations/003_phase7_auth_identity.sql'),
    'utf-8'
  );
  const sql004 = fs.readFileSync(
    path.resolve(process.cwd(), 'server/db/migrations/004_phase7b_postgres_alignment.sql'),
    'utf-8'
  );
  const sql005 = fs.readFileSync(
    path.resolve(process.cwd(), 'server/db/migrations/005_phase7b_webhook_provider.sql'),
    'utf-8'
  );

  // 1. Migration ordering & version tracking (fresh DB 0 -> 5, v3 -> 5, and v4 -> 5 upgrade)
  await runCheck(
    'Fresh PostgreSQL initialization applies migrations 001..005 in strict order and tracks schema_version=5',
    'MOCKED_PG_SQL',
    async () => {
      assert.equal(CURRENT_SCHEMA_VERSION, 5);
      assert.deepEqual(
        MIGRATION_DEFINITIONS.map((m) => m.version),
        [1, 2, 3, 4, 5]
      );
      assert.equal(
        MIGRATION_DEFINITIONS[3].sqlFile,
        'server/db/migrations/004_phase7b_postgres_alignment.sql'
      );
      assert.equal(
        MIGRATION_DEFINITIONS[4].sqlFile,
        'server/db/migrations/005_phase7b_webhook_provider.sql'
      );

      const mock = createMockMigrationPool([]);
      const adapter = new PostgresStorageAdapter(mock.pool);
      await adapter.initialize();
      assert.deepEqual(mock.appliedOrder, [1, 2, 3, 4, 5]);

      const health = await adapter.healthCheck();
      assert.equal(health.schema_version, 5);
      assert.equal(health.migrations_applied, 5);

      // Re-initializing an already-migrated v5 database must be a no-op
      const sqlCountBefore = mock.executedSql.length;
      await adapter.initialize();
      const newMigrationInserts = mock.executedSql
        .slice(sqlCountBefore)
        .filter((s) => s.includes('INSERT INTO schema_migrations'));
      assert.equal(newMigrationInserts.length, 0);
      await adapter.close();

      return 'applied [1,2,3,4,5], health.schema_version=5, repeat init is no-op';
    }
  );

  await runCheck(
    'Existing v3 PostgreSQL database upgrades safely to v5 without re-running 001..003',
    'MOCKED_PG_SQL',
    async () => {
      const mock = createMockMigrationPool([1, 2, 3]);
      const adapter = new PostgresStorageAdapter(mock.pool);
      await adapter.initialize();

      assert.deepEqual(mock.appliedOrder, [4, 5]);
      assert.ok(
        mock.executedSql.some((s) => s.includes('auth_sessions_provider_check')),
        'Expected migration 004 SQL to execute'
      );
      assert.ok(
        mock.executedSql.some((s) => s.includes('ADD COLUMN IF NOT EXISTS provider')),
        'Expected migration 005 SQL to execute'
      );
      assert.ok(
        !mock.executedSql.some((s) => s.includes('CREATE TABLE IF NOT EXISTS users')),
        'Must not re-run 001_initial_schema.sql'
      );
      assert.ok(
        !mock.executedSql.some((s) => s.includes('CREATE TABLE IF NOT EXISTS webhook_audits')),
        'Must not re-run 002_phase6_hardening.sql'
      );
      assert.ok(
        !mock.executedSql.some((s) => s.includes('CREATE TABLE IF NOT EXISTS auth_sessions')),
        'Must not re-run 003_phase7_auth_identity.sql'
      );

      const health = await adapter.healthCheck();
      assert.equal(health.schema_version, 5);
      assert.equal(health.migrations_applied, 5);
      await adapter.close();

      return 'migrations [4,5] executed on v3 DB -> v5 without re-running 001..003';
    }
  );

  await runCheck(
    'Existing v4 PostgreSQL database applies ONLY migration 005 to reach v5',
    'MOCKED_PG_SQL',
    async () => {
      const mock = createMockMigrationPool([1, 2, 3, 4]);
      const adapter = new PostgresStorageAdapter(mock.pool);
      await adapter.initialize();

      assert.deepEqual(mock.appliedOrder, [5]);
      assert.ok(
        mock.executedSql.some((s) => s.includes('ADD COLUMN IF NOT EXISTS provider')),
        'Expected migration 005 SQL to execute'
      );
      assert.ok(
        !mock.executedSql.some((s) => s.includes('auth_sessions_provider_check')),
        'Must not re-run 004_phase7b_postgres_alignment.sql'
      );
      assert.ok(
        !mock.executedSql.some((s) => s.includes('CREATE TABLE IF NOT EXISTS users')),
        'Must not re-run 001_initial_schema.sql'
      );

      const health = await adapter.healthCheck();
      assert.equal(health.schema_version, 5);
      assert.equal(health.migrations_applied, 5);
      await adapter.close();

      return 'only migration 005 executed on v4 DB -> v5';
    }
  );

  await runCheck(
    'Migration 005 adds webhook_audits.provider TEXT NOT NULL DEFAULT \'unknown\' without modifying 002',
    'SQL_INSPECTION',
    () => {
      assert.ok(
        !sql002.includes('provider TEXT'),
        'Migration 002 must remain unmodified'
      );
      assert.ok(
        /ALTER TABLE webhook_audits\s+ADD COLUMN IF NOT EXISTS provider TEXT NOT NULL DEFAULT 'unknown'\s*;/i.test(
          sql005
        ),
        "Migration 005 must add webhook_audits.provider TEXT NOT NULL DEFAULT 'unknown' safely with IF NOT EXISTS"
      );
      return "webhook_audits.provider TEXT NOT NULL DEFAULT 'unknown' verified (idempotent ADD COLUMN IF NOT EXISTS)";
    }
  );

  // 2. Provider values accepted by the aligned schema
  await runCheck(
    'Migration 004 aligns auth_sessions.provider CHECK & users.auth_providers default with TypeScript',
    'SQL_INSPECTION',
    () => {
      // Confirm 003 was NOT rewritten
      assert.ok(
        sql003.includes("CHECK (provider IN ('firebase', 'oidc', 'local_scrypt'))"),
        'Migration 003 must remain unmodified'
      );

      // Parse CHECK clause in 004
      assert.ok(
        /ALTER TABLE auth_sessions\s+DROP CONSTRAINT IF EXISTS auth_sessions_provider_check/i.test(sql004),
        'Migration 004 must drop existing auth_sessions_provider_check'
      );
      const checkMatch = sql004.match(
        /ADD CONSTRAINT auth_sessions_provider_check\s+CHECK\s*\(\s*provider\s+IN\s*\(([^)]+)\)\s*\)/i
      );
      assert.ok(checkMatch, 'Migration 004 must add auth_sessions_provider_check');

      const allowedProviders = new Set(
        checkMatch[1]
          .split(',')
          .map((token) => token.trim().replace(/^'|'$/g, ''))
      );

      const tsProviders: IdentityProviderType[] = ['firebase', 'local_legacy', 'enterprise_oidc'];
      const allExpectedProviders = [...tsProviders, 'oidc', 'local_scrypt'];
      for (const p of allExpectedProviders) {
        assert.ok(allowedProviders.has(p), `Provider "${p}" must be accepted by CHECK constraint`);
      }
      assert.equal(allowedProviders.has('unknown_idp'), false, 'Unknown provider must be rejected');

      assert.ok(
        /ALTER TABLE users\s+ALTER COLUMN auth_providers SET DEFAULT '\["local_legacy"\]'::jsonb/i.test(
          sql004
        ),
        'Migration 004 must align users.auth_providers default to ["local_legacy"]'
      );

      return `accepted=[${Array.from(allowedProviders).join(', ')}], users.auth_providers default=["local_legacy"]`;
    }
  );

  // 3. Case-insensitive email uniqueness
  await runCheck(
    'Migration 004 adds normalized case-insensitive unique email index on users',
    'SQL_INSPECTION',
    () => {
      assert.ok(
        /CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_ci_unique\s+ON users\s*\(\s*LOWER\(\s*TRIM\(\s*email\s*\)\s*\)\s*\)/i.test(
          sql004
        ),
        'Expected case-insensitive unique index on users(LOWER(TRIM(email)))'
      );

      // Simulate index key normalization
      const normalizeEmail = (e: string) => e.trim().toLowerCase();
      const indexKeys = new Set<string>();
      const insertEmail = (e: string) => {
        const k = normalizeEmail(e);
        if (indexKeys.has(k)) throw new Error('23505: duplicate key value violates unique constraint idx_users_email_ci_unique');
        indexKeys.add(k);
      };
      insertEmail('Finance@Studio.Example');
      assert.throws(() => insertEmail('  finance@studio.example  '), /23505/);
      insertEmail('admin@studio.example');

      return 'LOWER(TRIM(email)) unique index blocks mixed-case/whitespace duplicates';
    }
  );

  // 4. Case-insensitive payment-reference uniqueness
  await runCheck(
    'Migration 004 replaces case-sensitive payment_reference index with normalized case-insensitive partial unique index',
    'SQL_INSPECTION',
    () => {
      assert.ok(
        /DROP INDEX IF EXISTS idx_calculations_org_payment_ref_unique/i.test(sql004),
        'Migration 004 must drop old case-sensitive payment_reference unique index'
      );
      assert.ok(
        /CREATE UNIQUE INDEX IF NOT EXISTS idx_calculations_org_payment_ref_ci_unique\s+ON calculations\s*\(\s*org_id\s*,\s*LOWER\(\s*TRIM\(\s*payment_reference\s*\)\s*\)\s*\)\s+WHERE payment_reference IS NOT NULL AND length\(\s*TRIM\(\s*payment_reference\s*\)\s*\)\s*>\s*0/i.test(
          sql004
        ),
        'Expected normalized partial unique index on calculations(org_id, LOWER(TRIM(payment_reference)))'
      );

      // Simulate partial unique index semantics
      const keys = new Set<string>();
      const insertPaymentRef = (orgId: string, ref: string | null) => {
        if (ref === null || ref.trim().length === 0) return; // partial index excludes NULL/blank
        const key = `${orgId}::${ref.trim().toLowerCase()}`;
        if (keys.has(key)) throw new Error('23505: duplicate payment_reference');
        keys.add(key);
      };

      insertPaymentRef('ORG-A', null);
      insertPaymentRef('ORG-A', null);
      insertPaymentRef('ORG-A', 'WIRE-2026-8801');
      assert.throws(() => insertPaymentRef('ORG-A', '  wire-2026-8801 '), /23505/);
      insertPaymentRef('ORG-B', 'wire-2026-8801'); // different org allowed

      return 'case-insensitive per-org payment_reference uniqueness verified (NULLs & other orgs allowed)';
    }
  );

  // 5. All CHAR(64) hash columns converted to TEXT using RTRIM()
  await runCheck(
    'Migration 004 converts all 12 CHAR(64) hash columns from 001..003 to TEXT preserving unpadded values',
    'SQL_INSPECTION',
    () => {
      // Enumerate every CHAR(64) column across 001..003 dynamically so none can be missed
      const combinedPrior = [
        { file: '001', sql: sql001 },
        { file: '002', sql: sql002 },
        { file: '003', sql: sql003 },
      ];
      const char64Columns: Array<{ table: string; column: string }> = [];
      for (const item of combinedPrior) {
        let currentTable = '';
        for (const line of item.sql.split('\n')) {
          const tblMatch = line.match(/CREATE TABLE IF NOT EXISTS\s+([a-z0-9_]+)/i);
          if (tblMatch) currentTable = tblMatch[1];
          const colMatch = line.match(/^\s+([a-z0-9_]+)\s+CHAR\(64\)/i);
          if (colMatch && currentTable) {
            char64Columns.push({ table: currentTable, column: colMatch[1] });
          }
        }
      }

      assert.equal(char64Columns.length, 12, `Expected 12 CHAR(64) hash columns across 001..003, found ${char64Columns.length}`);

      for (const { table, column } of char64Columns) {
        const tableBlockRegex = new RegExp(
          `ALTER TABLE ${table}[\\s\\S]*?ALTER COLUMN ${column} TYPE TEXT USING RTRIM\\(${column}\\)`,
          'i'
        );
        assert.ok(
          tableBlockRegex.test(sql004),
          `Missing TEXT/RTRIM conversion in 004 for ${table}.${column}`
        );
      }

      // Verify RTRIM conversion behavior for 64-char SHA-256, shorter values, and NULL
      const pgRtrim = (val: string | null) => (val === null ? null : val.replace(/ +$/, ''));
      const fullSha256 = 'a'.repeat(64);
      const paddedShort = 'sentinel_hash'.padEnd(64, ' ');
      assert.equal(pgRtrim(fullSha256), fullSha256);
      assert.equal(pgRtrim(paddedShort), 'sentinel_hash');
      assert.equal(pgRtrim(null), null);

      return `all ${char64Columns.length} CHAR(64) hash columns across 7 tables converted to TEXT via RTRIM()`;
    }
  );

  // 6. Existing JSON migration compatibility (v0 -> v5, v3 -> v5, v4 -> v5, v5 -> v5)
  await runCheck(
    'JSON runMigrations() non-destructively upgrades v0, v3, and v4 snapshots to schema_version=5',
    'REAL_JSON_MIGRATION',
    () => {
      const v0 = {
        users: [
          {
            id: 'USR-V0',
            email: 'v0@studio.example',
            name: 'V0 User',
            password_hash: 'h0',
            password_salt: 's0',
            created_at: '2026-01-01T00:00:00.000Z',
          },
        ],
        organisations: [{ id: 'ORG-V0', name: 'V0 Org' }],
        contracts: [{ id: 'CTR-V0', org_id: 'ORG-V0' }],
        calculations: [{ id: 'CALC-V0', org_id: 'ORG-V0', rules_hash: 'b'.repeat(64) }],
      } as unknown as Partial<ProductDatabaseSchema>;

      const m0 = runMigrations(v0);
      assert.equal(m0.migrated, true);
      assert.equal(m0.fromVersion, 0);
      assert.equal(m0.toVersion, 5);
      assert.equal(m0.db.users[0].id, 'USR-V0');
      assert.deepEqual(m0.db.users[0].auth_providers, ['local_legacy']);
      assert.equal(m0.db.calculations[0].rules_hash, 'b'.repeat(64));
      assert.deepEqual(
        m0.db.migrations_applied.map((x) => x.version),
        [1, 2, 3, 4, 5]
      );

      const v3: Partial<ProductDatabaseSchema> = {
        schema_version: 3,
        migrations_applied: MIGRATION_DEFINITIONS.slice(0, 3).map((m) => ({
          version: m.version,
          name: m.name,
          applied_at: '2026-11-27T00:00:00.000Z',
        })),
        users: m0.db.users,
        organisations: m0.db.organisations,
        memberships: [],
        pending_invites: [],
        contracts: m0.db.contracts,
        calculations: m0.db.calculations,
        webhook_audits: [],
        idempotency_records: [],
        auth_sessions: [
          {
            id: 'SES-1',
            session_token_hash: 'c'.repeat(64),
            user_id: 'USR-V0',
            provider: 'local_legacy',
            firebase_uid: null,
            csrf_token: 'csrf_123',
            mfa_verified: false,
            mfa_factors: [],
            auth_time: '2026-11-27T00:00:00.000Z',
            created_at: '2026-11-27T00:00:00.000Z',
            expires_at: '2026-11-28T00:00:00.000Z',
            revoked_at: null,
            revocation_reason: null,
            last_reauth_at: null,
            ip_hint: null,
            user_agent_hint: null,
          },
        ],
        activity_events: [],
      };

      const m3 = runMigrations(v3);
      assert.equal(m3.migrated, true);
      assert.equal(m3.fromVersion, 3);
      assert.equal(m3.toVersion, 5);
      assert.equal(m3.db.auth_sessions.length, 1);
      assert.equal(m3.db.auth_sessions[0].provider, 'local_legacy');
      assert.deepEqual(
        m3.db.migrations_applied.map((x) => x.version),
        [1, 2, 3, 4, 5]
      );

      const v4 = {
        ...v3,
        schema_version: 4,
        migrations_applied: MIGRATION_DEFINITIONS.slice(0, 4).map((m) => ({
          version: m.version,
          name: m.name,
          applied_at: '2026-11-27T00:00:00.000Z',
        })),
        webhook_audits: [
          {
            id: 'WBA-LEGACY-NO-PROVIDER',
            org_id: 'ORG-V0',
            contract_record_id: 'CTR-V0',
            contract_code: 'SS-001',
            version_number: 1,
            webhook_id: 'wh-1',
            payload_hash: 'd'.repeat(64),
            audit: {},
            model_id: 'gemini-4-hydrogen',
            telemetry: {},
            ledger_entry_hash: 'e'.repeat(64),
            audited_by: 'v0@studio.example',
            audited_at: '2026-11-27T00:00:00.000Z',
          },
          {
            id: 'WBA-EXISTING-PROVIDER',
            org_id: 'ORG-V0',
            contract_record_id: 'CTR-V0',
            contract_code: 'SS-001',
            version_number: 1,
            webhook_id: 'wh-2',
            provider: 'stripe_connect',
            payload_hash: 'f'.repeat(64),
            audit: {},
            model_id: 'gemini-4-hydrogen',
            telemetry: {},
            ledger_entry_hash: '0'.repeat(64),
            audited_by: 'v0@studio.example',
            audited_at: '2026-11-27T00:00:00.000Z',
          },
        ],
      } as unknown as Partial<ProductDatabaseSchema>;

      const m4 = runMigrations(v4);
      assert.equal(m4.migrated, true);
      assert.equal(m4.fromVersion, 4);
      assert.equal(m4.toVersion, 5);
      assert.equal(m4.db.webhook_audits[0].provider, 'unknown');
      assert.equal(m4.db.webhook_audits[1].provider, 'stripe_connect');
      assert.deepEqual(
        m4.db.migrations_applied.map((x) => x.version),
        [1, 2, 3, 4, 5]
      );

      // Re-running on v5 is an idempotent no-op
      const m5 = runMigrations(m4.db);
      assert.equal(m5.migrated, false);
      assert.equal(m5.toVersion, 5);

      return 'v0->v5, v3->v5, v4->v5 preserved all records & defaulted missing webhook provider; v5->v5 is idempotent no-op';
    }
  );

  // 7. Verify production data files untouched
  await runCheck(
    'Production JSON data files remained byte-for-byte untouched',
    'REAL_JSON_MIGRATION',
    () => {
      const ledgerAfter = fs.existsSync(realLedgerPath) ? fs.readFileSync(realLedgerPath, 'utf-8') : null;
      const productAfter = fs.existsSync(realProductDbPath)
        ? fs.readFileSync(realProductDbPath, 'utf-8')
        : null;
      assert.equal(ledgerAfter, ledgerBefore, 'Real audit_ledger.json changed!');
      assert.equal(productAfter, productBefore, 'Real streamsplit_product_db.json changed!');
      return 'audit_ledger.json & streamsplit_product_db.json untouched';
    }
  );

  const failed = results.filter((r) => !r.passed);
  console.log(`\nPhase 7B.1 Verification Summary: ${results.length - failed.length}/${results.length} checks passed.\n`);
  if (failed.length > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Phase 7B.1 test runner fatal error:', err);
  process.exit(1);
});
