import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ContractRecord,
  ContractVersion,
  IdempotencyRecord,
  OrgMembership,
  Organisation,
  PayoutStatus,
  PersistedCalculationRecord,
  PersistedWebhookAuditRecord,
  ProductActivityEvent,
  StorageHealthReport,
} from '../../src/types/streamsplit.ts';
import { CURRENT_SCHEMA_VERSION, MIGRATION_DEFINITIONS } from './migrations.ts';
import type {
  PendingInviteRecord,
  PersistedAuthSession,
  ProductDatabaseSchema,
  StorageAdapter,
  StoredUserRecord,
  TransactOptions,
} from './types.ts';

export interface PostgresAdapterOptions {
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

const DEFAULT_MAX_TX_ATTEMPTS = 4;
const MAX_ALLOWED_TX_ATTEMPTS = 4;
const DEFAULT_BASE_BACKOFF_MS = 15;
const DEFAULT_MAX_BACKOFF_MS = 150;
const RETRYABLE_PG_SQLSTATES = new Set(['40001', '40P01']);

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface PgErrorLike extends Error {
  code?: string;
  constraint?: string;
  table?: string;
  column?: string;
  detail?: string;
}

export class PostgresPersistenceConflictError extends Error {
  public readonly code: string;
  public readonly httpStatus: number;
  public readonly pgCode?: string;
  public readonly constraint?: string;
  public readonly table?: string;
  public readonly column?: string;
  public readonly detail?: string;
  public readonly cause?: unknown;

  constructor(params: {
    code: string;
    message: string;
    httpStatus?: number;
    pgCode?: string;
    constraint?: string;
    table?: string;
    column?: string;
    detail?: string;
    cause?: unknown;
  }) {
    super(params.message);
    this.name = 'PostgresPersistenceConflictError';
    this.code = params.code;
    this.httpStatus = params.httpStatus ?? 409;
    this.pgCode = params.pgCode;
    this.constraint = params.constraint;
    this.table = params.table;
    this.column = params.column;
    this.detail = params.detail;
    this.cause = params.cause;
  }
}

const VALID_PAYOUT_STATUSES = new Set<PayoutStatus>([
  'CALCULATED',
  'PENDING_SETTLEMENT',
  'PAYMENT_CONFIRMED',
]);

const UNIQUE_CONSTRAINT_ERROR_CODES: Record<string, string> = {
  idx_users_email_ci_unique: 'DUPLICATE_EMAIL',
  users_email_key: 'DUPLICATE_EMAIL',
  idx_users_firebase_uid_unique: 'DUPLICATE_FIREBASE_UID',
  idx_users_oidc_subject_unique: 'DUPLICATE_OIDC_SUBJECT',
  idx_calculations_org_payment_ref_ci_unique: 'DUPLICATE_PAYMENT_REFERENCE',
  idx_calculations_org_payment_ref_unique: 'DUPLICATE_PAYMENT_REFERENCE',
  webhook_audits_org_id_contract_record_id_webhook_id_key: 'DUPLICATE_WEBHOOK_AUDIT',
  idempotency_records_org_id_operation_idempotency_key_key: 'DUPLICATE_IDEMPOTENCY_KEY',
  org_memberships_org_id_user_id_key: 'DUPLICATE_MEMBERSHIP',
  pending_invites_org_id_email_key: 'DUPLICATE_PENDING_INVITE',
  contract_versions_contract_record_id_version_number_key: 'DUPLICATE_CONTRACT_VERSION',
  auth_sessions_session_token_hash_key: 'DUPLICATE_SESSION_TOKEN',
};

function stableSerialize(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableSerialize(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableSerialize(obj[k])}`).join(',')}}`;
}

export function mapUniqueConstraintToCode(constraint?: string): string {
  if (!constraint) return 'UNIQUE_VIOLATION';
  return UNIQUE_CONSTRAINT_ERROR_CODES[constraint] || 'UNIQUE_VIOLATION';
}

export function isRetryablePostgresError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  if (err instanceof PostgresPersistenceConflictError) return false;
  const code = (err as PgErrorLike).code;
  return typeof code === 'string' && RETRYABLE_PG_SQLSTATES.has(code);
}

export interface PgClientLike {
  query<R = Record<string, unknown>>(
    sql: string,
    params?: unknown[]
  ): Promise<{ rows: R[]; rowCount?: number | null }>;
  release(): void;
}

export interface PgPoolLike {
  query<R = Record<string, unknown>>(
    sql: string,
    params?: unknown[]
  ): Promise<{ rows: R[]; rowCount?: number | null }>;
  connect(): Promise<PgClientLike>;
  end(): Promise<void>;
}

/**
 * PostgreSQL / Cloud SQL persistence adapter prepared for future multi-instance deployment.
 * Uses strict parameterized queries ($1, $2), explicit BEGIN/COMMIT/ROLLBACK transaction boundaries,
 * and versioned SQL migrations from server/db/migrations/*.sql.
 *
 * Requires installing `pg` and configuring DATABASE_URL (or Cloud SQL Unix socket) when activated via
 * STREAMSPLIT_STORAGE_PROVIDER=postgresql.
 */
export class PostgresStorageAdapter implements StorageAdapter {
  public readonly provider = 'postgresql' as const;
  private pool: PgPoolLike | null;
  private initialized = false;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly randomFn: () => number;

  constructor(injectedPool?: PgPoolLike, options?: PostgresAdapterOptions) {
    this.pool = injectedPool || null;
    this.baseBackoffMs = Math.max(1, options?.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, options?.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS);
    this.sleepFn = options?.sleep ?? defaultSleep;
    this.randomFn = options?.random ?? Math.random;
  }

  private computeRetryBackoffMs(failedAttempt: number): number {
    const expBase = this.baseBackoffMs * Math.pow(2, Math.max(0, failedAttempt - 1));
    const rand = Math.min(0.999999, Math.max(0, this.randomFn()));
    const delayMs = Math.round(expBase + rand * expBase);
    return Math.min(this.maxBackoffMs, Math.max(1, delayMs));
  }

  private async ensurePool(): Promise<PgPoolLike> {
    if (this.pool) return this.pool;
    const connectionString = process.env.DATABASE_URL?.trim();
    if (!connectionString) {
      throw new Error(
        'PostgreSQL storage requires DATABASE_URL environment variable (Cloud SQL connection string).'
      );
    }

    try {
      const pgModuleName = 'pg';
      const pgMod = (await import(/* @vite-ignore */ pgModuleName)) as {
        Pool?: new (cfg: { connectionString: string; max?: number }) => PgPoolLike;
        default?: { Pool: new (cfg: { connectionString: string; max?: number }) => PgPoolLike };
      };
      const PoolCtor = pgMod.Pool || pgMod.default?.Pool;
      if (!PoolCtor) {
        throw new Error('Loaded pg module does not export Pool.');
      }
      this.pool = new PoolCtor({
        connectionString,
        max: Number(process.env.PGPOOL_MAX || 10),
      });
      return this.pool;
    } catch (err) {
      throw new Error(
        `PostgreSQL driver ("pg") is not installed or failed to initialize: ${(err as Error).message}`
      );
    }
  }

  async initialize(): Promise<void> {
    const pool = await this.ensurePool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
      `);
      const appliedRes = await client.query<{ version: number }>(
        'SELECT version FROM schema_migrations ORDER BY version ASC'
      );
      const applied = new Set(appliedRes.rows.map((r) => Number(r.version)));

      for (const migration of MIGRATION_DEFINITIONS) {
        if (applied.has(migration.version)) continue;
        const sqlPath = path.resolve(process.cwd(), migration.sqlFile);
        const sql = fs.readFileSync(sqlPath, 'utf-8');
        await client.query(sql);
        await client.query(
          'INSERT INTO schema_migrations (version, name) VALUES ($1, $2) ON CONFLICT (version) DO NOTHING',
          [migration.version, migration.name]
        );
      }
      await client.query('COMMIT');
      this.initialized = true;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  readState(): ProductDatabaseSchema {
    throw new Error(
      'Synchronous readState() is unsupported on PostgresStorageAdapter. Use async transact() / readStateAsync().'
    );
  }

  private normalizeTimestamp(value: unknown): string {
    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? '' : value.toISOString();
    }
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (!trimmed) return '';
      const parsed = new Date(trimmed);
      return Number.isNaN(parsed.getTime()) ? trimmed : parsed.toISOString();
    }
    return '';
  }

  private normalizeNullableTimestamp(value: unknown): string | null {
    if (value === null || value === undefined) return null;
    const normalized = this.normalizeTimestamp(value);
    return normalized ? normalized : null;
  }

  private normalizeDateOnly(value: unknown): string {
    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? '' : value.toISOString().slice(0, 10);
    }
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (!trimmed) return '';
      if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
        return trimmed.slice(0, 10);
      }
      const parsed = new Date(trimmed);
      return Number.isNaN(parsed.getTime()) ? trimmed : parsed.toISOString().slice(0, 10);
    }
    return '';
  }

  private normalizeTrimmedString(value: unknown, fallback = ''): string {
    if (typeof value === 'string') {
      const trimmed = value.trim();
      return trimmed || fallback;
    }
    if (value === null || value === undefined) return fallback;
    const str = String(value).trim();
    return str || fallback;
  }

  private normalizeNullableTrimmedString(value: unknown): string | null {
    if (value === null || value === undefined) return null;
    const trimmed = String(value).trim();
    return trimmed ? trimmed : null;
  }

  private normalizeJsonValue<T>(value: unknown, fallback: T): T {
    if (value === null || value === undefined) return fallback;
    if (typeof value === 'string') {
      try {
        return JSON.parse(value) as T;
      } catch {
        return fallback;
      }
    }
    return value as T;
  }

  private normalizeJsonArray<T>(value: unknown, fallback: T[] = []): T[] {
    const parsed = this.normalizeJsonValue<unknown>(value, fallback);
    return Array.isArray(parsed) ? (parsed as T[]) : fallback;
  }

  private normalizeJsonObject<T>(value: unknown, fallback: T): T {
    const parsed = this.normalizeJsonValue<unknown>(value, fallback);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as T;
    }
    return fallback;
  }

  private normalizeNullableJsonObject<T>(value: unknown): T | null {
    if (value === null || value === undefined) return null;
    const parsed = this.normalizeJsonValue<unknown>(value, null);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as T;
    }
    return null;
  }

  /**
   * Reads and normalizes the full application state strictly through the supplied PostgreSQL client.
   * Never accesses this.pool, making it safe for transactional execution on a dedicated client.
   */
  async readStateOnClient(client: PgClientLike): Promise<ProductDatabaseSchema> {
    const migrationsRes = await client.query<Record<string, unknown>>(
      'SELECT version, name, applied_at FROM schema_migrations ORDER BY version ASC'
    );
    const usersRes = await client.query<Record<string, unknown>>(
      'SELECT id, email, name, password_hash, password_salt, created_at, account_status, email_verified, firebase_uid, oidc_subject, auth_providers, migration_status, mfa_enrolled, mfa_factors, sessions_revoked_before, last_login_at, last_reauth_at FROM users'
    );
    const orgsRes = await client.query<Record<string, unknown>>(
      'SELECT id, name, slug, org_type, is_sandbox, created_by, created_at FROM organisations'
    );
    const membershipsRes = await client.query<Record<string, unknown>>(
      'SELECT id, org_id, user_id, user_email, user_name, role, membership_status, invited_by, joined_at FROM org_memberships'
    );
    const invitesRes = await client.query<Record<string, unknown>>(
      'SELECT id, org_id, email, name, role, invited_by, created_at FROM pending_invites'
    );
    const contractsRes = await client.query<Record<string, unknown>>(
      'SELECT * FROM contracts ORDER BY updated_at DESC'
    );
    const versionsRes = await client.query<Record<string, unknown>>(
      'SELECT * FROM contract_versions ORDER BY version_number ASC'
    );
    const calcsRes = await client.query<Record<string, unknown>>(
      'SELECT * FROM calculations ORDER BY calculated_at DESC'
    );
    const webhooksRes = await client.query<Record<string, unknown>>(
      'SELECT * FROM webhook_audits ORDER BY audited_at DESC'
    );
    const idemRes = await client.query<Record<string, unknown>>(
      'SELECT * FROM idempotency_records ORDER BY created_at DESC'
    );
    const sessionsRes = await client.query<Record<string, unknown>>(
      'SELECT * FROM auth_sessions ORDER BY created_at DESC'
    );
    const activityRes = await client.query<Record<string, unknown>>(
      'SELECT * FROM activity_events ORDER BY timestamp ASC'
    );

    const migrationsApplied: ProductDatabaseSchema['migrations_applied'] = migrationsRes.rows.map(
      (m) => ({
        version: Number(m.version),
        name: String(m.name),
        applied_at: this.normalizeTimestamp(m.applied_at),
      })
    );

    const users: ProductDatabaseSchema['users'] = usersRes.rows.map((u) => {
      const authProviders = this.normalizeJsonArray<
        NonNullable<ProductDatabaseSchema['users'][number]['auth_providers']>[number]
      >(u.auth_providers, []);
      return {
        id: String(u.id),
        email: String(u.email),
        name: String(u.name),
        password_hash: String(u.password_hash),
        password_salt: String(u.password_salt),
        created_at: this.normalizeTimestamp(u.created_at),
        account_status:
          (u.account_status as ProductDatabaseSchema['users'][number]['account_status']) ||
          'ACTIVE',
        email_verified: Boolean(u.email_verified),
        firebase_uid: this.normalizeNullableTrimmedString(u.firebase_uid),
        oidc_subject: this.normalizeNullableTrimmedString(u.oidc_subject),
        auth_providers: authProviders.length > 0 ? authProviders : ['local_legacy'],
        migration_status:
          (u.migration_status as ProductDatabaseSchema['users'][number]['migration_status']) ||
          'LEGACY_LOCAL',
        mfa_enrolled: Boolean(u.mfa_enrolled),
        mfa_factors: this.normalizeJsonArray<string>(u.mfa_factors, []),
        sessions_revoked_before: this.normalizeNullableTimestamp(u.sessions_revoked_before),
        last_login_at: this.normalizeNullableTimestamp(u.last_login_at),
        last_reauth_at: this.normalizeNullableTimestamp(u.last_reauth_at),
      };
    });

    const organisations: ProductDatabaseSchema['organisations'] = orgsRes.rows.map((o) => ({
      id: String(o.id),
      name: String(o.name),
      slug: String(o.slug),
      org_type: o.org_type as ProductDatabaseSchema['organisations'][number]['org_type'],
      is_sandbox: Boolean(o.is_sandbox),
      created_by: String(o.created_by),
      created_at: this.normalizeTimestamp(o.created_at),
    }));

    const memberships: ProductDatabaseSchema['memberships'] = membershipsRes.rows.map((m) => ({
      id: String(m.id),
      org_id: String(m.org_id),
      user_id: String(m.user_id),
      user_email: String(m.user_email),
      user_name: String(m.user_name),
      role: m.role as ProductDatabaseSchema['memberships'][number]['role'],
      membership_status:
        (m.membership_status as ProductDatabaseSchema['memberships'][number]['membership_status']) ||
        'ACTIVE',
      invited_by: String(m.invited_by),
      joined_at: this.normalizeTimestamp(m.joined_at),
    }));

    const pendingInvites: ProductDatabaseSchema['pending_invites'] = invitesRes.rows.map((inv) => ({
      id: String(inv.id),
      org_id: String(inv.org_id),
      email: String(inv.email),
      name: String(inv.name),
      role: inv.role as ProductDatabaseSchema['pending_invites'][number]['role'],
      invited_by: String(inv.invited_by),
      created_at: this.normalizeTimestamp(inv.created_at),
    }));

    const versionsByContract = new Map<string, ContractVersion[]>();
    for (const v of versionsRes.rows) {
      const cid = String(v.contract_record_id);
      const arr = versionsByContract.get(cid) || [];
      arr.push(this.mapContractVersionRow(v));
      versionsByContract.set(cid, arr);
    }

    for (const arr of versionsByContract.values()) {
      arr.sort((a, b) => a.version_number - b.version_number);
    }

    const contracts: ContractRecord[] = contractsRes.rows.map((c) => {
      const contractId = String(c.id);
      return this.mapContractRow(c, versionsByContract.get(contractId) || []);
    });

    const calculations: ProductDatabaseSchema['calculations'] = calcsRes.rows.map((calc) => ({
      id: String(calc.id),
      org_id: String(calc.org_id),
      contract_record_id: String(calc.contract_record_id),
      contract_code: String(calc.contract_code),
      contract_title: String(calc.contract_title),
      version_number: Number(calc.version_number),
      rules_hash: this.normalizeTrimmedString(calc.rules_hash),
      period_label: String(calc.period_label),
      period_start: this.normalizeDateOnly(calc.period_start),
      period_end: this.normalizeDateOnly(calc.period_end),
      inputs: this.normalizeJsonObject<ProductDatabaseSchema['calculations'][number]['inputs']>(
        calc.inputs,
        {} as ProductDatabaseSchema['calculations'][number]['inputs']
      ),
      result: this.normalizeJsonObject<ProductDatabaseSchema['calculations'][number]['result']>(
        calc.result,
        {} as ProductDatabaseSchema['calculations'][number]['result']
      ),
      payout_status:
        calc.payout_status as ProductDatabaseSchema['calculations'][number]['payout_status'],
      payment_reference: (calc.payment_reference as string | null) ?? null,
      paid_confirmed_at: this.normalizeNullableTimestamp(calc.paid_confirmed_at),
      paid_confirmed_by: (calc.paid_confirmed_by as string | null) ?? null,
      calculated_by: String(calc.calculated_by),
      calculated_by_email: String(calc.calculated_by_email),
      calculated_at: this.normalizeTimestamp(calc.calculated_at),
      ledger_entry_hash: this.normalizeNullableTrimmedString(calc.ledger_entry_hash),
    }));

    const webhookAudits: ProductDatabaseSchema['webhook_audits'] = webhooksRes.rows.map((w) => ({
      id: String(w.id),
      org_id: String(w.org_id),
      contract_record_id: String(w.contract_record_id),
      contract_code: String(w.contract_code),
      version_number: Number(w.version_number),
      webhook_id: String(w.webhook_id),
      provider: this.normalizeTrimmedString(w.provider, 'unknown'),
      payload_hash: this.normalizeTrimmedString(w.payload_hash),
      audit: this.normalizeJsonObject<ProductDatabaseSchema['webhook_audits'][number]['audit']>(
        w.audit,
        {} as ProductDatabaseSchema['webhook_audits'][number]['audit']
      ),
      model_id: String(w.model_id),
      telemetry: this.normalizeJsonObject<
        ProductDatabaseSchema['webhook_audits'][number]['telemetry']
      >(w.telemetry, {} as ProductDatabaseSchema['webhook_audits'][number]['telemetry']),
      ledger_entry_hash: this.normalizeTrimmedString(w.ledger_entry_hash),
      audited_by: String(w.audited_by),
      audited_at: this.normalizeTimestamp(w.audited_at),
    }));

    const idempotencyRecords: ProductDatabaseSchema['idempotency_records'] = idemRes.rows.map(
      (r) => ({
        id: String(r.id),
        org_id: String(r.org_id),
        operation: String(r.operation),
        idempotency_key: String(r.idempotency_key),
        request_hash: this.normalizeTrimmedString(r.request_hash),
        status_code: Number(r.status_code),
        response_body: this.normalizeJsonValue<unknown>(r.response_body, null),
        created_at: this.normalizeTimestamp(r.created_at),
      })
    );

    const authSessions: ProductDatabaseSchema['auth_sessions'] = sessionsRes.rows.map((s) => ({
      id: String(s.id),
      session_token_hash: this.normalizeTrimmedString(s.session_token_hash),
      user_id: String(s.user_id),
      provider: s.provider as ProductDatabaseSchema['auth_sessions'][number]['provider'],
      firebase_uid: this.normalizeNullableTrimmedString(s.firebase_uid),
      csrf_token: String(s.csrf_token),
      mfa_verified: Boolean(s.mfa_verified),
      mfa_factors: this.normalizeJsonArray<string>(s.mfa_factors, []),
      auth_time: this.normalizeTimestamp(s.auth_time),
      created_at: this.normalizeTimestamp(s.created_at),
      expires_at: this.normalizeTimestamp(s.expires_at),
      revoked_at: this.normalizeNullableTimestamp(s.revoked_at),
      revocation_reason: (s.revocation_reason as string | null) ?? null,
      last_reauth_at: this.normalizeNullableTimestamp(s.last_reauth_at),
      ip_hint: (s.ip_hint as string | null) ?? null,
      user_agent_hint: (s.user_agent_hint as string | null) ?? null,
    }));

    const activityEvents: ProductDatabaseSchema['activity_events'] = activityRes.rows.map((a) => ({
      id: String(a.id),
      org_id: String(a.org_id),
      contract_record_id: (a.contract_record_id as string | null) ?? null,
      contract_code: (a.contract_code as string | null) ?? null,
      version_number:
        a.version_number === null || a.version_number === undefined
          ? null
          : Number(a.version_number),
      event_type: a.event_type as ProductDatabaseSchema['activity_events'][number]['event_type'],
      actor_user_id: String(a.actor_user_id),
      actor_email: String(a.actor_email),
      actor_role: a.actor_role as ProductDatabaseSchema['activity_events'][number]['actor_role'],
      summary: String(a.summary),
      source_clauses: this.normalizeJsonArray<string>(a.source_clauses, []),
      ledger_entry_hash: this.normalizeNullableTrimmedString(a.ledger_entry_hash),
      timestamp: this.normalizeTimestamp(a.timestamp),
    }));

    return {
      schema_version: CURRENT_SCHEMA_VERSION,
      migrations_applied: migrationsApplied,
      users,
      organisations,
      memberships,
      pending_invites: pendingInvites,
      contracts,
      calculations,
      webhook_audits: webhookAudits,
      idempotency_records: idempotencyRecords,
      auth_sessions: authSessions,
      activity_events: activityEvents,
    };
  }

  async readStateAsync(): Promise<ProductDatabaseSchema> {
    const pool = await this.ensurePool();
    if (!this.initialized) {
      await this.initialize();
    }
    const client = await pool.connect();
    try {
      return await this.readStateOnClient(client);
    } finally {
      client.release();
    }
  }

  private generateVersionRowId(): string {
    return `VER-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
  }

  private async executeWriteQuery<R = Record<string, unknown>>(
    client: PgClientLike,
    sql: string,
    params: unknown[],
    context: { table: string; entityId?: string }
  ): Promise<{ rows: R[]; rowCount?: number | null }> {
    try {
      return await client.query<R>(sql, params);
    } catch (err) {
      if (err instanceof PostgresPersistenceConflictError) {
        throw err;
      }
      const pgErr = err as PgErrorLike;
      if (pgErr && typeof pgErr.code === 'string') {
        if (pgErr.code === '23505') {
          const domainCode = mapUniqueConstraintToCode(pgErr.constraint);
          throw new PostgresPersistenceConflictError({
            code: domainCode,
            message: `Unique constraint violation on ${pgErr.table || context.table}${
              pgErr.constraint ? ` (${pgErr.constraint})` : ''
            }.`,
            httpStatus: 409,
            pgCode: pgErr.code,
            constraint: pgErr.constraint,
            table: pgErr.table || context.table,
            column: pgErr.column,
            detail: pgErr.detail,
            cause: err,
          });
        }
        if (pgErr.code === '23503') {
          throw new PostgresPersistenceConflictError({
            code: 'FOREIGN_KEY_VIOLATION',
            message: `Foreign key constraint violation on ${pgErr.table || context.table}${
              pgErr.constraint ? ` (${pgErr.constraint})` : ''
            }.`,
            httpStatus: 409,
            pgCode: pgErr.code,
            constraint: pgErr.constraint,
            table: pgErr.table || context.table,
            column: pgErr.column,
            detail: pgErr.detail,
            cause: err,
          });
        }
        if (pgErr.code === '23514') {
          throw new PostgresPersistenceConflictError({
            code: 'CHECK_VIOLATION',
            message: `Check constraint violation on ${pgErr.table || context.table}${
              pgErr.constraint ? ` (${pgErr.constraint})` : ''
            }.`,
            httpStatus: 422,
            pgCode: pgErr.code,
            constraint: pgErr.constraint,
            table: pgErr.table || context.table,
            column: pgErr.column,
            detail: pgErr.detail,
            cause: err,
          });
        }
      }
      throw err;
    }
  }

  private normalizeUserForWrite(u: StoredUserRecord) {
    const authProviders =
      Array.isArray(u.auth_providers) && u.auth_providers.length > 0
        ? u.auth_providers
        : (['local_legacy'] as NonNullable<StoredUserRecord['auth_providers']>);
    return {
      id: String(u.id),
      email: String(u.email),
      name: String(u.name),
      password_hash: String(u.password_hash),
      password_salt: String(u.password_salt),
      created_at: this.normalizeTimestamp(u.created_at),
      account_status: u.account_status || 'ACTIVE',
      email_verified: Boolean(u.email_verified),
      firebase_uid: this.normalizeNullableTrimmedString(u.firebase_uid),
      oidc_subject: this.normalizeNullableTrimmedString(u.oidc_subject),
      auth_providers: authProviders,
      migration_status: u.migration_status || 'LEGACY_LOCAL',
      mfa_enrolled: Boolean(u.mfa_enrolled),
      mfa_factors: Array.isArray(u.mfa_factors) ? u.mfa_factors : [],
      sessions_revoked_before: this.normalizeNullableTimestamp(u.sessions_revoked_before),
      last_login_at: this.normalizeNullableTimestamp(u.last_login_at),
      last_reauth_at: this.normalizeNullableTimestamp(u.last_reauth_at),
    };
  }

  private normalizeOrgForWrite(o: Organisation) {
    return {
      id: String(o.id),
      name: String(o.name),
      slug: String(o.slug),
      org_type: o.org_type,
      is_sandbox: Boolean(o.is_sandbox),
      created_by: String(o.created_by),
      created_at: this.normalizeTimestamp(o.created_at),
    };
  }

  private normalizeMembershipForWrite(m: OrgMembership) {
    return {
      id: String(m.id),
      org_id: String(m.org_id),
      user_id: String(m.user_id),
      user_email: String(m.user_email),
      user_name: String(m.user_name),
      role: m.role,
      membership_status: m.membership_status || 'ACTIVE',
      invited_by: String(m.invited_by),
      joined_at: this.normalizeTimestamp(m.joined_at),
    };
  }

  private normalizeInviteForWrite(inv: PendingInviteRecord) {
    return {
      id: String(inv.id),
      org_id: String(inv.org_id),
      email: String(inv.email),
      name: String(inv.name),
      role: inv.role,
      invited_by: String(inv.invited_by),
      created_at: this.normalizeTimestamp(inv.created_at),
    };
  }

  private normalizeContractMetaForWrite(c: ContractRecord) {
    return {
      id: String(c.id),
      org_id: String(c.org_id),
      contract_code: String(c.contract_code),
      title: String(c.title),
      counterparty: String(c.counterparty),
      contract_type: c.contract_type,
      currency: this.normalizeTrimmedString(c.currency, 'USD'),
      status: c.status,
      created_by: String(c.created_by),
      created_by_email: String(c.created_by_email),
      created_at: this.normalizeTimestamp(c.created_at),
      updated_at: this.normalizeTimestamp(c.updated_at),
      submitted_for_review_at: this.normalizeNullableTimestamp(c.submitted_for_review_at),
      submitted_by: c.submitted_by ?? null,
      approved_at: this.normalizeNullableTimestamp(c.approved_at),
      approved_by: c.approved_by ?? null,
      rejected_at: this.normalizeNullableTimestamp(c.rejected_at),
      rejected_by: c.rejected_by ?? null,
      rejection_reason: c.rejection_reason ?? null,
      last_error: c.last_error ?? null,
      current_version_number: Number(c.current_version_number),
    };
  }

  private normalizeContractVersionForWrite(
    orgId: string,
    contractRecordId: string,
    v: ContractVersion
  ) {
    return {
      org_id: String(orgId),
      contract_record_id: String(contractRecordId),
      version_number: Number(v.version_number),
      created_at: this.normalizeTimestamp(v.created_at),
      created_by: String(v.created_by),
      created_by_email: String(v.created_by_email),
      change_summary: String(v.change_summary),
      is_amendment: Boolean(v.is_amendment),
      original_file_name: String(v.original_file_name),
      original_text: String(v.original_text),
      has_pdf_attachment: Boolean(v.has_pdf_attachment),
      pdf_sha256: this.normalizeNullableTrimmedString(v.pdf_sha256),
      status: v.status,
      rules_graph: v.rules_graph ?? null,
      rules_hash: this.normalizeNullableTrimmedString(v.rules_hash),
      compile_error: v.compile_error ?? null,
      telemetry: v.telemetry ?? null,
    };
  }

  private normalizeCalculationForWrite(calc: PersistedCalculationRecord) {
    return {
      id: String(calc.id),
      org_id: String(calc.org_id),
      contract_record_id: String(calc.contract_record_id),
      contract_code: String(calc.contract_code),
      contract_title: String(calc.contract_title),
      version_number: Number(calc.version_number),
      rules_hash: this.normalizeTrimmedString(calc.rules_hash),
      period_label: String(calc.period_label),
      period_start: this.normalizeDateOnly(calc.period_start),
      period_end: this.normalizeDateOnly(calc.period_end),
      inputs: calc.inputs,
      result: calc.result,
      payout_status: calc.payout_status,
      payment_reference: this.normalizeNullableTrimmedString(calc.payment_reference),
      paid_confirmed_at: this.normalizeNullableTimestamp(calc.paid_confirmed_at),
      paid_confirmed_by: calc.paid_confirmed_by ?? null,
      calculated_by: String(calc.calculated_by),
      calculated_by_email: String(calc.calculated_by_email),
      calculated_at: this.normalizeTimestamp(calc.calculated_at),
      ledger_entry_hash: this.normalizeNullableTrimmedString(calc.ledger_entry_hash),
    };
  }

  private extractImmutableCalculationFields(
    calc: ReturnType<PostgresStorageAdapter['normalizeCalculationForWrite']>
  ) {
    return {
      id: calc.id,
      org_id: calc.org_id,
      contract_record_id: calc.contract_record_id,
      contract_code: calc.contract_code,
      contract_title: calc.contract_title,
      version_number: calc.version_number,
      rules_hash: calc.rules_hash,
      period_label: calc.period_label,
      period_start: calc.period_start,
      period_end: calc.period_end,
      inputs: calc.inputs,
      result: calc.result,
      calculated_by: calc.calculated_by,
      calculated_by_email: calc.calculated_by_email,
      calculated_at: calc.calculated_at,
      ledger_entry_hash: calc.ledger_entry_hash,
    };
  }

  private normalizeWebhookAuditForWrite(w: PersistedWebhookAuditRecord) {
    return {
      id: String(w.id),
      org_id: String(w.org_id),
      contract_record_id: String(w.contract_record_id),
      contract_code: String(w.contract_code),
      version_number: Number(w.version_number),
      webhook_id: String(w.webhook_id),
      provider: this.normalizeTrimmedString(w.provider, 'unknown'),
      payload_hash: this.normalizeTrimmedString(w.payload_hash),
      audit: w.audit,
      model_id: String(w.model_id),
      telemetry: w.telemetry,
      ledger_entry_hash: this.normalizeTrimmedString(w.ledger_entry_hash),
      audited_by: String(w.audited_by),
      audited_at: this.normalizeTimestamp(w.audited_at),
    };
  }

  private normalizeIdempotencyForWrite(r: IdempotencyRecord) {
    return {
      id: String(r.id),
      org_id: String(r.org_id),
      operation: String(r.operation),
      idempotency_key: String(r.idempotency_key),
      request_hash: this.normalizeTrimmedString(r.request_hash),
      status_code: Number(r.status_code),
      response_body: r.response_body ?? null,
      created_at: this.normalizeTimestamp(r.created_at),
    };
  }

  private normalizeAuthSessionForWrite(s: PersistedAuthSession) {
    return {
      id: String(s.id),
      session_token_hash: this.normalizeTrimmedString(s.session_token_hash),
      user_id: String(s.user_id),
      provider: s.provider,
      firebase_uid: this.normalizeNullableTrimmedString(s.firebase_uid),
      csrf_token: String(s.csrf_token),
      mfa_verified: Boolean(s.mfa_verified),
      mfa_factors: Array.isArray(s.mfa_factors) ? s.mfa_factors : [],
      auth_time: this.normalizeTimestamp(s.auth_time),
      created_at: this.normalizeTimestamp(s.created_at),
      expires_at: this.normalizeTimestamp(s.expires_at),
      revoked_at: this.normalizeNullableTimestamp(s.revoked_at),
      revocation_reason: s.revocation_reason ?? null,
      last_reauth_at: this.normalizeNullableTimestamp(s.last_reauth_at),
      ip_hint: s.ip_hint ?? null,
      user_agent_hint: s.user_agent_hint ?? null,
    };
  }

  private normalizeActivityEventForWrite(a: ProductActivityEvent) {
    return {
      id: String(a.id),
      org_id: String(a.org_id),
      contract_record_id: a.contract_record_id ?? null,
      contract_code: a.contract_code ?? null,
      version_number:
        a.version_number === null || a.version_number === undefined
          ? null
          : Number(a.version_number),
      event_type: a.event_type,
      actor_user_id: String(a.actor_user_id),
      actor_email: String(a.actor_email),
      actor_role: a.actor_role,
      summary: String(a.summary),
      source_clauses: Array.isArray(a.source_clauses) ? a.source_clauses : [],
      ledger_entry_hash: this.normalizeNullableTrimmedString(a.ledger_entry_hash),
      timestamp: this.normalizeTimestamp(a.timestamp),
    };
  }

  private isSessionEligibleForDeletion(session: PersistedAuthSession, nowMs: number): boolean {
    if (session.revoked_at) return true;
    const expiresMs = Date.parse(session.expires_at);
    return Number.isFinite(expiresMs) && expiresMs <= nowMs;
  }

  /**
   * Persists only actual normalized state changes between `before` and `after` strictly on the
   * supplied PostgreSQL transaction client. Never accesses `this.pool`, enforces foreign-key
   * ordering, protects append-only/financial records, and uses only parameterized SQL.
   */
  async persistStateDiffOnClient(
    client: PgClientLike,
    before: ProductDatabaseSchema,
    after: ProductDatabaseSchema
  ): Promise<void> {
    const nowMs = Date.now();

    // 1. users (INSERT / UPDATE; never DELETE)
    const beforeUsers = new Map(
      (before.users || []).map((u) => [u.id, this.normalizeUserForWrite(u)])
    );
    for (const rawUser of after.users || []) {
      const next = this.normalizeUserForWrite(rawUser);
      const prev = beforeUsers.get(next.id);
      if (prev && stableSerialize(prev) === stableSerialize(next)) continue;

      await this.executeWriteQuery(
        client,
        `INSERT INTO users (
          id, email, name, password_hash, password_salt, created_at,
          account_status, email_verified, firebase_uid, oidc_subject,
          auth_providers, migration_status, mfa_enrolled, mfa_factors,
          sessions_revoked_before, last_login_at, last_reauth_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6,
          $7, $8, $9, $10,
          $11::jsonb, $12, $13, $14::jsonb,
          $15, $16, $17
        )
        ON CONFLICT (id) DO UPDATE SET
          email = EXCLUDED.email,
          name = EXCLUDED.name,
          password_hash = EXCLUDED.password_hash,
          password_salt = EXCLUDED.password_salt,
          account_status = EXCLUDED.account_status,
          email_verified = EXCLUDED.email_verified,
          firebase_uid = EXCLUDED.firebase_uid,
          oidc_subject = EXCLUDED.oidc_subject,
          auth_providers = EXCLUDED.auth_providers,
          migration_status = EXCLUDED.migration_status,
          mfa_enrolled = EXCLUDED.mfa_enrolled,
          mfa_factors = EXCLUDED.mfa_factors,
          sessions_revoked_before = EXCLUDED.sessions_revoked_before,
          last_login_at = EXCLUDED.last_login_at,
          last_reauth_at = EXCLUDED.last_reauth_at`,
        [
          next.id,
          next.email,
          next.name,
          next.password_hash,
          next.password_salt,
          next.created_at,
          next.account_status,
          next.email_verified,
          next.firebase_uid,
          next.oidc_subject,
          JSON.stringify(next.auth_providers),
          next.migration_status,
          next.mfa_enrolled,
          JSON.stringify(next.mfa_factors),
          next.sessions_revoked_before,
          next.last_login_at,
          next.last_reauth_at,
        ],
        { table: 'users', entityId: next.id }
      );
    }

    // 2. organisations (INSERT / UPDATE; never DELETE)
    const beforeOrgs = new Map(
      (before.organisations || []).map((o) => [o.id, this.normalizeOrgForWrite(o)])
    );
    for (const rawOrg of after.organisations || []) {
      const next = this.normalizeOrgForWrite(rawOrg);
      const prev = beforeOrgs.get(next.id);
      if (prev && stableSerialize(prev) === stableSerialize(next)) continue;

      await this.executeWriteQuery(
        client,
        `INSERT INTO organisations (
          id, name, slug, org_type, is_sandbox, created_by, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (id) DO UPDATE SET
          name = EXCLUDED.name,
          slug = EXCLUDED.slug,
          org_type = EXCLUDED.org_type,
          is_sandbox = EXCLUDED.is_sandbox`,
        [
          next.id,
          next.name,
          next.slug,
          next.org_type,
          next.is_sandbox,
          next.created_by,
          next.created_at,
        ],
        { table: 'organisations', entityId: next.id }
      );
    }

    // 3. org_memberships (permitted scoped DELETE for removed memberships, then INSERT / UPDATE)
    const beforeMemberships = new Map(
      (before.memberships || []).map((m) => [m.id, this.normalizeMembershipForWrite(m)])
    );
    const afterMembershipIds = new Set((after.memberships || []).map((m) => m.id));
    for (const [id, prev] of beforeMemberships.entries()) {
      if (!afterMembershipIds.has(id)) {
        await this.executeWriteQuery(
          client,
          'DELETE FROM org_memberships WHERE id = $1 AND org_id = $2 AND user_id = $3',
          [prev.id, prev.org_id, prev.user_id],
          { table: 'org_memberships', entityId: prev.id }
        );
      }
    }
    for (const rawMem of after.memberships || []) {
      const next = this.normalizeMembershipForWrite(rawMem);
      const prev = beforeMemberships.get(next.id);
      if (prev && stableSerialize(prev) === stableSerialize(next)) continue;
      if (prev && (prev.org_id !== next.org_id || prev.user_id !== next.user_id)) {
        throw new PostgresPersistenceConflictError({
          code: 'TENANT_SCOPE_IMMUTABLE',
          message: `Membership ${next.id} cannot change org_id or user_id scope.`,
          httpStatus: 409,
          table: 'org_memberships',
        });
      }

      await this.executeWriteQuery(
        client,
        `INSERT INTO org_memberships (
          id, org_id, user_id, user_email, user_name, role,
          membership_status, invited_by, joined_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        ON CONFLICT (id) DO UPDATE SET
          user_email = EXCLUDED.user_email,
          user_name = EXCLUDED.user_name,
          role = EXCLUDED.role,
          membership_status = EXCLUDED.membership_status
        WHERE org_memberships.org_id = EXCLUDED.org_id
          AND org_memberships.user_id = EXCLUDED.user_id`,
        [
          next.id,
          next.org_id,
          next.user_id,
          next.user_email,
          next.user_name,
          next.role,
          next.membership_status,
          next.invited_by,
          next.joined_at,
        ],
        { table: 'org_memberships', entityId: next.id }
      );
    }

    // 4. pending_invites (permitted scoped DELETE for removed/accepted invites, then INSERT / UPDATE)
    const beforeInvites = new Map(
      (before.pending_invites || []).map((inv) => [inv.id, this.normalizeInviteForWrite(inv)])
    );
    const afterInviteIds = new Set((after.pending_invites || []).map((inv) => inv.id));
    for (const [id, prev] of beforeInvites.entries()) {
      if (!afterInviteIds.has(id)) {
        await this.executeWriteQuery(
          client,
          'DELETE FROM pending_invites WHERE id = $1 AND org_id = $2 AND email = $3',
          [prev.id, prev.org_id, prev.email],
          { table: 'pending_invites', entityId: prev.id }
        );
      }
    }
    for (const rawInv of after.pending_invites || []) {
      const next = this.normalizeInviteForWrite(rawInv);
      const prev = beforeInvites.get(next.id);
      if (prev && stableSerialize(prev) === stableSerialize(next)) continue;
      if (prev && prev.org_id !== next.org_id) {
        throw new PostgresPersistenceConflictError({
          code: 'TENANT_SCOPE_IMMUTABLE',
          message: `Pending invite ${next.id} cannot change org_id scope.`,
          httpStatus: 409,
          table: 'pending_invites',
        });
      }

      await this.executeWriteQuery(
        client,
        `INSERT INTO pending_invites (
          id, org_id, email, name, role, invited_by, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (id) DO UPDATE SET
          email = EXCLUDED.email,
          name = EXCLUDED.name,
          role = EXCLUDED.role,
          invited_by = EXCLUDED.invited_by
        WHERE pending_invites.org_id = EXCLUDED.org_id`,
        [
          next.id,
          next.org_id,
          next.email,
          next.name,
          next.role,
          next.invited_by,
          next.created_at,
        ],
        { table: 'pending_invites', entityId: next.id }
      );
    }

    // 5. contracts (INSERT / UPDATE; never DELETE)
    const beforeContracts = new Map(
      (before.contracts || []).map((c) => [c.id, this.normalizeContractMetaForWrite(c)])
    );
    for (const rawContract of after.contracts || []) {
      const next = this.normalizeContractMetaForWrite(rawContract);
      const prev = beforeContracts.get(next.id);
      if (prev && stableSerialize(prev) === stableSerialize(next)) continue;
      if (prev && prev.org_id !== next.org_id) {
        throw new PostgresPersistenceConflictError({
          code: 'TENANT_SCOPE_IMMUTABLE',
          message: `Contract ${next.id} cannot change org_id scope.`,
          httpStatus: 409,
          table: 'contracts',
        });
      }

      await this.executeWriteQuery(
        client,
        `INSERT INTO contracts (
          id, org_id, contract_code, title, counterparty, contract_type,
          currency, status, created_by, created_by_email, created_at, updated_at,
          submitted_for_review_at, submitted_by, approved_at, approved_by,
          rejected_at, rejected_by, rejection_reason, last_error, current_version_number
        ) VALUES (
          $1, $2, $3, $4, $5, $6,
          $7, $8, $9, $10, $11, $12,
          $13, $14, $15, $16,
          $17, $18, $19, $20, $21
        )
        ON CONFLICT (id) DO UPDATE SET
          contract_code = EXCLUDED.contract_code,
          title = EXCLUDED.title,
          counterparty = EXCLUDED.counterparty,
          contract_type = EXCLUDED.contract_type,
          currency = EXCLUDED.currency,
          status = EXCLUDED.status,
          updated_at = EXCLUDED.updated_at,
          submitted_for_review_at = EXCLUDED.submitted_for_review_at,
          submitted_by = EXCLUDED.submitted_by,
          approved_at = EXCLUDED.approved_at,
          approved_by = EXCLUDED.approved_by,
          rejected_at = EXCLUDED.rejected_at,
          rejected_by = EXCLUDED.rejected_by,
          rejection_reason = EXCLUDED.rejection_reason,
          last_error = EXCLUDED.last_error,
          current_version_number = EXCLUDED.current_version_number
        WHERE contracts.org_id = EXCLUDED.org_id`,
        [
          next.id,
          next.org_id,
          next.contract_code,
          next.title,
          next.counterparty,
          next.contract_type,
          next.currency,
          next.status,
          next.created_by,
          next.created_by_email,
          next.created_at,
          next.updated_at,
          next.submitted_for_review_at,
          next.submitted_by,
          next.approved_at,
          next.approved_by,
          next.rejected_at,
          next.rejected_by,
          next.rejection_reason,
          next.last_error,
          next.current_version_number,
        ],
        { table: 'contracts', entityId: next.id }
      );
    }

    // 6. contract_versions (keyed by schema unique constraint (contract_record_id, version_number);
    //    never rewrites existing primary-key `id` and never DELETEs versions)
    const beforeVersions = new Map<
      string,
      ReturnType<PostgresStorageAdapter['normalizeContractVersionForWrite']>
    >();
    for (const c of before.contracts || []) {
      for (const v of c.versions || []) {
        const normalized = this.normalizeContractVersionForWrite(c.org_id, c.id, v);
        beforeVersions.set(`${c.id}::${normalized.version_number}`, normalized);
      }
    }

    for (const c of after.contracts || []) {
      const sortedVersions = [...(c.versions || [])].sort(
        (a, b) => Number(a.version_number) - Number(b.version_number)
      );
      for (const v of sortedVersions) {
        const next = this.normalizeContractVersionForWrite(c.org_id, c.id, v);
        const versionKey = `${next.contract_record_id}::${next.version_number}`;
        const prev = beforeVersions.get(versionKey);
        if (prev && stableSerialize(prev) === stableSerialize(next)) continue;

        if (prev) {
          // Existing version: UPDATE by natural unique key (contract_record_id, version_number),
          // preserving the existing row's primary-key `id`.
          const updateRes = await this.executeWriteQuery<{ id: string }>(
            client,
            `UPDATE contract_versions
             SET change_summary = $1,
                 is_amendment = $2,
                 original_file_name = $3,
                 original_text = $4,
                 has_pdf_attachment = $5,
                 pdf_sha256 = $6,
                 status = $7,
                 rules_graph = $8::jsonb,
                 rules_hash = $9,
                 compile_error = $10,
                 telemetry = $11::jsonb
             WHERE contract_record_id = $12
               AND version_number = $13
               AND org_id = $14
             RETURNING id`,
            [
              next.change_summary,
              next.is_amendment,
              next.original_file_name,
              next.original_text,
              next.has_pdf_attachment,
              next.pdf_sha256,
              next.status,
              next.rules_graph === null ? null : JSON.stringify(next.rules_graph),
              next.rules_hash,
              next.compile_error,
              next.telemetry === null ? null : JSON.stringify(next.telemetry),
              next.contract_record_id,
              next.version_number,
              next.org_id,
            ],
            { table: 'contract_versions', entityId: versionKey }
          );
          const affected =
            typeof updateRes.rowCount === 'number' ? updateRes.rowCount : updateRes.rows.length;
          if (affected !== 1) {
            throw new PostgresPersistenceConflictError({
              code: 'CONCURRENT_UPDATE_CONFLICT',
              message: `Expected to update 1 contract_versions row for ${versionKey}, affected ${affected}.`,
              httpStatus: 409,
              table: 'contract_versions',
            });
          }
        } else {
          // New version: generate standard PREFIX-HEX primary key; ON CONFLICT targets natural
          // unique constraint (contract_record_id, version_number) and never overwrites `id`.
          const rowId = this.generateVersionRowId();
          await this.executeWriteQuery(
            client,
            `INSERT INTO contract_versions (
              id, org_id, contract_record_id, version_number, created_at,
              created_by, created_by_email, change_summary, is_amendment,
              original_file_name, original_text, has_pdf_attachment, pdf_sha256,
              status, rules_graph, rules_hash, compile_error, telemetry
            ) VALUES (
              $1, $2, $3, $4, $5,
              $6, $7, $8, $9,
              $10, $11, $12, $13,
              $14, $15::jsonb, $16, $17, $18::jsonb
            )
            ON CONFLICT (contract_record_id, version_number) DO UPDATE SET
              change_summary = EXCLUDED.change_summary,
              is_amendment = EXCLUDED.is_amendment,
              original_file_name = EXCLUDED.original_file_name,
              original_text = EXCLUDED.original_text,
              has_pdf_attachment = EXCLUDED.has_pdf_attachment,
              pdf_sha256 = EXCLUDED.pdf_sha256,
              status = EXCLUDED.status,
              rules_graph = EXCLUDED.rules_graph,
              rules_hash = EXCLUDED.rules_hash,
              compile_error = EXCLUDED.compile_error,
              telemetry = EXCLUDED.telemetry
            WHERE contract_versions.org_id = EXCLUDED.org_id`,
            [
              rowId,
              next.org_id,
              next.contract_record_id,
              next.version_number,
              next.created_at,
              next.created_by,
              next.created_by_email,
              next.change_summary,
              next.is_amendment,
              next.original_file_name,
              next.original_text,
              next.has_pdf_attachment,
              next.pdf_sha256,
              next.status,
              next.rules_graph === null ? null : JSON.stringify(next.rules_graph),
              next.rules_hash,
              next.compile_error,
              next.telemetry === null ? null : JSON.stringify(next.telemetry),
            ],
            { table: 'contract_versions', entityId: versionKey }
          );
        }
      }
    }

    // 7. calculations (INSERT new; strictly guarded payout-status UPDATE only; never DELETE;
    //    PAYMENT_CONFIRMED records are strictly immutable)
    const beforeCalcs = new Map(
      (before.calculations || []).map((c) => [c.id, this.normalizeCalculationForWrite(c)])
    );
    const afterCalcIds = new Set((after.calculations || []).map((c) => c.id));

    for (const [id, prev] of beforeCalcs.entries()) {
      if (!afterCalcIds.has(id) && prev.payout_status === 'PAYMENT_CONFIRMED') {
        throw new PostgresPersistenceConflictError({
          code: 'PAYOUT_IMMUTABLE',
          message: `Confirmed payment calculation ${id} is immutable and cannot be deleted.`,
          httpStatus: 409,
          table: 'calculations',
        });
      }
    }

    for (const rawCalc of after.calculations || []) {
      const next = this.normalizeCalculationForWrite(rawCalc);
      const prev = beforeCalcs.get(next.id);
      if (prev && stableSerialize(prev) === stableSerialize(next)) continue;

      if (!VALID_PAYOUT_STATUSES.has(next.payout_status)) {
        throw new PostgresPersistenceConflictError({
          code: 'INVALID_PAYOUT_TRANSITION',
          message: `Invalid payout_status "${String(next.payout_status)}" for calculation ${next.id}.`,
          httpStatus: 400,
          table: 'calculations',
        });
      }
      if (
        next.payout_status === 'PAYMENT_CONFIRMED' &&
        (!next.payment_reference || next.payment_reference.trim().length < 3)
      ) {
        throw new PostgresPersistenceConflictError({
          code: 'INVALID_PAYOUT_TRANSITION',
          message: `Calculation ${next.id} cannot be marked PAYMENT_CONFIRMED without a payment_reference of at least 3 characters.`,
          httpStatus: 400,
          table: 'calculations',
        });
      }

      if (!prev) {
        await this.executeWriteQuery(
          client,
          `INSERT INTO calculations (
            id, org_id, contract_record_id, contract_code, contract_title,
            version_number, rules_hash, period_label, period_start, period_end,
            inputs, result, payout_status, payment_reference,
            paid_confirmed_at, paid_confirmed_by,
            calculated_by, calculated_by_email, calculated_at, ledger_entry_hash
          ) VALUES (
            $1, $2, $3, $4, $5,
            $6, $7, $8, $9, $10,
            $11::jsonb, $12::jsonb, $13, $14,
            $15, $16,
            $17, $18, $19, $20
          )`,
          [
            next.id,
            next.org_id,
            next.contract_record_id,
            next.contract_code,
            next.contract_title,
            next.version_number,
            next.rules_hash,
            next.period_label,
            next.period_start,
            next.period_end,
            JSON.stringify(next.inputs),
            JSON.stringify(next.result),
            next.payout_status,
            next.payment_reference,
            next.paid_confirmed_at,
            next.paid_confirmed_by,
            next.calculated_by,
            next.calculated_by_email,
            next.calculated_at,
            next.ledger_entry_hash,
          ],
          { table: 'calculations', entityId: next.id }
        );
      } else {
        if (prev.payout_status === 'PAYMENT_CONFIRMED') {
          throw new PostgresPersistenceConflictError({
            code: 'PAYOUT_IMMUTABLE',
            message: `Calculation ${next.id} is already PAYMENT_CONFIRMED and cannot be modified or overwritten.`,
            httpStatus: 409,
            table: 'calculations',
          });
        }

        if (
          stableSerialize(this.extractImmutableCalculationFields(prev)) !==
          stableSerialize(this.extractImmutableCalculationFields(next))
        ) {
          throw new PostgresPersistenceConflictError({
            code: 'FINANCIAL_RECORD_IMMUTABLE',
            message: `Calculation ${next.id} financial fields are immutable; only payout status and payment settlement metadata may change.`,
            httpStatus: 409,
            table: 'calculations',
          });
        }

        const updateRes = await this.executeWriteQuery<{ id: string }>(
          client,
          `UPDATE calculations
           SET payout_status = $1,
               payment_reference = $2,
               paid_confirmed_at = $3,
               paid_confirmed_by = $4
           WHERE id = $5
             AND org_id = $6
             AND payout_status <> 'PAYMENT_CONFIRMED'
           RETURNING id`,
          [
            next.payout_status,
            next.payment_reference,
            next.paid_confirmed_at,
            next.paid_confirmed_by,
            next.id,
            next.org_id,
          ],
          { table: 'calculations', entityId: next.id }
        );
        const affected =
          typeof updateRes.rowCount === 'number' ? updateRes.rowCount : updateRes.rows.length;
        if (affected !== 1) {
          throw new PostgresPersistenceConflictError({
            code: 'PAYOUT_IMMUTABLE',
            message: `Calculation ${next.id} could not be updated because it is already PAYMENT_CONFIRMED or no longer matches org scope.`,
            httpStatus: 409,
            table: 'calculations',
          });
        }
      }
    }

    // 8. webhook_audits (append-only INSERT; never UPDATE or DELETE)
    const beforeWebhooks = new Map(
      (before.webhook_audits || []).map((w) => [w.id, this.normalizeWebhookAuditForWrite(w)])
    );
    for (const rawWebhook of after.webhook_audits || []) {
      const next = this.normalizeWebhookAuditForWrite(rawWebhook);
      const prev = beforeWebhooks.get(next.id);
      if (prev) {
        if (stableSerialize(prev) !== stableSerialize(next)) {
          throw new PostgresPersistenceConflictError({
            code: 'APPEND_ONLY_VIOLATION',
            message: `Webhook audit record ${next.id} is append-only and cannot be modified.`,
            httpStatus: 409,
            table: 'webhook_audits',
          });
        }
        continue;
      }

      await this.executeWriteQuery(
        client,
        `INSERT INTO webhook_audits (
          id, org_id, contract_record_id, contract_code, version_number,
          webhook_id, provider, payload_hash, audit, model_id,
          telemetry, ledger_entry_hash, audited_by, audited_at
        ) VALUES (
          $1, $2, $3, $4, $5,
          $6, $7, $8, $9::jsonb, $10,
          $11::jsonb, $12, $13, $14
        )`,
        [
          next.id,
          next.org_id,
          next.contract_record_id,
          next.contract_code,
          next.version_number,
          next.webhook_id,
          next.provider,
          next.payload_hash,
          JSON.stringify(next.audit),
          next.model_id,
          JSON.stringify(next.telemetry),
          next.ledger_entry_hash,
          next.audited_by,
          next.audited_at,
        ],
        { table: 'webhook_audits', entityId: next.id }
      );
    }

    // 9. idempotency_records (append-only INSERT; never UPDATE or DELETE, immune to in-memory pruning)
    const beforeIdem = new Map(
      (before.idempotency_records || []).map((r) => [r.id, this.normalizeIdempotencyForWrite(r)])
    );
    for (const rawIdem of after.idempotency_records || []) {
      const next = this.normalizeIdempotencyForWrite(rawIdem);
      const prev = beforeIdem.get(next.id);
      if (prev) {
        if (stableSerialize(prev) !== stableSerialize(next)) {
          throw new PostgresPersistenceConflictError({
            code: 'APPEND_ONLY_VIOLATION',
            message: `Idempotency record ${next.id} is immutable and cannot be modified.`,
            httpStatus: 409,
            table: 'idempotency_records',
          });
        }
        continue;
      }

      await this.executeWriteQuery(
        client,
        `INSERT INTO idempotency_records (
          id, org_id, operation, idempotency_key, request_hash,
          status_code, response_body, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)`,
        [
          next.id,
          next.org_id,
          next.operation,
          next.idempotency_key,
          next.request_hash,
          next.status_code,
          JSON.stringify(next.response_body),
          next.created_at,
        ],
        { table: 'idempotency_records', entityId: next.id }
      );
    }

    // 10. auth_sessions (INSERT / UPDATE; scoped DELETE ONLY for removed sessions that are expired or revoked)
    const beforeSessions = new Map(
      (before.auth_sessions || []).map((s) => [s.id, this.normalizeAuthSessionForWrite(s)])
    );
    const afterSessionIds = new Set((after.auth_sessions || []).map((s) => s.id));

    for (const rawSession of after.auth_sessions || []) {
      const next = this.normalizeAuthSessionForWrite(rawSession);
      const prev = beforeSessions.get(next.id);
      if (prev && stableSerialize(prev) === stableSerialize(next)) continue;
      if (prev && prev.user_id !== next.user_id) {
        throw new PostgresPersistenceConflictError({
          code: 'TENANT_SCOPE_IMMUTABLE',
          message: `Auth session ${next.id} cannot change user_id ownership.`,
          httpStatus: 409,
          table: 'auth_sessions',
        });
      }

      await this.executeWriteQuery(
        client,
        `INSERT INTO auth_sessions (
          id, session_token_hash, user_id, provider, firebase_uid,
          csrf_token, mfa_verified, mfa_factors, auth_time, created_at,
          expires_at, revoked_at, revocation_reason, last_reauth_at,
          ip_hint, user_agent_hint
        ) VALUES (
          $1, $2, $3, $4, $5,
          $6, $7, $8::jsonb, $9, $10,
          $11, $12, $13, $14,
          $15, $16
        )
        ON CONFLICT (id) DO UPDATE SET
          mfa_verified = EXCLUDED.mfa_verified,
          mfa_factors = EXCLUDED.mfa_factors,
          expires_at = EXCLUDED.expires_at,
          revoked_at = EXCLUDED.revoked_at,
          revocation_reason = EXCLUDED.revocation_reason,
          last_reauth_at = EXCLUDED.last_reauth_at
        WHERE auth_sessions.user_id = EXCLUDED.user_id`,
        [
          next.id,
          next.session_token_hash,
          next.user_id,
          next.provider,
          next.firebase_uid,
          next.csrf_token,
          next.mfa_verified,
          JSON.stringify(next.mfa_factors),
          next.auth_time,
          next.created_at,
          next.expires_at,
          next.revoked_at,
          next.revocation_reason,
          next.last_reauth_at,
          next.ip_hint,
          next.user_agent_hint,
        ],
        { table: 'auth_sessions', entityId: next.id }
      );
    }

    for (const [id, prev] of beforeSessions.entries()) {
      if (!afterSessionIds.has(id) && this.isSessionEligibleForDeletion(prev, nowMs)) {
        await this.executeWriteQuery(
          client,
          `DELETE FROM auth_sessions
           WHERE id = $1
             AND user_id = $2
             AND (revoked_at IS NOT NULL OR expires_at <= NOW())`,
          [prev.id, prev.user_id],
          { table: 'auth_sessions', entityId: prev.id }
        );
      }
    }

    // 11. activity_events (append-only INSERT; never UPDATE or DELETE, immune to in-memory pruning)
    const beforeActivity = new Map(
      (before.activity_events || []).map((a) => [a.id, this.normalizeActivityEventForWrite(a)])
    );
    for (const rawAct of after.activity_events || []) {
      const next = this.normalizeActivityEventForWrite(rawAct);
      const prev = beforeActivity.get(next.id);
      if (prev) {
        if (stableSerialize(prev) !== stableSerialize(next)) {
          throw new PostgresPersistenceConflictError({
            code: 'APPEND_ONLY_VIOLATION',
            message: `Activity event ${next.id} is append-only and cannot be modified.`,
            httpStatus: 409,
            table: 'activity_events',
          });
        }
        continue;
      }

      await this.executeWriteQuery(
        client,
        `INSERT INTO activity_events (
          id, org_id, contract_record_id, contract_code, version_number,
          event_type, actor_user_id, actor_email, actor_role,
          summary, source_clauses, ledger_entry_hash, timestamp
        ) VALUES (
          $1, $2, $3, $4, $5,
          $6, $7, $8, $9,
          $10, $11::jsonb, $12, $13
        )`,
        [
          next.id,
          next.org_id,
          next.contract_record_id,
          next.contract_code,
          next.version_number,
          next.event_type,
          next.actor_user_id,
          next.actor_email,
          next.actor_role,
          next.summary,
          JSON.stringify(next.source_clauses),
          next.ledger_entry_hash,
          next.timestamp,
        ],
        { table: 'activity_events', entityId: next.id }
      );
    }
  }

  mutateSync<T>(_mutator: (db: ProductDatabaseSchema) => T): T {
    throw new Error(
      'Synchronous mutateSync() is unsupported on PostgresStorageAdapter. Use async transact().'
    );
  }

  private mapContractVersionRow(v: Record<string, unknown>): ContractVersion {
    return {
      version_number: Number(v.version_number),
      created_at: this.normalizeTimestamp(v.created_at),
      created_by: String(v.created_by),
      created_by_email: String(v.created_by_email),
      change_summary: String(v.change_summary),
      is_amendment: Boolean(v.is_amendment),
      original_file_name: String(v.original_file_name),
      original_text: String(v.original_text),
      has_pdf_attachment: Boolean(v.has_pdf_attachment),
      pdf_sha256: this.normalizeNullableTrimmedString(v.pdf_sha256),
      status: v.status as ContractRecord['status'],
      rules_graph: this.normalizeNullableJsonObject<
        NonNullable<ContractVersion['rules_graph']>
      >(v.rules_graph),
      rules_hash: this.normalizeNullableTrimmedString(v.rules_hash),
      compile_error: (v.compile_error as string | null) ?? null,
      telemetry: this.normalizeNullableJsonObject<NonNullable<ContractVersion['telemetry']>>(
        v.telemetry
      ),
    };
  }

  private mapContractRow(
    c: Record<string, unknown>,
    versions: ContractVersion[]
  ): ContractRecord {
    return {
      id: String(c.id),
      org_id: String(c.org_id),
      contract_code: String(c.contract_code),
      title: String(c.title),
      counterparty: String(c.counterparty),
      contract_type: c.contract_type as ContractRecord['contract_type'],
      currency: this.normalizeTrimmedString(c.currency, 'USD'),
      status: c.status as ContractRecord['status'],
      created_by: String(c.created_by),
      created_by_email: String(c.created_by_email),
      created_at: this.normalizeTimestamp(c.created_at),
      updated_at: this.normalizeTimestamp(c.updated_at),
      submitted_for_review_at: this.normalizeNullableTimestamp(c.submitted_for_review_at),
      submitted_by: (c.submitted_by as string | null) ?? null,
      approved_at: this.normalizeNullableTimestamp(c.approved_at),
      approved_by: (c.approved_by as string | null) ?? null,
      rejected_at: this.normalizeNullableTimestamp(c.rejected_at),
      rejected_by: (c.rejected_by as string | null) ?? null,
      rejection_reason: (c.rejection_reason as string | null) ?? null,
      last_error: (c.last_error as string | null) ?? null,
      current_version_number: Number(c.current_version_number),
      versions,
    };
  }

  /**
   * Executes a SERIALIZABLE PostgreSQL transaction with bounded retry on SQLSTATE 40001
   * (serialization_failure) and 40P01 (deadlock_detected) up to 4 total attempts.
   *
   * Side-effect safety:
   * - Callers performing external side effects inside `mutator` must pass `{ retryOnConflict: false }`.
   * - Errors thrown directly inside `mutator` are never retried.
   * - Unique violations (23505), FK/check violations, financial conflicts, and application errors
   *   are never retried.
   * - Every attempt acquires a fresh client, reads fresh state via `readStateOnClient(client)`,
   *   rolls back before retrying, releases the client prior to backoff sleep, and preserves the
   *   original PostgreSQL error if attempts are exhausted.
   */
  async transact<T>(
    mutator: (db: ProductDatabaseSchema) => T | Promise<T>,
    options?: TransactOptions
  ): Promise<T> {
    const pool = await this.ensurePool();
    if (!this.initialized) {
      await this.initialize();
    }

    const retryEnabled = options?.retryOnConflict !== false;
    const requestedMax = options?.maxAttempts ?? DEFAULT_MAX_TX_ATTEMPTS;
    const maxAttempts = retryEnabled
      ? Math.max(1, Math.min(MAX_ALLOWED_TX_ATTEMPTS, Math.floor(requestedMax)))
      : 1;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const client = await pool.connect();
      let inMutator = false;
      let shouldRetry = false;

      try {
        await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
        const snapshot = await this.readStateOnClient(client);
        const draft = structuredClone(snapshot);

        inMutator = true;
        const out = await mutator(draft);
        inMutator = false;

        await this.persistStateDiffOnClient(client, snapshot, draft);
        await client.query('COMMIT');
        return out;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);

        const canRetry =
          retryEnabled &&
          !inMutator &&
          attempt < maxAttempts &&
          isRetryablePostgresError(err);

        if (canRetry) {
          shouldRetry = true;
        } else {
          throw err;
        }
      } finally {
        client.release();
      }

      if (shouldRetry) {
        const delayMs = this.computeRetryBackoffMs(attempt);
        await this.sleepFn(delayMs);
      }
    }

    throw new Error('Transaction exited retry loop unexpectedly.');
  }

  /**
   * Strictly tenant-scoped contract listing: queries only `contracts` and `contract_versions`
   * filtered by `WHERE org_id = $1` on a dedicated client, never loading full multi-tenant state.
   */
  async getOrgContracts(orgId: string): Promise<ContractRecord[]> {
    const cleanOrgId = typeof orgId === 'string' ? orgId.trim() : '';
    if (!cleanOrgId) return [];

    const pool = await this.ensurePool();
    if (!this.initialized) {
      await this.initialize();
    }

    const client = await pool.connect();
    try {
      const contractsRes = await client.query<Record<string, unknown>>(
        'SELECT * FROM contracts WHERE org_id = $1 ORDER BY updated_at DESC',
        [cleanOrgId]
      );
      const scopedContracts = contractsRes.rows.filter(
        (c) => String(c.org_id) === cleanOrgId
      );
      if (scopedContracts.length === 0) return [];

      const versionsRes = await client.query<Record<string, unknown>>(
        'SELECT * FROM contract_versions WHERE org_id = $1 ORDER BY version_number ASC',
        [cleanOrgId]
      );

      const versionsByContract = new Map<string, ContractVersion[]>();
      for (const v of versionsRes.rows) {
        if (String(v.org_id) !== cleanOrgId) continue;
        const cid = String(v.contract_record_id);
        const arr = versionsByContract.get(cid) || [];
        arr.push(this.mapContractVersionRow(v));
        versionsByContract.set(cid, arr);
      }

      for (const arr of versionsByContract.values()) {
        arr.sort((a, b) => a.version_number - b.version_number);
      }

      return scopedContracts.map((c) => {
        const contractId = String(c.id);
        return this.mapContractRow(c, versionsByContract.get(contractId) || []);
      });
    } finally {
      client.release();
    }
  }

  /**
   * Strictly tenant-scoped single contract lookup: queries only the requested `(id, org_id)` row
   * and its tenant-scoped `contract_versions` on a dedicated client, never loading full state
   * or leaking cross-tenant data.
   */
  async getOrgContract(orgId: string, contractId: string): Promise<ContractRecord | null> {
    const cleanOrgId = typeof orgId === 'string' ? orgId.trim() : '';
    const cleanContractId = typeof contractId === 'string' ? contractId.trim() : '';
    if (!cleanOrgId || !cleanContractId) return null;

    const pool = await this.ensurePool();
    if (!this.initialized) {
      await this.initialize();
    }

    const client = await pool.connect();
    try {
      const contractRes = await client.query<Record<string, unknown>>(
        'SELECT * FROM contracts WHERE id = $1 AND org_id = $2 LIMIT 1',
        [cleanContractId, cleanOrgId]
      );
      const contractRow = contractRes.rows.find(
        (c) => String(c.id) === cleanContractId && String(c.org_id) === cleanOrgId
      );
      if (!contractRow) return null;

      const versionsRes = await client.query<Record<string, unknown>>(
        'SELECT * FROM contract_versions WHERE contract_record_id = $1 AND org_id = $2 ORDER BY version_number ASC',
        [cleanContractId, cleanOrgId]
      );

      const versions = versionsRes.rows
        .filter(
          (v) =>
            String(v.org_id) === cleanOrgId &&
            String(v.contract_record_id) === cleanContractId
        )
        .map((v) => this.mapContractVersionRow(v))
        .sort((a, b) => a.version_number - b.version_number);

      return this.mapContractRow(contractRow, versions);
    } finally {
      client.release();
    }
  }

  async healthCheck(): Promise<StorageHealthReport> {
    const started = Date.now();
    try {
      const pool = await this.ensurePool();
      const ping = await pool.query<{ ok: number }>('SELECT 1 AS ok');
      const migRes = await pool.query<{ max_ver: number }>(
        'SELECT COALESCE(MAX(version), 0) AS max_ver FROM schema_migrations'
      );
      const countRes = await pool.query<{ cnt: number }>(
        'SELECT COUNT(*)::int AS cnt FROM schema_migrations'
      );
      return {
        provider: 'postgresql',
        status: ping.rows[0]?.ok === 1 ? 'healthy' : 'degraded',
        persistent_storage_configured: Boolean(process.env.DATABASE_URL),
        data_dir: null,
        schema_version: Number(migRes.rows[0]?.max_ver || 0),
        migrations_applied: Number(countRes.rows[0]?.cnt || 0),
        writable: true,
        latency_ms: Date.now() - started,
        gcs_backup_bucket: process.env.GCS_BACKUP_BUCKET || null,
        local_backups_count: 0,
        details: 'PostgreSQL / Cloud SQL connection pool verified.',
      };
    } catch (err) {
      return {
        provider: 'postgresql',
        status: 'unavailable',
        persistent_storage_configured: Boolean(process.env.DATABASE_URL),
        data_dir: null,
        schema_version: 0,
        migrations_applied: 0,
        writable: false,
        latency_ms: Date.now() - started,
        gcs_backup_bucket: process.env.GCS_BACKUP_BUCKET || null,
        local_backups_count: 0,
        details: `PostgreSQL unavailable: ${(err as Error).message}`,
      };
    }
  }

  async close(): Promise<void> {
    if (this.pool) {
      await this.pool.end();
      this.pool = null;
    }
  }
}
