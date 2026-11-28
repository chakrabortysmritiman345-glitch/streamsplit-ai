import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  JsonFileStorageAdapter,
  runWithProductDbFile,
} from '../server/storage/jsonAdapter.ts';
import { CURRENT_SCHEMA_VERSION } from '../server/storage/migrations.ts';
import {
  PostgresStorageAdapter,
  type PgClientLike,
  type PgPoolLike,
} from '../server/storage/postgresAdapter.ts';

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

function createFixtureRows(): Record<string, Record<string, unknown>[]> {
  return {
    schema_migrations: [
      {
        version: 1,
        name: 'initial_phase5_product_schema',
        applied_at: new Date('2026-11-27T08:00:00.000Z'),
      },
    ],
    users: [
      {
        id: 'USR-7B1',
        email: 'finance@studio.example',
        name: 'Finance Lead',
        password_hash: 'hash_hex',
        password_salt: 'salt_hex',
        created_at: new Date('2026-11-20T10:15:30.000Z'),
        account_status: 'ACTIVE',
        email_verified: true,
        firebase_uid: 'fb_uid_7b1',
        oidc_subject: null,
        auth_providers: JSON.stringify(['firebase', 'local_legacy']),
        migration_status: 'MIGRATED_FIREBASE',
        mfa_enrolled: true,
        mfa_factors: JSON.stringify(['totp']),
        sessions_revoked_before: null,
        last_login_at: '2026-11-27 07:30:00+00',
        last_reauth_at: new Date('2026-11-27T07:45:00.000Z'),
      },
    ],
    organisations: [
      {
        id: 'ORG-7B1',
        name: 'Northstar Studio',
        slug: 'northstar-studio',
        org_type: 'studio',
        is_sandbox: false,
        created_by: 'USR-7B1',
        created_at: new Date('2026-11-20T10:16:00.000Z'),
      },
    ],
    org_memberships: [
      {
        id: 'MEM-7B1',
        org_id: 'ORG-7B1',
        user_id: 'USR-7B1',
        user_email: 'finance@studio.example',
        user_name: 'Finance Lead',
        role: 'ADMIN',
        membership_status: 'ACTIVE',
        invited_by: 'USR-7B1',
        joined_at: new Date('2026-11-20T10:16:00.000Z'),
      },
    ],
    pending_invites: [
      {
        id: 'INV-7B1',
        org_id: 'ORG-7B1',
        email: 'reviewer@studio.example',
        name: 'Reviewer',
        role: 'REVIEWER',
        invited_by: 'USR-7B1',
        created_at: new Date('2026-11-21T09:00:00.000Z'),
      },
    ],
    contracts: [
      {
        id: 'CTR-7B1',
        org_id: 'ORG-7B1',
        contract_code: 'SS-7B1-001',
        title: 'Creator Distribution Agreement',
        counterparty: 'Aria Vance',
        contract_type: 'creator_studio',
        currency: 'USD   ', // CHAR(3) padded value
        status: 'APPROVED',
        created_by: 'USR-7B1',
        created_by_email: 'finance@studio.example',
        created_at: new Date('2026-11-21T12:00:00.000Z'),
        updated_at: new Date('2026-11-22T12:00:00.000Z'),
        submitted_for_review_at: new Date('2026-11-21T14:00:00.000Z'),
        submitted_by: 'USR-7B1',
        approved_at: new Date('2026-11-22T12:00:00.000Z'),
        approved_by: 'USR-7B1',
        rejected_at: null,
        rejected_by: null,
        rejection_reason: null,
        last_error: null,
        current_version_number: 2,
      },
      {
        id: 'CTR-7B2',
        org_id: 'ORG-7B1',
        contract_code: 'SS-7B1-002',
        title: 'SaaS Partnership Agreement',
        counterparty: 'Apex Partners',
        contract_type: 'saas_partnership',
        currency: ' EUR ',
        status: 'DRAFT',
        created_by: 'USR-7B1',
        created_by_email: 'finance@studio.example',
        created_at: new Date('2026-11-23T12:00:00.000Z'),
        updated_at: new Date('2026-11-23T12:00:00.000Z'),
        submitted_for_review_at: null,
        submitted_by: null,
        approved_at: null,
        approved_by: null,
        rejected_at: null,
        rejected_by: null,
        rejection_reason: null,
        last_error: null,
        current_version_number: 1,
      },
    ],
    // Intentionally return versions out of order across 2 parent contracts to test grouping & sorting
    contract_versions: [
      {
        id: 'CV-ROW-EXISTING-2',
        org_id: 'ORG-7B1',
        contract_record_id: 'CTR-7B1',
        version_number: 2,
        created_at: new Date('2026-11-22T11:00:00.000Z'),
        created_by: 'USR-7B1',
        created_by_email: 'finance@studio.example',
        change_summary: 'Amendment 1.1',
        is_amendment: true,
        original_file_name: 'v2.txt',
        original_text: 'Updated 4% platform fee.',
        has_pdf_attachment: false,
        pdf_sha256: null,
        status: 'APPROVED',
        rules_graph: JSON.stringify({ contract_id: 'SS-7B1-001', approved: true }),
        rules_hash: `${'a'.repeat(64)}   `,
        compile_error: null,
        telemetry: JSON.stringify({ model_id: 'gemini-4-neon', total_tokens: 410 }),
      },
      {
        id: 'CV-ROW-EXISTING-3',
        org_id: 'ORG-7B1',
        contract_record_id: 'CTR-7B2',
        version_number: 1,
        created_at: new Date('2026-11-23T12:00:00.000Z'),
        created_by: 'USR-7B1',
        created_by_email: 'finance@studio.example',
        change_summary: 'Initial draft',
        is_amendment: false,
        original_file_name: 'saas.txt',
        original_text: 'Draft text.',
        has_pdf_attachment: true,
        pdf_sha256: 'b'.repeat(64),
        status: 'DRAFT',
        rules_graph: null,
        rules_hash: null,
        compile_error: null,
        telemetry: null,
      },
      {
        id: 'CV-ROW-EXISTING-1',
        org_id: 'ORG-7B1',
        contract_record_id: 'CTR-7B1',
        version_number: 1,
        created_at: new Date('2026-11-21T12:00:00.000Z'),
        created_by: 'USR-7B1',
        created_by_email: 'finance@studio.example',
        change_summary: 'Initial upload',
        is_amendment: false,
        original_file_name: 'v1.txt',
        original_text: 'Original 5% platform fee.',
        has_pdf_attachment: false,
        pdf_sha256: null,
        status: 'NEEDS_REVIEW',
        rules_graph: { contract_id: 'SS-7B1-001', approved: false },
        rules_hash: 'c'.repeat(64),
        compile_error: null,
        telemetry: null,
      },
    ],
    calculations: [
      {
        id: 'CALC-7B1',
        org_id: 'ORG-7B1',
        contract_record_id: 'CTR-7B1',
        contract_code: 'SS-7B1-001',
        contract_title: 'Creator Distribution Agreement',
        version_number: 2,
        rules_hash: 'a'.repeat(64),
        period_label: '2026-11',
        period_start: new Date('2026-11-01T00:00:00.000Z'), // pg DATE as Date object
        period_end: '2026-11-30T00:00:00.000Z', // pg DATE as ISO string
        inputs: JSON.stringify({ gross_revenue: '12000.00', rounding_mode: 'ROUND_HALF_EVEN' }),
        result: { gross_revenue: '12000.00', net_distributable_revenue: '11520.00' },
        payout_status: 'PAYMENT_CONFIRMED',
        payment_reference: 'WIRE-2026-7B1',
        paid_confirmed_at: new Date('2026-11-26T16:00:00.000Z'),
        paid_confirmed_by: 'USR-7B1',
        calculated_by: 'USR-7B1',
        calculated_by_email: 'finance@studio.example',
        calculated_at: new Date('2026-11-25T16:00:00.000Z'),
        ledger_entry_hash: 'd'.repeat(64),
      },
    ],
    webhook_audits: [
      {
        id: 'WBA-7B1',
        org_id: 'ORG-7B1',
        contract_record_id: 'CTR-7B1',
        contract_code: 'SS-7B1-001',
        version_number: 2,
        webhook_id: 'wh-7b1-001',
        provider: 'stripe_connect',
        payload_hash: 'e'.repeat(64),
        audit: JSON.stringify({ audit_id: 'AUD-1', status: 'MATCHED' }),
        model_id: 'gemini-4-hydrogen',
        telemetry: JSON.stringify({ total_tokens: 215 }),
        ledger_entry_hash: 'f'.repeat(64),
        audited_by: 'finance@studio.example',
        audited_at: new Date('2026-11-26T18:00:00.000Z'),
      },
    ],
    idempotency_records: [
      {
        id: 'IDEM-7B1',
        org_id: 'ORG-7B1',
        operation: 'calculate_payout',
        idempotency_key: 'idem-7b1-key',
        request_hash: '1'.repeat(64),
        status_code: 201,
        response_body: JSON.stringify({ calculation: { id: 'CALC-7B1' } }),
        created_at: new Date('2026-11-25T16:00:00.000Z'),
      },
    ],
    auth_sessions: [
      {
        id: 'SES-7B1',
        session_token_hash: '2'.repeat(64),
        user_id: 'USR-7B1',
        provider: 'firebase',
        firebase_uid: 'fb_uid_7b1',
        csrf_token: 'csrf_token_value',
        mfa_verified: true,
        mfa_factors: JSON.stringify(['totp']),
        auth_time: new Date('2026-11-27T07:30:00.000Z'),
        created_at: new Date('2026-11-27T07:30:00.000Z'),
        expires_at: new Date('2026-11-28T07:30:00.000Z'),
        revoked_at: null,
        revocation_reason: null,
        last_reauth_at: new Date('2026-11-27T07:45:00.000Z'),
        ip_hint: 'abc123',
        user_agent_hint: 'Mozilla/5.0',
      },
    ],
    activity_events: [
      {
        id: 'ACT-7B1',
        org_id: 'ORG-7B1',
        contract_record_id: 'CTR-7B1',
        contract_code: 'SS-7B1-001',
        version_number: 2,
        event_type: 'CALCULATION_RECORDED',
        actor_user_id: 'USR-7B1',
        actor_email: 'finance@studio.example',
        actor_role: 'ADMIN',
        summary: 'Recorded payout calculation',
        source_clauses: null, // tests safe empty-array default for JSONB
        ledger_entry_hash: 'd'.repeat(64),
        timestamp: new Date('2026-11-25T16:00:05.000Z'),
      },
    ],
  };
}

function matchTableFromSelect(sql: string): string | null {
  const m = sql.match(/FROM\s+([a-z_]+)/i);
  return m ? m[1] : null;
}

async function main() {
  console.log('\n=== StreamSplit AI Phase 7B.2b1: PostgreSQL Transactional Reads & Row Normalization ===');
  console.log('Note: Tests use mocked PgClientLike / PgPoolLike (no live PostgreSQL required).\n');

  const realLedgerPath = path.resolve(process.cwd(), 'data', 'audit_ledger.json');
  const realProductDbPath = path.resolve(process.cwd(), 'data', 'streamsplit_product_db.json');
  const ledgerBefore = fs.existsSync(realLedgerPath) ? fs.readFileSync(realLedgerPath, 'utf-8') : null;
  const productBefore = fs.existsSync(realProductDbPath)
    ? fs.readFileSync(realProductDbPath, 'utf-8')
    : null;

  const fixtures = createFixtureRows();

  // 1. readStateOnClient executes all 12 SELECT statements strictly on the supplied client & never touches pool
  await runCheck(
    'readStateOnClient(client) executes all 12 SELECT queries only on supplied client and never accesses pool',
    async () => {
      let poolQueryCalls = 0;
      let poolConnectCalls = 0;

      const failingPool: PgPoolLike = {
        async query() {
          poolQueryCalls += 1;
          throw new Error('readStateOnClient must NEVER call pool.query');
        },
        async connect() {
          poolConnectCalls += 1;
          throw new Error('readStateOnClient must NEVER call pool.connect');
        },
        async end() {},
      };

      const clientQueries: string[] = [];
      const mockClient: PgClientLike = {
        async query<R>(sql: string) {
          clientQueries.push(sql);
          const table = matchTableFromSelect(sql);
          const rows = table && fixtures[table] ? fixtures[table] : [];
          return { rows: rows as unknown as R[] };
        },
        release() {},
      };

      const adapter = new PostgresStorageAdapter(failingPool);
      const state = await adapter.readStateOnClient(mockClient);

      assert.equal(poolQueryCalls, 0, 'pool.query must not be called');
      assert.equal(poolConnectCalls, 0, 'pool.connect must not be called');
      assert.equal(clientQueries.length, 12, `Expected 12 SELECT statements, got ${clientQueries.length}`);
      assert.ok(clientQueries.every((q) => q.trim().toUpperCase().startsWith('SELECT ')));

      const expectedTables = [
        'schema_migrations',
        'users',
        'organisations',
        'org_memberships',
        'pending_invites',
        'contracts',
        'contract_versions',
        'calculations',
        'webhook_audits',
        'idempotency_records',
        'auth_sessions',
        'activity_events',
      ];
      for (const tbl of expectedTables) {
        assert.ok(
          clientQueries.some((q) => matchTableFromSelect(q) === tbl),
          `Missing SELECT for table ${tbl}`
        );
      }
      assert.equal(state.schema_version, CURRENT_SCHEMA_VERSION);
      return '12/12 SELECTs ran on supplied client; 0 pool calls';
    }
  );

  // 2. TIMESTAMPTZ, DATE, CHAR(3) currency, JSONB, and contract-version grouping/ordering normalization
  await runCheck(
    'readStateOnClient normalizes TIMESTAMPTZ, DATE, CHAR(3) currency, JSONB, and contract versions accurately',
    async () => {
      const mockClient: PgClientLike = {
        async query<R>(sql: string) {
          const table = matchTableFromSelect(sql);
          const rows = table && fixtures[table] ? fixtures[table] : [];
          return { rows: rows as unknown as R[] };
        },
        release() {},
      };

      const adapter = new PostgresStorageAdapter();
      const state = await adapter.readStateOnClient(mockClient);

      // TIMESTAMPTZ normalization (Date objects & PG text strings -> ISO-8601 strings)
      assert.equal(state.migrations_applied[0].applied_at, '2026-11-27T08:00:00.000Z');
      assert.equal(state.users[0].created_at, '2026-11-20T10:15:30.000Z');
      assert.equal(state.users[0].last_login_at, '2026-11-27T07:30:00.000Z');
      assert.equal(state.users[0].last_reauth_at, '2026-11-27T07:45:00.000Z');
      assert.equal(state.users[0].sessions_revoked_before, null);
      assert.equal(state.auth_sessions[0].expires_at, '2026-11-28T07:30:00.000Z');
      assert.equal(state.activity_events[0].timestamp, '2026-11-25T16:00:05.000Z');

      // DATE normalization -> YYYY-MM-DD
      assert.equal(state.calculations[0].period_start, '2026-11-01');
      assert.equal(state.calculations[0].period_end, '2026-11-30');
      assert.equal(state.calculations[0].paid_confirmed_at, '2026-11-26T16:00:00.000Z');

      // CHAR(3) currency trimming
      const ctr1 = state.contracts.find((c) => c.id === 'CTR-7B1')!;
      const ctr2 = state.contracts.find((c) => c.id === 'CTR-7B2')!;
      assert.equal(ctr1.currency, 'USD');
      assert.equal(ctr2.currency, 'EUR');

      // JSONB normalization (both serialized string and parsed object/array + safe defaults)
      assert.deepEqual(state.users[0].auth_providers, ['firebase', 'local_legacy']);
      assert.deepEqual(state.users[0].mfa_factors, ['totp']);
      assert.equal(state.calculations[0].inputs.gross_revenue, '12000.00');
      assert.equal(state.calculations[0].result.net_distributable_revenue, '11520.00');
      assert.equal(state.webhook_audits[0].provider, 'stripe_connect');
      assert.equal(state.webhook_audits[0].audit.status, 'MATCHED');
      assert.deepEqual(state.idempotency_records[0].response_body, { calculation: { id: 'CALC-7B1' } });
      assert.deepEqual(state.activity_events[0].source_clauses, []);

      // Contract-version grouping, ordering & identifier consistency (no invented id field on ContractVersion)
      assert.equal(ctr1.versions.length, 2);
      assert.deepEqual(
        ctr1.versions.map((v) => v.version_number),
        [1, 2],
        'Versions under CTR-7B1 must be sorted ascending by version_number'
      );
      assert.equal(ctr1.versions[1].rules_hash, 'a'.repeat(64));
      assert.equal((ctr1.versions[1].rules_graph as unknown as Record<string, unknown>)?.approved, true);
      assert.equal('id' in ctr1.versions[0], false, 'Must preserve ContractVersion shape without inventing extra id fields');
      assert.equal(ctr2.versions.length, 1);
      assert.equal(ctr2.versions[0].version_number, 1);
      assert.equal(ctr2.versions[0].pdf_sha256, 'b'.repeat(64));

      return 'TIMESTAMPTZ, DATE, CHAR(3), JSONB, and version grouping/sorting verified';
    }
  );

  // 3. readStateAsync() acquires a client, delegates to readStateOnClient, and releases on success AND error
  await runCheck(
    'readStateAsync() acquires and releases its client on both success and query failure without pool.query reads',
    async () => {
      let connectCount = 0;
      let releaseCount = 0;
      let poolQueryCount = 0;
      let failNextRead = false;

      const mockPool: PgPoolLike = {
        async query() {
          poolQueryCount += 1;
          return { rows: [] };
        },
        async connect() {
          connectCount += 1;
          return {
            async query<R>(sql: string) {
              if (sql.includes('SELECT version FROM schema_migrations')) {
                return {
                  rows: [1, 2, 3, 4, 5].map((v) => ({ version: v })) as unknown as R[],
                };
              }
              if (failNextRead && sql.includes('FROM contracts')) {
                throw new Error('SIMULATED_READ_FAILURE');
              }
              const table = matchTableFromSelect(sql);
              const rows = table && fixtures[table] ? fixtures[table] : [];
              return { rows: rows as unknown as R[] };
            },
            release() {
              releaseCount += 1;
            },
          };
        },
        async end() {},
      };

      const adapter = new PostgresStorageAdapter(mockPool);
      const state = await adapter.readStateAsync();
      assert.equal(state.contracts.length, 2);
      assert.equal(poolQueryCount, 0, 'readStateAsync must read via acquired client, never pool.query');
      assert.equal(connectCount, 2, 'Expected 1 connect for initialize() + 1 connect for readStateAsync()');
      assert.equal(releaseCount, 2, 'Every acquired client must be released');

      // Error path must also release the acquired client
      failNextRead = true;
      await assert.rejects(() => adapter.readStateAsync(), /SIMULATED_READ_FAILURE/);
      assert.equal(connectCount, 3);
      assert.equal(releaseCount, 3, 'Client must be released in finally even when readStateOnClient throws');

      await adapter.close();
      return 'connect/release balanced (3/3 across init, read, and error); 0 pool.query calls';
    }
  );

  // 4. Existing JsonFileStorageAdapter behavior remains completely unchanged
  await runCheck(
    'JsonFileStorageAdapter readStateAsync() and transact() remain unchanged on isolated temp storage',
    async () => {
      const tmpFile = path.join(os.tmpdir(), `streamsplit_7b2b1_json_${Date.now()}.json`);
      const jsonAdapter = new JsonFileStorageAdapter();
      try {
        await runWithProductDbFile(tmpFile, async () => {
          await jsonAdapter.initialize();
          await jsonAdapter.transact((db) => {
            db.users.push({
              id: 'USR-JSON-OK',
              email: 'json@studio.example',
              name: 'JSON User',
              password_hash: 'h',
              password_salt: 's',
              created_at: '2026-11-27T08:00:00.000Z',
            });
          });
          const loaded = await jsonAdapter.readStateAsync();
          assert.equal(loaded.schema_version, CURRENT_SCHEMA_VERSION);
          assert.equal(loaded.users.length, 1);
          assert.equal(loaded.users[0].id, 'USR-JSON-OK');
        });
      } finally {
        fs.rmSync(tmpFile, { force: true });
      }
      return 'JsonFileStorageAdapter unchanged (schema_version=5, round-trip intact)';
    }
  );

  // 5. Production data untouched
  await runCheck('Production JSON data files remained byte-for-byte untouched', () => {
    const ledgerAfter = fs.existsSync(realLedgerPath) ? fs.readFileSync(realLedgerPath, 'utf-8') : null;
    const productAfter = fs.existsSync(realProductDbPath)
      ? fs.readFileSync(realProductDbPath, 'utf-8')
      : null;
    assert.equal(ledgerAfter, ledgerBefore, 'Real audit_ledger.json changed!');
    assert.equal(productAfter, productBefore, 'Real streamsplit_product_db.json changed!');
    return 'audit_ledger.json & streamsplit_product_db.json untouched';
  });

  const failed = results.filter((r) => !r.passed);
  console.log(`\nPhase 7B.2b1 Verification Summary: ${results.length - failed.length}/${results.length} checks passed.\n`);
  if (failed.length > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Phase 7B.2b1 test runner fatal error:', err);
  process.exit(1);
});
