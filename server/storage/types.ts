import type {
  AccountStatus,
  ContractRecord,
  IdempotencyRecord,
  IdentityProviderType,
  OrgMembership,
  Organisation,
  PersistedCalculationRecord,
  PersistedWebhookAuditRecord,
  ProductActivityEvent,
  StorageHealthReport,
  UserMigrationStatus,
} from '../../src/types/streamsplit.ts';

export interface StoredUserRecord {
  id: string;
  email: string;
  name: string;
  password_hash: string;
  password_salt: string;
  created_at: string;
  account_status?: AccountStatus;
  email_verified?: boolean;
  firebase_uid?: string | null;
  oidc_subject?: string | null;
  auth_providers?: IdentityProviderType[];
  migration_status?: UserMigrationStatus;
  mfa_enrolled?: boolean;
  mfa_factors?: string[];
  sessions_revoked_before?: string | null;
  last_login_at?: string | null;
  last_reauth_at?: string | null;
}

export interface PersistedAuthSession {
  id: string;
  session_token_hash: string;
  user_id: string;
  provider: IdentityProviderType;
  firebase_uid: string | null;
  csrf_token: string;
  mfa_verified: boolean;
  mfa_factors: string[];
  auth_time: string;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
  revocation_reason: string | null;
  last_reauth_at: string | null;
  ip_hint: string | null;
  user_agent_hint: string | null;
}

export interface PendingInviteRecord {
  id: string;
  org_id: string;
  email: string;
  name: string;
  role: OrgMembership['role'];
  invited_by: string;
  created_at: string;
}

export interface MigrationRecord {
  version: number;
  name: string;
  applied_at: string;
}

export interface ProductDatabaseSchema {
  schema_version: number;
  migrations_applied: MigrationRecord[];
  users: StoredUserRecord[];
  organisations: Organisation[];
  memberships: OrgMembership[];
  pending_invites: PendingInviteRecord[];
  contracts: ContractRecord[];
  calculations: PersistedCalculationRecord[];
  webhook_audits: PersistedWebhookAuditRecord[];
  idempotency_records: IdempotencyRecord[];
  auth_sessions: PersistedAuthSession[];
  activity_events: ProductActivityEvent[];
}

export interface TransactOptions {
  /**
   * Enables bounded retry on PostgreSQL serialization (40001) and deadlock (40P01) conflicts.
   * Set to `false` for callbacks that perform external side effects and must never be re-executed.
   * Defaults to `true`.
   */
  retryOnConflict?: boolean;
  /**
   * Maximum total transaction attempts for retryable SQLSTATE conflicts (clamped to 1..4).
   * Defaults to 4 when retryOnConflict is enabled.
   */
  maxAttempts?: number;
}

export interface StorageAdapter {
  readonly provider: 'json_file' | 'postgresql';
  initialize(): Promise<void>;
  healthCheck(): Promise<StorageHealthReport>;
  readState(): ProductDatabaseSchema;
  readStateAsync(): Promise<ProductDatabaseSchema>;
  mutateSync<T>(mutator: (db: ProductDatabaseSchema) => T): T;
  transact<T>(
    mutator: (db: ProductDatabaseSchema) => T | Promise<T>,
    options?: TransactOptions
  ): Promise<T>;
  getOrgContracts(orgId: string): Promise<ContractRecord[]>;
  getOrgContract(orgId: string, contractId: string): Promise<ContractRecord | null>;
  close(): Promise<void>;
}
