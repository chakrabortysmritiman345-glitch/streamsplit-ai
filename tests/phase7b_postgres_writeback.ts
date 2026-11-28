import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  ContractRecord,
  IdempotencyRecord,
  OrgMembership,
  Organisation,
  PersistedCalculationRecord,
  PersistedWebhookAuditRecord,
  ProductActivityEvent,
} from '../src/types/streamsplit.ts';
import { JsonFileStorageAdapter, runWithProductDbFile } from '../server/storage/jsonAdapter.ts';
import { CURRENT_SCHEMA_VERSION, MIGRATION_DEFINITIONS } from '../server/storage/migrations.ts';
import {
  PostgresPersistenceConflictError,
  PostgresStorageAdapter,
  type PgClientLike,
  type PgErrorLike,
  type PgPoolLike,
} from '../server/storage/postgresAdapter.ts';
import type {
  PendingInviteRecord,
  PersistedAuthSession,
  StoredUserRecord,
} from '../server/storage/types.ts';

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

interface RecordedQuery {
  clientId: number;
  sql: string;
  params: unknown[];
}

interface SimulatedDbTables {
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

function makePgError(
  code: string,
  constraint: string,
  table: string,
  detail: string
): PgErrorLike {
  const err = new Error(`mock pg error ${code}: ${detail}`) as PgErrorLike;
  err.code = code;
  err.constraint = constraint;
  err.table = table;
  err.detail = detail;
  return err;
}

/**
 * Focused stateful SQL simulator for PostgresStorageAdapter tests.
 * Supports transactional BEGIN/COMMIT/ROLLBACK snapshotting, all 11 application tables,
 * parameterized queries, key unique constraints, and fault injection.
 */
function createStatefulMockPgPool(initial?: Partial<SimulatedDbTables>) {
  let committed: SimulatedDbTables = {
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
  let connectCount = 0;
  let releaseCount = 0;
  let poolQueryCalls = 0;
  const queryLog: RecordedQuery[] = [];
  let faultInjector: ((sql: string, params: unknown[]) => void) | null = null;
  let forceZeroRowCountOnCalcUpdate = false;

  function applyQueryToState(
    db: SimulatedDbTables,
    sql: string,
    params: unknown[]
  ): { rows: Record<string, unknown>[]; rowCount: number } {
    const trimmed = sql.trim();
    const upper = trimmed.toUpperCase();

    if (faultInjector) {
      faultInjector(trimmed, params);
    }

    if (upper.startsWith('CREATE TABLE') || upper.startsWith('INSERT INTO SCHEMA_MIGRATIONS')) {
      return { rows: [], rowCount: 0 };
    }

    // SELECTs
    if (upper.startsWith('SELECT')) {
      const fromMatch = trimmed.match(/FROM\s+([a-z_]+)/i);
      const table = fromMatch?.[1] as keyof SimulatedDbTables | undefined;
      if (!table || !(table in db)) {
        return { rows: [], rowCount: 0 };
      }
      const rows = (db[table] as Record<string, unknown>[]).map((r) => ({ ...r }));
      return { rows, rowCount: rows.length };
    }

    // 1. users UPSERT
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
      const emailClash = db.users.find(
        (u) => u.id !== id && String(u.email).trim().toLowerCase() === normEmail
      );
      if (emailClash) {
        throw makePgError(
          '23505',
          'idx_users_email_ci_unique',
          'users',
          `Key (lower(btrim(email)))=(${normEmail}) already exists.`
        );
      }
      const existing = db.users.find((u) => u.id === id);
      const row: Record<string, unknown> = {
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
      return { rows: [], rowCount: 1 };
    }

    // 2. organisations UPSERT
    if (upper.startsWith('INSERT INTO ORGANISATIONS')) {
      const [id, name, slug, org_type, is_sandbox, created_by, created_at] = params;
      if (!db.users.some((u) => u.id === created_by)) {
        throw makePgError(
          '23503',
          'organisations_created_by_fkey',
          'organisations',
          `Key (created_by)=(${String(created_by)}) is not present in table "users".`
        );
      }
      const existing = db.organisations.find((o) => o.id === id);
      const row = {
        id,
        name,
        slug,
        org_type,
        is_sandbox,
        created_by: existing ? existing.created_by : created_by,
        created_at: existing ? existing.created_at : created_at,
      };
      if (existing) Object.assign(existing, row);
      else db.organisations.push(row);
      return { rows: [], rowCount: 1 };
    }

    // 3. org_memberships DELETE / UPSERT
    if (upper.startsWith('DELETE FROM ORG_MEMBERSHIPS')) {
      const [id, org_id, user_id] = params;
      const beforeLen = db.org_memberships.length;
      db.org_memberships = db.org_memberships.filter(
        (m) => !(m.id === id && m.org_id === org_id && m.user_id === user_id)
      );
      return { rows: [], rowCount: beforeLen - db.org_memberships.length };
    }
    if (upper.startsWith('INSERT INTO ORG_MEMBERSHIPS')) {
      const [
        id,
        org_id,
        user_id,
        user_email,
        user_name,
        role,
        membership_status,
        invited_by,
        joined_at,
      ] = params;
      if (!db.organisations.some((o) => o.id === org_id) || !db.users.some((u) => u.id === user_id)) {
        throw makePgError('23503', 'org_memberships_fkey', 'org_memberships', 'Missing FK parent.');
      }
      const existing = db.org_memberships.find((m) => m.id === id);
      const row = {
        id,
        org_id,
        user_id,
        user_email,
        user_name,
        role,
        membership_status,
        invited_by: existing ? existing.invited_by : invited_by,
        joined_at: existing ? existing.joined_at : joined_at,
      };
      if (existing) Object.assign(existing, row);
      else db.org_memberships.push(row);
      return { rows: [], rowCount: 1 };
    }

    // 4. pending_invites DELETE / UPSERT
    if (upper.startsWith('DELETE FROM PENDING_INVITES')) {
      const [id, org_id, email] = params;
      const beforeLen = db.pending_invites.length;
      db.pending_invites = db.pending_invites.filter(
        (inv) => !(inv.id === id && inv.org_id === org_id && inv.email === email)
      );
      return { rows: [], rowCount: beforeLen - db.pending_invites.length };
    }
    if (upper.startsWith('INSERT INTO PENDING_INVITES')) {
      const [id, org_id, email, name, role, invited_by, created_at] = params;
      if (!db.organisations.some((o) => o.id === org_id)) {
        throw makePgError('23503', 'pending_invites_org_id_fkey', 'pending_invites', 'Missing org.');
      }
      const existing = db.pending_invites.find((inv) => inv.id === id);
      const row = {
        id,
        org_id,
        email,
        name,
        role,
        invited_by,
        created_at: existing ? existing.created_at : created_at,
      };
      if (existing) Object.assign(existing, row);
      else db.pending_invites.push(row);
      return { rows: [], rowCount: 1 };
    }

    // 5. contracts UPSERT
    if (upper.startsWith('INSERT INTO CONTRACTS')) {
      const [
        id,
        org_id,
        contract_code,
        title,
        counterparty,
        contract_type,
        currency,
        status,
        created_by,
        created_by_email,
        created_at,
        updated_at,
        submitted_for_review_at,
        submitted_by,
        approved_at,
        approved_by,
        rejected_at,
        rejected_by,
        rejection_reason,
        last_error,
        current_version_number,
      ] = params;
      if (!db.organisations.some((o) => o.id === org_id)) {
        throw makePgError('23503', 'contracts_org_id_fkey', 'contracts', 'Missing org.');
      }
      const existing = db.contracts.find((c) => c.id === id);
      const row = {
        id,
        org_id,
        contract_code,
        title,
        counterparty,
        contract_type,
        currency,
        status,
        created_by: existing ? existing.created_by : created_by,
        created_by_email: existing ? existing.created_by_email : created_by_email,
        created_at: existing ? existing.created_at : created_at,
        updated_at,
        submitted_for_review_at,
        submitted_by,
        approved_at,
        approved_by,
        rejected_at,
        rejected_by,
        rejection_reason,
        last_error,
        current_version_number,
      };
      if (existing) Object.assign(existing, row);
      else db.contracts.push(row);
      return { rows: [], rowCount: 1 };
    }

    // 6. contract_versions UPDATE / INSERT
    if (upper.startsWith('UPDATE CONTRACT_VERSIONS')) {
      const [
        change_summary,
        is_amendment,
        original_file_name,
        original_text,
        has_pdf_attachment,
        pdf_sha256,
        status,
        rules_graph,
        rules_hash,
        compile_error,
        telemetry,
        contract_record_id,
        version_number,
        org_id,
      ] = params;
      const existing = db.contract_versions.find(
        (v) =>
          v.contract_record_id === contract_record_id &&
          Number(v.version_number) === Number(version_number) &&
          v.org_id === org_id
      );
      if (!existing) return { rows: [], rowCount: 0 };
      Object.assign(existing, {
        change_summary,
        is_amendment,
        original_file_name,
        original_text,
        has_pdf_attachment,
        pdf_sha256,
        status,
        rules_graph: rules_graph === null ? null : JSON.parse(String(rules_graph)),
        rules_hash,
        compile_error,
        telemetry: telemetry === null ? null : JSON.parse(String(telemetry)),
      });
      return { rows: [{ id: existing.id }], rowCount: 1 };
    }
    if (upper.startsWith('INSERT INTO CONTRACT_VERSIONS')) {
      const [
        id,
        org_id,
        contract_record_id,
        version_number,
        created_at,
        created_by,
        created_by_email,
        change_summary,
        is_amendment,
        original_file_name,
        original_text,
        has_pdf_attachment,
        pdf_sha256,
        status,
        rules_graph,
        rules_hash,
        compile_error,
        telemetry,
      ] = params;
      if (!db.contracts.some((c) => c.id === contract_record_id)) {
        throw makePgError(
          '23503',
          'contract_versions_contract_record_id_fkey',
          'contract_versions',
          'Missing contract parent.'
        );
      }
      const existing = db.contract_versions.find(
        (v) =>
          v.contract_record_id === contract_record_id &&
          Number(v.version_number) === Number(version_number)
      );
      const row = {
        id: existing ? existing.id : id,
        org_id,
        contract_record_id,
        version_number,
        created_at: existing ? existing.created_at : created_at,
        created_by: existing ? existing.created_by : created_by,
        created_by_email: existing ? existing.created_by_email : created_by_email,
        change_summary,
        is_amendment,
        original_file_name,
        original_text,
        has_pdf_attachment,
        pdf_sha256,
        status,
        rules_graph: rules_graph === null ? null : JSON.parse(String(rules_graph)),
        rules_hash,
        compile_error,
        telemetry: telemetry === null ? null : JSON.parse(String(telemetry)),
      };
      if (existing) Object.assign(existing, row);
      else db.contract_versions.push(row);
      return { rows: [], rowCount: 1 };
    }

    // 7. calculations INSERT / guarded UPDATE
    if (upper.startsWith('INSERT INTO CALCULATIONS')) {
      const [
        id,
        org_id,
        contract_record_id,
        contract_code,
        contract_title,
        version_number,
        rules_hash,
        period_label,
        period_start,
        period_end,
        inputs,
        result,
        payout_status,
        payment_reference,
        paid_confirmed_at,
        paid_confirmed_by,
        calculated_by,
        calculated_by_email,
        calculated_at,
        ledger_entry_hash,
      ] = params;
      if (!db.contracts.some((c) => c.id === contract_record_id)) {
        throw makePgError(
          '23503',
          'calculations_contract_record_id_fkey',
          'calculations',
          'Missing contract parent.'
        );
      }
      if (payment_reference && String(payment_reference).trim().length > 0) {
        const normRef = String(payment_reference).trim().toLowerCase();
        const refClash = db.calculations.find(
          (c) =>
            c.org_id === org_id &&
            c.payment_reference &&
            String(c.payment_reference).trim().toLowerCase() === normRef
        );
        if (refClash) {
          throw makePgError(
            '23505',
            'idx_calculations_org_payment_ref_ci_unique',
            'calculations',
            `Key (org_id, lower(btrim(payment_reference)))=(${String(org_id)}, ${normRef}) already exists.`
          );
        }
      }
      db.calculations.push({
        id,
        org_id,
        contract_record_id,
        contract_code,
        contract_title,
        version_number,
        rules_hash,
        period_label,
        period_start,
        period_end,
        inputs: JSON.parse(String(inputs)),
        result: JSON.parse(String(result)),
        payout_status,
        payment_reference,
        paid_confirmed_at,
        paid_confirmed_by,
        calculated_by,
        calculated_by_email,
        calculated_at,
        ledger_entry_hash,
      });
      return { rows: [], rowCount: 1 };
    }
    if (upper.startsWith('UPDATE CALCULATIONS')) {
      const [payout_status, payment_reference, paid_confirmed_at, paid_confirmed_by, id, org_id] =
        params;
      if (forceZeroRowCountOnCalcUpdate) {
        return { rows: [], rowCount: 0 };
      }
      const existing = db.calculations.find(
        (c) => c.id === id && c.org_id === org_id && c.payout_status !== 'PAYMENT_CONFIRMED'
      );
      if (!existing) return { rows: [], rowCount: 0 };
      if (payment_reference && String(payment_reference).trim().length > 0) {
        const normRef = String(payment_reference).trim().toLowerCase();
        const refClash = db.calculations.find(
          (c) =>
            c.org_id === org_id &&
            c.id !== id &&
            c.payment_reference &&
            String(c.payment_reference).trim().toLowerCase() === normRef
        );
        if (refClash) {
          throw makePgError(
            '23505',
            'idx_calculations_org_payment_ref_ci_unique',
            'calculations',
            `Key (org_id, lower(btrim(payment_reference)))=(${String(org_id)}, ${normRef}) already exists.`
          );
        }
      }
      Object.assign(existing, {
        payout_status,
        payment_reference,
        paid_confirmed_at,
        paid_confirmed_by,
      });
      return { rows: [{ id: existing.id }], rowCount: 1 };
    }

    // 8. webhook_audits INSERT
    if (upper.startsWith('INSERT INTO WEBHOOK_AUDITS')) {
      const [
        id,
        org_id,
        contract_record_id,
        contract_code,
        version_number,
        webhook_id,
        provider,
        payload_hash,
        audit,
        model_id,
        telemetry,
        ledger_entry_hash,
        audited_by,
        audited_at,
      ] = params;
      if (!db.contracts.some((c) => c.id === contract_record_id)) {
        throw makePgError(
          '23503',
          'webhook_audits_contract_record_id_fkey',
          'webhook_audits',
          'Missing contract.'
        );
      }
      const dup = db.webhook_audits.find(
        (w) =>
          w.org_id === org_id &&
          w.contract_record_id === contract_record_id &&
          w.webhook_id === webhook_id
      );
      if (dup) {
        throw makePgError(
          '23505',
          'webhook_audits_org_id_contract_record_id_webhook_id_key',
          'webhook_audits',
          `Duplicate webhook ${String(webhook_id)}.`
        );
      }
      db.webhook_audits.push({
        id,
        org_id,
        contract_record_id,
        contract_code,
        version_number,
        webhook_id,
        provider,
        payload_hash,
        audit: JSON.parse(String(audit)),
        model_id,
        telemetry: JSON.parse(String(telemetry)),
        ledger_entry_hash,
        audited_by,
        audited_at,
      });
      return { rows: [], rowCount: 1 };
    }

    // 9. idempotency_records INSERT
    if (upper.startsWith('INSERT INTO IDEMPOTENCY_RECORDS')) {
      const [id, org_id, operation, idempotency_key, request_hash, status_code, response_body, created_at] =
        params;
      const dup = db.idempotency_records.find(
        (r) =>
          r.org_id === org_id && r.operation === operation && r.idempotency_key === idempotency_key
      );
      if (dup) {
        throw makePgError(
          '23505',
          'idempotency_records_org_id_operation_idempotency_key_key',
          'idempotency_records',
          `Duplicate idempotency key ${String(idempotency_key)}.`
        );
      }
      db.idempotency_records.push({
        id,
        org_id,
        operation,
        idempotency_key,
        request_hash,
        status_code,
        response_body: JSON.parse(String(response_body)),
        created_at,
      });
      return { rows: [], rowCount: 1 };
    }

    // 10. auth_sessions UPSERT / scoped DELETE
    if (upper.startsWith('INSERT INTO AUTH_SESSIONS')) {
      const [
        id,
        session_token_hash,
        user_id,
        provider,
        firebase_uid,
        csrf_token,
        mfa_verified,
        mfa_factors,
        auth_time,
        created_at,
        expires_at,
        revoked_at,
        revocation_reason,
        last_reauth_at,
        ip_hint,
        user_agent_hint,
      ] = params;
      if (!db.users.some((u) => u.id === user_id)) {
        throw makePgError('23503', 'auth_sessions_user_id_fkey', 'auth_sessions', 'Missing user.');
      }
      const existing = db.auth_sessions.find((s) => s.id === id);
      const row = {
        id,
        session_token_hash: existing ? existing.session_token_hash : session_token_hash,
        user_id,
        provider: existing ? existing.provider : provider,
        firebase_uid: existing ? existing.firebase_uid : firebase_uid,
        csrf_token: existing ? existing.csrf_token : csrf_token,
        mfa_verified,
        mfa_factors: JSON.parse(String(mfa_factors)),
        auth_time: existing ? existing.auth_time : auth_time,
        created_at: existing ? existing.created_at : created_at,
        expires_at,
        revoked_at,
        revocation_reason,
        last_reauth_at,
        ip_hint: existing ? existing.ip_hint : ip_hint,
        user_agent_hint: existing ? existing.user_agent_hint : user_agent_hint,
      };
      if (existing) Object.assign(existing, row);
      else db.auth_sessions.push(row);
      return { rows: [], rowCount: 1 };
    }
    if (upper.startsWith('DELETE FROM AUTH_SESSIONS')) {
      const [id, user_id] = params;
      const nowMs = Date.now();
      const beforeLen = db.auth_sessions.length;
      db.auth_sessions = db.auth_sessions.filter((s) => {
        if (s.id !== id || s.user_id !== user_id) return true;
        const isRevoked = s.revoked_at !== null && s.revoked_at !== undefined;
        const isExpired = Date.parse(String(s.expires_at)) <= nowMs;
        return !(isRevoked || isExpired);
      });
      return { rows: [], rowCount: beforeLen - db.auth_sessions.length };
    }

    // 11. activity_events INSERT
    if (upper.startsWith('INSERT INTO ACTIVITY_EVENTS')) {
      const [
        id,
        org_id,
        contract_record_id,
        contract_code,
        version_number,
        event_type,
        actor_user_id,
        actor_email,
        actor_role,
        summary,
        source_clauses,
        ledger_entry_hash,
        timestamp,
      ] = params;
      if (!db.organisations.some((o) => o.id === org_id)) {
        throw makePgError('23503', 'activity_events_org_id_fkey', 'activity_events', 'Missing org.');
      }
      db.activity_events.push({
        id,
        org_id,
        contract_record_id,
        contract_code,
        version_number,
        event_type,
        actor_user_id,
        actor_email,
        actor_role,
        summary,
        source_clauses: JSON.parse(String(source_clauses)),
        ledger_entry_hash,
        timestamp,
      });
      return { rows: [], rowCount: 1 };
    }

    throw new Error(`Unexpected SQL statement in mock simulator: ${trimmed}`);
  }

  const pool: PgPoolLike = {
    async query() {
      poolQueryCalls++;
      throw new Error('transact()/readStateAsync() must NEVER call pool.query() directly');
    },
    async connect(): Promise<PgClientLike> {
      connectCount++;
      const clientId = nextClientId++;
      let txWorkingCopy: SimulatedDbTables | null = null;
      let released = false;

      return {
        async query<R = Record<string, unknown>>(sql: string, params: unknown[] = []) {
          if (released) {
            throw new Error(`Client ${clientId} used after release()`);
          }
          const trimmed = sql.trim();
          const upper = trimmed.toUpperCase();
          queryLog.push({ clientId, sql: trimmed, params: [...params] });

          if (upper.startsWith('BEGIN')) {
            txWorkingCopy = structuredClone(committed);
            return { rows: [] as R[], rowCount: 0 };
          }
          if (upper === 'COMMIT') {
            if (txWorkingCopy) {
              committed = txWorkingCopy;
              txWorkingCopy = null;
            }
            return { rows: [] as R[], rowCount: 0 };
          }
          if (upper === 'ROLLBACK') {
            txWorkingCopy = null;
            return { rows: [] as R[], rowCount: 0 };
          }

          const targetDb = txWorkingCopy ?? committed;
          const res = applyQueryToState(targetDb, trimmed, params);
          return { rows: res.rows as R[], rowCount: res.rowCount };
        },
        release() {
          if (!released) {
            released = true;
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
    getStats: () => ({ connectCount, releaseCount, poolQueryCalls }),
    setFaultInjector: (fn: ((sql: string, params: unknown[]) => void) | null) => {
      faultInjector = fn;
    },
    setForceZeroRowCountOnCalcUpdate: (v: boolean) => {
      forceZeroRowCountOnCalcUpdate = v;
    },
  };
}

function buildSampleUser(id = 'USR-WB1', email = 'admin@wb.example'): StoredUserRecord {
  return {
    id,
    email,
    name: 'WB Admin',
    password_hash: 'scrypt$hash',
    password_salt: 'salt123',
    created_at: '2026-11-20T10:00:00.000Z',
    account_status: 'ACTIVE',
    email_verified: true,
    firebase_uid: `fb-${id}`,
    oidc_subject: null,
    auth_providers: ['firebase'],
    migration_status: 'MIGRATED_FIREBASE',
    mfa_enrolled: false,
    mfa_factors: [],
    sessions_revoked_before: null,
    last_login_at: '2026-11-26T09:00:00.000Z',
    last_reauth_at: null,
  };
}

function buildSampleOrg(id = 'ORG-WB1', createdBy = 'USR-WB1'): Organisation {
  return {
    id,
    name: 'Studio WB',
    slug: 'studio-wb',
    org_type: 'studio',
    is_sandbox: false,
    created_by: createdBy,
    created_at: '2026-11-20T10:05:00.000Z',
  };
}

function buildSampleMembership(
  id = 'MEM-WB1',
  orgId = 'ORG-WB1',
  userId = 'USR-WB1'
): OrgMembership {
  return {
    id,
    org_id: orgId,
    user_id: userId,
    user_email: 'admin@wb.example',
    user_name: 'WB Admin',
    role: 'ADMIN',
    membership_status: 'ACTIVE',
    invited_by: userId,
    joined_at: '2026-11-20T10:05:00.000Z',
  };
}

function buildSampleInvite(id = 'INV-WB1', orgId = 'ORG-WB1'): PendingInviteRecord {
  return {
    id,
    org_id: orgId,
    email: 'reviewer@wb.example',
    name: 'WB Reviewer',
    role: 'REVIEWER',
    invited_by: 'USR-WB1',
    created_at: '2026-11-21T10:00:00.000Z',
  };
}

function buildSampleContract(id = 'CTR-WB1', orgId = 'ORG-WB1'): ContractRecord {
  return {
    id,
    org_id: orgId,
    contract_code: 'SS-WB-001',
    title: 'Creator Distribution Agreement',
    counterparty: 'Creator Collective',
    contract_type: 'creator_studio',
    currency: 'USD',
    status: 'APPROVED',
    created_by: 'USR-WB1',
    created_by_email: 'admin@wb.example',
    created_at: '2026-11-22T10:00:00.000Z',
    updated_at: '2026-11-22T11:00:00.000Z',
    submitted_for_review_at: '2026-11-22T10:30:00.000Z',
    submitted_by: 'USR-WB1',
    approved_at: '2026-11-22T11:00:00.000Z',
    approved_by: 'USR-WB1',
    rejected_at: null,
    rejected_by: null,
    rejection_reason: null,
    last_error: null,
    current_version_number: 1,
    versions: [
      {
        version_number: 1,
        created_at: '2026-11-22T10:00:00.000Z',
        created_by: 'USR-WB1',
        created_by_email: 'admin@wb.example',
        change_summary: 'Initial draft',
        is_amendment: false,
        original_file_name: 'agreement.txt',
        original_text: '60/40 net split after 5% platform fee.',
        has_pdf_attachment: false,
        pdf_sha256: null,
        status: 'APPROVED',
        rules_graph: { contract_id: 'SS-WB-001', approved: true } as unknown as ContractRecord['versions'][number]['rules_graph'],
        rules_hash: 'a'.repeat(64),
        compile_error: null,
        telemetry: { model_id: 'gemini-4-neon', total_tokens: 200 } as unknown as ContractRecord['versions'][number]['telemetry'],
      },
    ],
  };
}

function buildSampleCalculation(
  id = 'CALC-WB1',
  orgId = 'ORG-WB1',
  contractId = 'CTR-WB1',
  payoutStatus: PersistedCalculationRecord['payout_status'] = 'CALCULATED',
  paymentRef: string | null = null
): PersistedCalculationRecord {
  return {
    id,
    org_id: orgId,
    contract_record_id: contractId,
    contract_code: 'SS-WB-001',
    contract_title: 'Creator Distribution Agreement',
    version_number: 1,
    rules_hash: 'a'.repeat(64),
    period_label: '2026-Q4',
    period_start: '2026-10-01',
    period_end: '2026-12-31',
    inputs: { gross_revenue: '10000.00' } as unknown as PersistedCalculationRecord['inputs'],
    result: { net_distributable: '9500.00' } as unknown as PersistedCalculationRecord['result'],
    payout_status: payoutStatus,
    payment_reference: paymentRef,
    paid_confirmed_at: payoutStatus === 'PAYMENT_CONFIRMED' ? '2026-11-25T15:00:00.000Z' : null,
    paid_confirmed_by: payoutStatus === 'PAYMENT_CONFIRMED' ? 'admin@wb.example (ADMIN)' : null,
    calculated_by: 'USR-WB1',
    calculated_by_email: 'admin@wb.example',
    calculated_at: '2026-11-24T12:00:00.000Z',
    ledger_entry_hash: 'b'.repeat(64),
  };
}

function buildSampleWebhook(
  id = 'WBA-WB1',
  orgId = 'ORG-WB1',
  contractId = 'CTR-WB1',
  webhookId = 'evt_wb_001'
): PersistedWebhookAuditRecord {
  return {
    id,
    org_id: orgId,
    contract_record_id: contractId,
    contract_code: 'SS-WB-001',
    version_number: 1,
    webhook_id: webhookId,
    provider: 'stripe',
    payload_hash: 'c'.repeat(64),
    audit: { status: 'CLEAN', discrepancies: [] } as unknown as PersistedWebhookAuditRecord['audit'],
    model_id: 'gemini-4-neon',
    telemetry: { model_id: 'gemini-4-neon', total_tokens: 150 } as unknown as PersistedWebhookAuditRecord['telemetry'],
    ledger_entry_hash: 'd'.repeat(64),
    audited_by: 'USR-WB1',
    audited_at: '2026-11-24T14:00:00.000Z',
  };
}

function buildSampleIdempotency(
  id = 'IDEM-WB1',
  orgId = 'ORG-WB1',
  key = 'idem-key-1'
): IdempotencyRecord {
  return {
    id,
    org_id: orgId,
    operation: 'create_calculation',
    idempotency_key: key,
    request_hash: 'e'.repeat(64),
    status_code: 201,
    response_body: { id: 'CALC-WB1' },
    created_at: '2026-11-24T12:00:01.000Z',
  };
}

function buildSampleSession(
  id = 'SES-WB1',
  userId = 'USR-WB1',
  overrides: Partial<PersistedAuthSession> = {}
): PersistedAuthSession {
  return {
    id,
    session_token_hash: 'f'.repeat(64),
    user_id: userId,
    provider: 'firebase',
    firebase_uid: `fb-${userId}`,
    csrf_token: 'csrf-token-wb1',
    mfa_verified: false,
    mfa_factors: [],
    auth_time: '2026-11-26T09:00:00.000Z',
    created_at: '2026-11-26T09:00:00.000Z',
    expires_at: '2027-11-26T09:00:00.000Z',
    revoked_at: null,
    revocation_reason: null,
    last_reauth_at: '2026-11-26T09:00:00.000Z',
    ip_hint: 'iphash1',
    user_agent_hint: 'TestAgent/1.0',
    ...overrides,
  };
}

function buildSampleActivity(id = 'ACT-WB1', orgId = 'ORG-WB1'): ProductActivityEvent {
  return {
    id,
    org_id: orgId,
    contract_record_id: 'CTR-WB1',
    contract_code: 'SS-WB-001',
    version_number: 1,
    event_type: 'CALCULATION_RECORDED',
    actor_user_id: 'USR-WB1',
    actor_email: 'admin@wb.example',
    actor_role: 'ADMIN',
    summary: 'Recorded Q4 calculation',
    source_clauses: ['Section 4.1'],
    ledger_entry_hash: 'b'.repeat(64),
    timestamp: '2026-11-24T12:00:02.000Z',
  };
}

async function main() {
  console.log('\n=== StreamSplit AI Phase 7B.2b2: PostgreSQL Normalized SQL Write-Back ===');
  console.log(
    'Note: Tests use mocked PgClientLike / PgPoolLike with a stateful SQL simulator (no live PostgreSQL).\n'
  );

  const prodLedgerPath = path.resolve(process.cwd(), 'data/audit_ledger.json');
  const prodDbPath = path.resolve(process.cwd(), 'data/streamsplit_product_db.json');
  const prodLedgerHashBefore = sha256File(prodLedgerPath);
  const prodDbHashBefore = sha256File(prodDbPath);

  // 1. Full insert of all 11 entity types in strict FK order + single transaction client + parameterized SQL
  await runCheck(
    'Inserts all 11 entity types in strict FK order using parameterized SQL on one transaction client',
    async () => {
      const sim = createStatefulMockPgPool();
      const adapter = new PostgresStorageAdapter(sim.pool);
      await adapter.initialize();
      sim.clearQueryLog();

      await adapter.transact((db) => {
        db.users.push(buildSampleUser());
        db.organisations.push(buildSampleOrg());
        db.memberships.push(buildSampleMembership());
        db.pending_invites.push(buildSampleInvite());
        db.contracts.push(buildSampleContract());
        db.calculations.push(buildSampleCalculation());
        db.webhook_audits.push(buildSampleWebhook());
        db.idempotency_records.push(buildSampleIdempotency());
        db.auth_sessions.push(buildSampleSession());
        db.activity_events.push(buildSampleActivity());
      });

      const log = sim.getQueryLog();
      assert.equal(log[0].sql, 'BEGIN ISOLATION LEVEL SERIALIZABLE');
      assert.equal(log[log.length - 1].sql, 'COMMIT');

      // Verify single transaction client used for BEGIN, all SELECTs, all INSERTs, and COMMIT
      const txClientId = log[0].clientId;
      assert.ok(
        log.every((q) => q.clientId === txClientId),
        'All queries inside transact() must run on the exact same client'
      );
      assert.equal(sim.getStats().poolQueryCalls, 0);

      // Verify FK write order
      const writeQueries = log.filter((q) => /^(INSERT|UPDATE|DELETE)\b/i.test(q.sql));
      const writeTables = writeQueries.map((q) => {
        const m = q.sql.match(/^(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+([a-z_]+)/i);
        return m ? m[1].toLowerCase() : 'unknown';
      });
      assert.deepEqual(writeTables, [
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
      ]);

      // Verify parameterized SQL only (no literal entity IDs/emails interpolated into SQL strings)
      for (const q of writeQueries) {
        assert.ok(q.sql.includes('$1'), `Write SQL must use $1 placeholders: ${q.sql}`);
        assert.ok(q.params.length > 0, `Write SQL must supply bound parameters: ${q.sql}`);
        assert.ok(!q.sql.includes('USR-WB1'), 'SQL must not interpolate user IDs');
        assert.ok(!q.sql.includes('admin@wb.example'), 'SQL must not interpolate emails');
        assert.ok(!q.sql.includes('ORG-WB1'), 'SQL must not interpolate org IDs');
        assert.ok(!q.sql.includes('CTR-WB1'), 'SQL must not interpolate contract IDs');
      }

      // Verify round-trip via readStateAsync()
      const readBack = await adapter.readStateAsync();
      assert.equal(readBack.users.length, 1);
      assert.equal(readBack.organisations.length, 1);
      assert.equal(readBack.memberships.length, 1);
      assert.equal(readBack.pending_invites.length, 1);
      assert.equal(readBack.contracts.length, 1);
      assert.equal(readBack.contracts[0].versions.length, 1);
      assert.equal(readBack.calculations.length, 1);
      assert.equal(readBack.webhook_audits.length, 1);
      assert.equal(readBack.webhook_audits[0].provider, 'stripe');
      assert.equal(readBack.idempotency_records.length, 1);
      assert.equal(readBack.auth_sessions.length, 1);
      assert.equal(readBack.activity_events.length, 1);

      // Verify no-op transact issues ZERO write queries
      sim.clearQueryLog();
      await adapter.transact(() => 'noop');
      const noopWrites = sim
        .getQueryLog()
        .filter((q) => /^(INSERT|UPDATE|DELETE)\b/i.test(q.sql));
      assert.equal(noopWrites.length, 0, 'Unchanged state must produce 0 write queries');

      return `11 tables written in exact FK order on client #${txClientId}; 0 writes on no-op`;
    }
  );

  // 2. Updates for mutable entities + contract_versions preserves existing DB primary key `id` + no delete-and-reinsert
  await runCheck(
    'Updates mutable entities without delete-and-reinsert and preserves existing contract_versions.id',
    async () => {
      const sim = createStatefulMockPgPool();
      const adapter = new PostgresStorageAdapter(sim.pool);
      await adapter.initialize();

      await adapter.transact((db) => {
        db.users.push(buildSampleUser());
        db.organisations.push(buildSampleOrg());
        db.memberships.push(buildSampleMembership());
        db.pending_invites.push(buildSampleInvite());
        db.contracts.push(buildSampleContract());
        db.calculations.push(buildSampleCalculation());
        db.auth_sessions.push(buildSampleSession());
      });

      // Capture existing contract_versions row ID (simulate legacy/custom pre-existing row ID)
      sim.getCommitted().contract_versions[0].id = 'LEGACY-CV-PK-999';
      sim.clearQueryLog();

      await adapter.transact((db) => {
        db.users[0].name = 'WB Admin Updated';
        db.organisations[0].name = 'Studio WB Renamed';
        db.memberships[0].role = 'FINANCE';
        db.pending_invites[0].role = 'FINANCE';
        db.contracts[0].title = 'Updated Creator Agreement';
        db.contracts[0].versions[0].change_summary = 'Amended summary';
        db.contracts[0].versions.push({
          ...db.contracts[0].versions[0],
          version_number: 2,
          is_amendment: true,
          change_summary: 'Version 2 amendment',
        });
        db.calculations[0].payout_status = 'PENDING_SETTLEMENT';
        db.calculations[0].payment_reference = 'BATCH-PENDING-01';
        db.auth_sessions[0].mfa_verified = true;
        db.auth_sessions[0].mfa_factors = ['totp'];
      });

      const writeQueries = sim
        .getQueryLog()
        .filter((q) => /^(INSERT|UPDATE|DELETE)\b/i.test(q.sql));
      const deletes = writeQueries.filter((q) => /^DELETE\b/i.test(q.sql));
      assert.equal(deletes.length, 0, 'Updates must NEVER use delete-and-reinsert');

      // Verify existing contract_versions row kept its original PK `id`
      const committedVersions = sim.getCommitted().contract_versions;
      assert.equal(committedVersions.length, 2);
      const v1Row = committedVersions.find((v) => Number(v.version_number) === 1);
      const v2Row = committedVersions.find((v) => Number(v.version_number) === 2);
      assert.equal(v1Row?.id, 'LEGACY-CV-PK-999', 'Existing contract_versions.id must NEVER be rewritten');
      assert.equal(v1Row?.change_summary, 'Amended summary');
      assert.ok(
        typeof v2Row?.id === 'string' && /^VER-[0-9A-F]{12}$/.test(v2Row.id),
        'New contract_versions row uses established PREFIX-12HEX PK convention'
      );

      const readBack = await adapter.readStateAsync();
      assert.equal(readBack.users[0].name, 'WB Admin Updated');
      assert.equal(readBack.organisations[0].name, 'Studio WB Renamed');
      assert.equal(readBack.memberships[0].role, 'FINANCE');
      assert.equal(readBack.pending_invites[0].role, 'FINANCE');
      assert.equal(readBack.contracts[0].title, 'Updated Creator Agreement');
      assert.equal(readBack.contracts[0].versions.length, 2);
      assert.equal(readBack.calculations[0].payout_status, 'PENDING_SETTLEMENT');
      assert.equal(readBack.auth_sessions[0].mfa_verified, true);

      return 'All mutable entities updated with 0 DELETEs; LEGACY-CV-PK-999 preserved';
    }
  );

  // 3. No deletes caused by pruning activity_events/idempotency_records or dropping protected entities
  await runCheck(
    'Pruning activity_events/idempotency_records and removing protected entities emit ZERO DELETEs',
    async () => {
      const sim = createStatefulMockPgPool();
      const adapter = new PostgresStorageAdapter(sim.pool);
      await adapter.initialize();

      await adapter.transact((db) => {
        db.users.push(buildSampleUser());
        db.organisations.push(buildSampleOrg());
        db.contracts.push(buildSampleContract());
        db.calculations.push(buildSampleCalculation('CALC-UNCONFIRMED', 'ORG-WB1', 'CTR-WB1', 'CALCULATED'));
        db.webhook_audits.push(buildSampleWebhook('WBA-1', 'ORG-WB1', 'CTR-WB1', 'evt_1'));
        db.idempotency_records.push(
          buildSampleIdempotency('IDEM-OLD', 'ORG-WB1', 'k-old'),
          buildSampleIdempotency('IDEM-NEW', 'ORG-WB1', 'k-new')
        );
        db.activity_events.push(
          buildSampleActivity('ACT-OLD', 'ORG-WB1'),
          buildSampleActivity('ACT-NEW', 'ORG-WB1')
        );
      });

      sim.clearQueryLog();
      // Simulate in-memory array pruning (slice) + removal of non-confirmed calc/contract/version/webhook
      await adapter.transact((db) => {
        db.activity_events = db.activity_events.slice(1);
        db.activity_events.push(buildSampleActivity('ACT-THIRD', 'ORG-WB1'));
        db.idempotency_records = db.idempotency_records.slice(1);
        db.idempotency_records.push(buildSampleIdempotency('IDEM-THIRD', 'ORG-WB1', 'k-third'));
        db.webhook_audits = [];
        db.calculations = [];
        db.contracts[0].versions = [];
        db.contracts = [];
      });

      const deletes = sim.getQueryLog().filter((q) => /^DELETE\b/i.test(q.sql));
      assert.equal(deletes.length, 0, 'Protected/pruned tables must NEVER emit DELETE statements');

      const committed = sim.getCommitted();
      assert.equal(committed.activity_events.length, 3, 'Pruned activity_events preserved in DB');
      assert.equal(committed.idempotency_records.length, 3, 'Pruned idempotency_records preserved in DB');
      assert.equal(committed.webhook_audits.length, 1, 'webhook_audits preserved in DB');
      assert.equal(committed.calculations.length, 1, 'calculations preserved in DB');
      assert.equal(committed.contracts.length, 1, 'contracts preserved in DB');
      assert.equal(committed.contract_versions.length, 1, 'contract_versions preserved in DB');

      return '0 DELETEs issued; pruned activity/idempotency + contracts/versions/calcs/webhooks intact';
    }
  );

  // 4. Append-only protection for webhook_audits, idempotency_records, and activity_events
  await runCheck(
    'Append-only webhook_audits, idempotency_records, and activity_events reject in-place mutations',
    async () => {
      const sim = createStatefulMockPgPool();
      const adapter = new PostgresStorageAdapter(sim.pool);
      await adapter.initialize();

      await adapter.transact((db) => {
        db.users.push(buildSampleUser());
        db.organisations.push(buildSampleOrg());
        db.contracts.push(buildSampleContract());
        db.webhook_audits.push(buildSampleWebhook());
        db.idempotency_records.push(buildSampleIdempotency());
        db.activity_events.push(buildSampleActivity());
      });

      await assert.rejects(
        () =>
          adapter.transact((db) => {
            db.webhook_audits[0].provider = 'tampered';
          }),
        (err: unknown) =>
          err instanceof PostgresPersistenceConflictError &&
          err.code === 'APPEND_ONLY_VIOLATION' &&
          err.table === 'webhook_audits'
      );

      await assert.rejects(
        () =>
          adapter.transact((db) => {
            db.idempotency_records[0].status_code = 500;
          }),
        (err: unknown) =>
          err instanceof PostgresPersistenceConflictError &&
          err.code === 'APPEND_ONLY_VIOLATION' &&
          err.table === 'idempotency_records'
      );

      await assert.rejects(
        () =>
          adapter.transact((db) => {
            db.activity_events[0].summary = 'Rewritten history';
          }),
        (err: unknown) =>
          err instanceof PostgresPersistenceConflictError &&
          err.code === 'APPEND_ONLY_VIOLATION' &&
          err.table === 'activity_events'
      );

      return 'Mutations on webhook_audits, idempotency_records, and activity_events rejected with APPEND_ONLY_VIOLATION';
    }
  );

  // 5. Financial immutability: PAYMENT_CONFIRMED cannot be overwritten, reverted, deleted, or race-overwritten
  await runCheck(
    'Protects PAYMENT_CONFIRMED calculations and immutable financial fields with conflict detection',
    async () => {
      const sim = createStatefulMockPgPool();
      const adapter = new PostgresStorageAdapter(sim.pool);
      await adapter.initialize();

      await adapter.transact((db) => {
        db.users.push(buildSampleUser());
        db.organisations.push(buildSampleOrg());
        db.contracts.push(buildSampleContract());
        db.calculations.push(
          buildSampleCalculation('CALC-1', 'ORG-WB1', 'CTR-WB1', 'CALCULATED', null)
        );
      });

      // Reject mutating immutable financial result on non-confirmed calc
      await assert.rejects(
        () =>
          adapter.transact((db) => {
            db.calculations[0].result = { net_distributable: '999999.00' } as unknown as PersistedCalculationRecord['result'];
          }),
        (err: unknown) =>
          err instanceof PostgresPersistenceConflictError &&
          err.code === 'FINANCIAL_RECORD_IMMUTABLE' &&
          err.httpStatus === 409
      );

      // Reject marking PAYMENT_CONFIRMED without valid >=3 char payment_reference
      await assert.rejects(
        () =>
          adapter.transact((db) => {
            db.calculations[0].payout_status = 'PAYMENT_CONFIRMED';
            db.calculations[0].payment_reference = 'AB';
          }),
        (err: unknown) =>
          err instanceof PostgresPersistenceConflictError &&
          err.code === 'INVALID_PAYOUT_TRANSITION' &&
          err.httpStatus === 400
      );

      // Concurrent confirmation race (DB returns 0 updated rows for WHERE payout_status <> 'PAYMENT_CONFIRMED')
      sim.setForceZeroRowCountOnCalcUpdate(true);
      await assert.rejects(
        () =>
          adapter.transact((db) => {
            db.calculations[0].payout_status = 'PENDING_SETTLEMENT';
          }),
        (err: unknown) =>
          err instanceof PostgresPersistenceConflictError &&
          err.code === 'PAYOUT_IMMUTABLE' &&
          err.httpStatus === 409
      );
      sim.setForceZeroRowCountOnCalcUpdate(false);

      // Valid transition CALCULATED -> PAYMENT_CONFIRMED succeeds
      await adapter.transact((db) => {
        db.calculations[0].payout_status = 'PAYMENT_CONFIRMED';
        db.calculations[0].payment_reference = 'WIRE-2026-8841';
        db.calculations[0].paid_confirmed_at = '2026-11-26T16:00:00.000Z';
        db.calculations[0].paid_confirmed_by = 'admin@wb.example (ADMIN)';
      });

      // Once PAYMENT_CONFIRMED, reverting status throws PAYOUT_IMMUTABLE
      await assert.rejects(
        () =>
          adapter.transact((db) => {
            db.calculations[0].payout_status = 'PENDING_SETTLEMENT';
          }),
        (err: unknown) =>
          err instanceof PostgresPersistenceConflictError &&
          err.code === 'PAYOUT_IMMUTABLE' &&
          err.httpStatus === 409
      );

      // Changing payment_reference on confirmed calculation throws PAYOUT_IMMUTABLE
      await assert.rejects(
        () =>
          adapter.transact((db) => {
            db.calculations[0].payment_reference = 'WIRE-DIFFERENT-999';
          }),
        (err: unknown) =>
          err instanceof PostgresPersistenceConflictError &&
          err.code === 'PAYOUT_IMMUTABLE' &&
          err.httpStatus === 409
      );

      // Deleting a PAYMENT_CONFIRMED calculation throws PAYOUT_IMMUTABLE
      await assert.rejects(
        () =>
          adapter.transact((db) => {
            db.calculations = [];
          }),
        (err: unknown) =>
          err instanceof PostgresPersistenceConflictError &&
          err.code === 'PAYOUT_IMMUTABLE' &&
          err.httpStatus === 409
      );

      const finalState = await adapter.readStateAsync();
      assert.equal(finalState.calculations[0].payout_status, 'PAYMENT_CONFIRMED');
      assert.equal(finalState.calculations[0].payment_reference, 'WIRE-2026-8841');

      return 'Immutable financial fields, concurrent rowCount=0 race, overwrite, and delete of PAYMENT_CONFIRMED blocked';
    }
  );

  // 6. Safe permitted deletions (pending_invites, org_memberships, expired/revoked auth_sessions only)
  await runCheck(
    'Permits scoped DELETEs only for pending_invites, org_memberships, and expired/revoked sessions',
    async () => {
      const sim = createStatefulMockPgPool();
      const adapter = new PostgresStorageAdapter(sim.pool);
      await adapter.initialize();

      await adapter.transact((db) => {
        db.users.push(
          buildSampleUser('USR-WB1', 'admin@wb.example'),
          buildSampleUser('USR-WB2', 'member@wb.example')
        );
        db.organisations.push(buildSampleOrg());
        db.memberships.push(
          buildSampleMembership('MEM-ADMIN', 'ORG-WB1', 'USR-WB1'),
          buildSampleMembership('MEM-REMOVE', 'ORG-WB1', 'USR-WB2')
        );
        db.pending_invites.push(buildSampleInvite('INV-ACCEPT', 'ORG-WB1'));
        db.auth_sessions.push(
          buildSampleSession('SES-ACTIVE', 'USR-WB1', {
            expires_at: '2028-01-01T00:00:00.000Z',
            revoked_at: null,
          }),
          buildSampleSession('SES-EXPIRED', 'USR-WB1', {
            session_token_hash: '1'.repeat(64),
            expires_at: '2025-01-01T00:00:00.000Z',
            revoked_at: null,
          }),
          buildSampleSession('SES-REVOKED', 'USR-WB1', {
            session_token_hash: '2'.repeat(64),
            expires_at: '2028-01-01T00:00:00.000Z',
            revoked_at: '2026-11-25T00:00:00.000Z',
          })
        );
      });

      sim.clearQueryLog();
      await adapter.transact((db) => {
        db.memberships = db.memberships.filter((m) => m.id !== 'MEM-REMOVE');
        db.pending_invites = [];
        // Remove all 3 sessions from draft: only expired & revoked should emit scoped DELETEs
        db.auth_sessions = [];
      });

      const deletes = sim.getQueryLog().filter((q) => /^DELETE\b/i.test(q.sql));
      assert.equal(deletes.length, 4, 'Expected exactly 4 scoped DELETEs (1 membership, 1 invite, 2 eligible sessions)');

      assert.ok(
        deletes.some(
          (d) =>
            d.sql === 'DELETE FROM org_memberships WHERE id = $1 AND org_id = $2 AND user_id = $3' &&
            d.params[0] === 'MEM-REMOVE'
        )
      );
      assert.ok(
        deletes.some(
          (d) =>
            d.sql === 'DELETE FROM pending_invites WHERE id = $1 AND org_id = $2 AND email = $3' &&
            d.params[0] === 'INV-ACCEPT'
        )
      );
      const sessionDeletes = deletes.filter((d) => d.sql.includes('DELETE FROM auth_sessions'));
      assert.equal(sessionDeletes.length, 2);
      for (const sd of sessionDeletes) {
        assert.ok(
          sd.sql.includes('WHERE id = $1') &&
            sd.sql.includes('AND user_id = $2') &&
            sd.sql.includes('AND (revoked_at IS NOT NULL OR expires_at <= NOW())')
        );
      }

      const remaining = await adapter.readStateAsync();
      assert.equal(remaining.memberships.length, 1);
      assert.equal(remaining.pending_invites.length, 0);
      assert.equal(
        remaining.auth_sessions.length,
        1,
        'Active non-expired non-revoked session must NOT be deleted'
      );
      assert.equal(remaining.auth_sessions[0].id, 'SES-ACTIVE');

      return 'Scoped DELETEs executed for membership, invite, expired & revoked sessions; active session preserved';
    }
  );

  // 7. Uniqueness violations (23505) preserve PG error details & rollback without COMMIT
  await runCheck(
    'Maps PostgreSQL 23505 uniqueness violations preserving constraint metadata and rolls back without COMMIT',
    async () => {
      const sim = createStatefulMockPgPool();
      const adapter = new PostgresStorageAdapter(sim.pool);
      await adapter.initialize();

      await adapter.transact((db) => {
        db.users.push(buildSampleUser('USR-1', 'Finance@Studio.Example'));
        db.organisations.push(buildSampleOrg('ORG-1', 'USR-1'));
        db.contracts.push(buildSampleContract('CTR-1', 'ORG-1'));
        db.calculations.push(
          buildSampleCalculation('CALC-1', 'ORG-1', 'CTR-1', 'PAYMENT_CONFIRMED', 'WIRE-ABC-100')
        );
      });

      sim.clearQueryLog();
      let capturedErr: unknown = null;
      try {
        await adapter.transact((db) => {
          // Also add a valid org first to prove partial writes roll back on subsequent 23505
          db.organisations.push(buildSampleOrg('ORG-ROLLBACK', 'USR-1'));
          db.calculations.push(
            buildSampleCalculation('CALC-DUP-REF', 'ORG-1', 'CTR-1', 'PAYMENT_CONFIRMED', '  wire-abc-100 ')
          );
        });
      } catch (err) {
        capturedErr = err;
      }

      assert.ok(capturedErr instanceof PostgresPersistenceConflictError);
      assert.equal(capturedErr.code, 'DUPLICATE_PAYMENT_REFERENCE');
      assert.equal(capturedErr.httpStatus, 409);
      assert.equal(capturedErr.pgCode, '23505');
      assert.equal(capturedErr.constraint, 'idx_calculations_org_payment_ref_ci_unique');
      assert.equal(capturedErr.table, 'calculations');
      assert.ok(capturedErr.detail && capturedErr.detail.includes('wire-abc-100'));

      const log = sim.getQueryLog();
      assert.ok(!log.some((q) => q.sql === 'COMMIT'), 'COMMIT must NOT run after 23505 failure');
      assert.ok(log.some((q) => q.sql === 'ROLLBACK'), 'ROLLBACK must run after 23505 failure');

      // Verify ORG-ROLLBACK was rolled back
      const stateAfter = await adapter.readStateAsync();
      assert.ok(!stateAfter.organisations.some((o) => o.id === 'ORG-ROLLBACK'));

      // Also verify case-insensitive duplicate email maps to DUPLICATE_EMAIL
      await assert.rejects(
        () =>
          adapter.transact((db) => {
            db.users.push(buildSampleUser('USR-2', 'finance@studio.example'));
          }),
        (err: unknown) =>
          err instanceof PostgresPersistenceConflictError &&
          err.code === 'DUPLICATE_EMAIL' &&
          err.pgCode === '23505' &&
          err.constraint === 'idx_users_email_ci_unique'
      );

      return '23505 mapped to DUPLICATE_PAYMENT_REFERENCE & DUPLICATE_EMAIL with PG metadata; 0 COMMIT, full ROLLBACK';
    }
  );

  // 8. Rollback on mutator error AND mid-write SQL failure; no COMMIT; balanced client release
  await runCheck(
    'Rolls back cleanly on mutator throw and mid-write SQL failure with no COMMIT and balanced release',
    async () => {
      const sim = createStatefulMockPgPool();
      const adapter = new PostgresStorageAdapter(sim.pool);
      await adapter.initialize();

      // 8a. Mutator throws after mutating draft
      sim.clearQueryLog();
      await assert.rejects(
        () =>
          adapter.transact((db) => {
            db.users.push(buildSampleUser('USR-NEVER', 'never@wb.example'));
            throw new Error('MUTATOR_ABORTED');
          }),
        /MUTATOR_ABORTED/
      );
      let log = sim.getQueryLog();
      assert.ok(!log.some((q) => q.sql === 'COMMIT'), 'No COMMIT when mutator throws');
      assert.ok(log.some((q) => q.sql === 'ROLLBACK'), 'ROLLBACK required when mutator throws');
      assert.equal(
        log.filter((q) => /^INSERT\b/i.test(q.sql)).length,
        0,
        'No writes issued when mutator throws'
      );

      // 8b. Mid-write SQL failure after users succeeds and organisations fails
      sim.clearQueryLog();
      sim.setFaultInjector((sql) => {
        if (/^INSERT INTO organisations/i.test(sql)) {
          throw new Error('SIMULATED_DISK_IO_ERROR');
        }
      });
      await assert.rejects(
        () =>
          adapter.transact((db) => {
            db.users.push(buildSampleUser('USR-PARTIAL', 'partial@wb.example'));
            db.organisations.push(buildSampleOrg('ORG-PARTIAL', 'USR-PARTIAL'));
          }),
        /SIMULATED_DISK_IO_ERROR/
      );
      sim.setFaultInjector(null);

      log = sim.getQueryLog();
      assert.ok(!log.some((q) => q.sql === 'COMMIT'), 'No COMMIT after mid-write SQL failure');
      assert.ok(log.some((q) => q.sql === 'ROLLBACK'), 'ROLLBACK required after mid-write SQL failure');

      const state = await adapter.readStateAsync();
      assert.equal(state.users.length, 0, 'Partial user write was rolled back');
      assert.equal(state.organisations.length, 0);

      const stats = sim.getStats();
      assert.equal(
        stats.connectCount,
        stats.releaseCount,
        `connect (${stats.connectCount}) and release (${stats.releaseCount}) must always be balanced`
      );
      assert.equal(stats.poolQueryCalls, 0);

      return `Mutator error & mid-write SQL error rolled back with 0 COMMITs; connect/release balanced (${stats.connectCount}/${stats.releaseCount})`;
    }
  );

  // 9. JsonFileStorageAdapter regression protection on isolated temp path
  await runCheck(
    'JsonFileStorageAdapter behavior remains unchanged on isolated temp storage',
    async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'streamsplit-7b2b2-json-'));
      const tmpFile = path.join(tmpDir, 'product_db.json');
      try {
        await runWithProductDbFile(tmpFile, async () => {
          const jsonAdapter = new JsonFileStorageAdapter();
          await jsonAdapter.initialize();
          await jsonAdapter.transact((db) => {
            db.users.push(buildSampleUser('USR-JSON-1', 'json@wb.example'));
            db.organisations.push(buildSampleOrg('ORG-JSON-1', 'USR-JSON-1'));
          });
          const readBack = await jsonAdapter.readStateAsync();
          assert.equal(readBack.schema_version, CURRENT_SCHEMA_VERSION);
          assert.equal(readBack.users.length, 1);
          assert.equal(readBack.organisations.length, 1);
        });
        return `JsonFileStorageAdapter unchanged (schema_version=${CURRENT_SCHEMA_VERSION}, isolated temp round-trip intact)`;
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  );

  // 10. Production JSON files untouched
  await runCheck('Production JSON data files remained byte-for-byte untouched', () => {
    const prodLedgerHashAfter = sha256File(prodLedgerPath);
    const prodDbHashAfter = sha256File(prodDbPath);
    assert.equal(prodLedgerHashAfter, prodLedgerHashBefore);
    assert.equal(prodDbHashAfter, prodDbHashBefore);
    return 'audit_ledger.json & streamsplit_product_db.json untouched';
  });

  const passedCount = results.filter((r) => r.passed).length;
  console.log(`\nPhase 7B.2b2 Verification Summary: ${passedCount}/${results.length} checks passed.`);
  if (passedCount !== results.length) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('Fatal error in phase7b_postgres_writeback.ts:', err);
  process.exit(1);
});
