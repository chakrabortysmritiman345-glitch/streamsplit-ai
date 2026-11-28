import type { MigrationRecord, ProductDatabaseSchema } from './types.ts';

export const CURRENT_SCHEMA_VERSION = 5;

export interface SchemaMigrationDefinition {
  version: number;
  name: string;
  description: string;
  sqlFile: string;
}

export const MIGRATION_DEFINITIONS: SchemaMigrationDefinition[] = [
  {
    version: 1,
    name: 'initial_phase5_product_schema',
    description: 'Users, organisations, memberships, pending invites, contracts, versions, calculations, and activity events.',
    sqlFile: 'server/db/migrations/001_initial_schema.sql',
  },
  {
    version: 2,
    name: 'phase6_idempotency_and_webhook_records',
    description: 'Adds durable idempotency_records and persisted webhook_audits with duplicate/integrity constraints.',
    sqlFile: 'server/db/migrations/002_phase6_hardening.sql',
  },
  {
    version: 3,
    name: 'phase7_production_auth_and_sessions',
    description: 'Adds Firebase/OIDC identity mapping, account/membership lifecycle status, MFA metadata, and server-managed auth_sessions.',
    sqlFile: 'server/db/migrations/003_phase7_auth_identity.sql',
  },
  {
    version: 4,
    name: 'phase7b_postgres_schema_alignment',
    description:
      'Aligns auth_sessions provider CHECK constraint and users.auth_providers default, adds case-insensitive email and payment_reference uniqueness, and converts CHAR(64) hash columns to TEXT.',
    sqlFile: 'server/db/migrations/004_phase7b_postgres_alignment.sql',
  },
  {
    version: 5,
    name: 'phase7b_webhook_audit_provider',
    description:
      'Adds missing provider column (TEXT NOT NULL DEFAULT \'unknown\') to webhook_audits to match PersistedWebhookAuditRecord.',
    sqlFile: 'server/db/migrations/005_phase7b_webhook_provider.sql',
  },
];

export function createEmptyProductDb(): ProductDatabaseSchema {
  const now = new Date().toISOString();
  return {
    schema_version: CURRENT_SCHEMA_VERSION,
    migrations_applied: MIGRATION_DEFINITIONS.map((m) => ({
      version: m.version,
      name: m.name,
      applied_at: now,
    })),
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

/**
 * Non-destructive schema migration runner for JSON-backed persistence.
 * Preserves all existing records across v0 -> v1 -> v2 -> v3 -> v4 -> v5 upgrades.
 */
export function runMigrations(raw: Partial<ProductDatabaseSchema>): {
  db: ProductDatabaseSchema;
  migrated: boolean;
  fromVersion: number;
  toVersion: number;
} {
  const startingVersion = typeof raw.schema_version === 'number' ? raw.schema_version : 0;
  let migrated = false;

  const existingMigrations: MigrationRecord[] = Array.isArray(raw.migrations_applied)
    ? [...raw.migrations_applied]
    : [];

  const db: ProductDatabaseSchema = {
    schema_version: startingVersion,
    migrations_applied: existingMigrations,
    users: Array.isArray(raw.users) ? raw.users : [],
    organisations: Array.isArray(raw.organisations) ? raw.organisations : [],
    memberships: Array.isArray(raw.memberships) ? raw.memberships : [],
    pending_invites: Array.isArray(raw.pending_invites) ? raw.pending_invites : [],
    contracts: Array.isArray(raw.contracts) ? raw.contracts : [],
    calculations: Array.isArray(raw.calculations) ? raw.calculations : [],
    webhook_audits: Array.isArray(raw.webhook_audits) ? raw.webhook_audits : [],
    idempotency_records: Array.isArray(raw.idempotency_records) ? raw.idempotency_records : [],
    auth_sessions: Array.isArray(raw.auth_sessions) ? raw.auth_sessions : [],
    activity_events: Array.isArray(raw.activity_events) ? raw.activity_events : [],
  };

  if (db.schema_version < 1) {
    db.schema_version = 1;
    if (!db.migrations_applied.some((m) => m.version === 1)) {
      db.migrations_applied.push({
        version: 1,
        name: MIGRATION_DEFINITIONS[0].name,
        applied_at: new Date().toISOString(),
      });
    }
    migrated = true;
  }

  if (db.schema_version < 2) {
    db.schema_version = 2;
    if (!Array.isArray(db.webhook_audits)) db.webhook_audits = [];
    if (!Array.isArray(db.idempotency_records)) db.idempotency_records = [];
    if (!db.migrations_applied.some((m) => m.version === 2)) {
      db.migrations_applied.push({
        version: 2,
        name: MIGRATION_DEFINITIONS[1].name,
        applied_at: new Date().toISOString(),
      });
    }
    migrated = true;
  }

  if (db.schema_version < 3) {
    db.schema_version = 3;
    if (!Array.isArray(db.auth_sessions)) db.auth_sessions = [];
    db.users = db.users.map((u) => ({
      ...u,
      account_status: u.account_status || 'ACTIVE',
      email_verified: typeof u.email_verified === 'boolean' ? u.email_verified : false,
      firebase_uid: u.firebase_uid ?? null,
      oidc_subject: u.oidc_subject ?? null,
      auth_providers:
        Array.isArray(u.auth_providers) && u.auth_providers.length > 0
          ? u.auth_providers
          : ['local_legacy'],
      migration_status: u.migration_status || (u.firebase_uid ? 'MIGRATED_FIREBASE' : 'LEGACY_LOCAL'),
      mfa_enrolled: Boolean(u.mfa_enrolled),
      mfa_factors: Array.isArray(u.mfa_factors) ? u.mfa_factors : [],
      sessions_revoked_before: u.sessions_revoked_before ?? null,
      last_login_at: u.last_login_at ?? null,
      last_reauth_at: u.last_reauth_at ?? null,
    }));
    db.memberships = db.memberships.map((m) => ({
      ...m,
      membership_status: m.membership_status || 'ACTIVE',
    }));
    if (!db.migrations_applied.some((m) => m.version === 3)) {
      db.migrations_applied.push({
        version: 3,
        name: MIGRATION_DEFINITIONS[2].name,
        applied_at: new Date().toISOString(),
      });
    }
    migrated = true;
  }

  if (db.schema_version < 4) {
    db.schema_version = 4;
    if (!db.migrations_applied.some((m) => m.version === 4)) {
      db.migrations_applied.push({
        version: 4,
        name: MIGRATION_DEFINITIONS[3].name,
        applied_at: new Date().toISOString(),
      });
    }
    migrated = true;
  }

  if (db.schema_version < 5) {
    db.schema_version = 5;
    db.webhook_audits = db.webhook_audits.map((w) => ({
      ...w,
      provider: typeof w.provider === 'string' && w.provider.trim() ? w.provider : 'unknown',
    }));
    if (!db.migrations_applied.some((m) => m.version === 5)) {
      db.migrations_applied.push({
        version: 5,
        name: MIGRATION_DEFINITIONS[4].name,
        applied_at: new Date().toISOString(),
      });
    }
    migrated = true;
  }

  return {
    db,
    migrated,
    fromVersion: startingVersion,
    toVersion: db.schema_version,
  };
}
