import {
  PostgresPersistenceConflictError,
  mapUniqueConstraintToCode,
  type PgErrorLike,
} from './postgresAdapter.ts';

export interface MappedPersistenceHttpError {
  status: number;
  code: string;
  message: string;
  retryAfterSeconds?: number;
  pgCode?: string;
  table?: string;
  constraint?: string;
}

interface DomainErrorSpec {
  status: number;
  code: string;
  message: string;
  retryAfterSeconds?: number;
}

/**
 * Authoritative client-safe HTTP mapping for known persistence domain codes
 * produced by `PostgresPersistenceConflictError` and unique-constraint resolution.
 * Never returns raw SQL, constraint names, table/column names, or PG detail text.
 */
const DOMAIN_ERROR_SPECS: Record<string, DomainErrorSpec> = {
  DUPLICATE_EMAIL: {
    status: 409,
    code: 'DUPLICATE_EMAIL',
    message: 'An account with this email address already exists.',
  },
  DUPLICATE_PAYMENT_REFERENCE: {
    status: 409,
    code: 'DUPLICATE_PAYMENT_REFERENCE',
    message: 'This payment reference is already assigned to another payout record.',
  },
  DUPLICATE_WEBHOOK_AUDIT: {
    status: 409,
    code: 'DUPLICATE_WEBHOOK_AUDIT',
    message: 'A webhook audit record with this webhook identifier already exists for this contract.',
  },
  DUPLICATE_IDEMPOTENCY_KEY: {
    status: 409,
    code: 'DUPLICATE_IDEMPOTENCY_KEY',
    message: 'This idempotency key has already been recorded for this operation.',
  },
  DUPLICATE_FIREBASE_UID: {
    status: 409,
    code: 'DUPLICATE_FIREBASE_UID',
    message: 'This external identity account is already linked to another user.',
  },
  DUPLICATE_OIDC_SUBJECT: {
    status: 409,
    code: 'DUPLICATE_OIDC_SUBJECT',
    message: 'This external identity account is already linked to another user.',
  },
  DUPLICATE_MEMBERSHIP: {
    status: 409,
    code: 'DUPLICATE_MEMBERSHIP',
    message: 'This user is already a member of the organisation.',
  },
  DUPLICATE_PENDING_INVITE: {
    status: 409,
    code: 'DUPLICATE_PENDING_INVITE',
    message: 'A pending invitation for this email already exists in the organisation.',
  },
  DUPLICATE_CONTRACT_VERSION: {
    status: 409,
    code: 'DUPLICATE_CONTRACT_VERSION',
    message: 'This contract version already exists. Refresh and retry.',
  },
  DUPLICATE_SESSION_TOKEN: {
    status: 409,
    code: 'DUPLICATE_SESSION_TOKEN',
    message: 'A conflicting session was detected. Please retry sign-in.',
  },
  UNIQUE_VIOLATION: {
    status: 409,
    code: 'UNIQUE_VIOLATION',
    message: 'A record with the same unique identifier already exists.',
  },
  FOREIGN_KEY_VIOLATION: {
    status: 409,
    code: 'FOREIGN_KEY_VIOLATION',
    message: 'Referenced resource does not exist or cannot be linked in its current state.',
  },
  CHECK_VIOLATION: {
    status: 422,
    code: 'CHECK_VIOLATION',
    message: 'The submitted data violates a required field constraint.',
  },
  PAYOUT_IMMUTABLE: {
    status: 409,
    code: 'PAYOUT_IMMUTABLE',
    message: 'Confirmed payouts are immutable and cannot be modified or removed.',
  },
  FINANCIAL_RECORD_IMMUTABLE: {
    status: 409,
    code: 'FINANCIAL_RECORD_IMMUTABLE',
    message: 'Financial calculation records are immutable and cannot be altered.',
  },
  APPEND_ONLY_VIOLATION: {
    status: 409,
    code: 'APPEND_ONLY_VIOLATION',
    message: 'Audit and compliance records are append-only and cannot be modified.',
  },
  TENANT_SCOPE_IMMUTABLE: {
    status: 409,
    code: 'TENANT_SCOPE_IMMUTABLE',
    message: 'Resource organisation ownership cannot be changed.',
  },
  CONCURRENT_UPDATE_CONFLICT: {
    status: 409,
    code: 'CONCURRENT_UPDATE_CONFLICT',
    message: 'The resource was modified concurrently. Refresh and retry.',
  },
  INVALID_PAYOUT_TRANSITION: {
    status: 400,
    code: 'INVALID_PAYOUT_TRANSITION',
    message: 'Invalid payout status transition or missing required payment reference.',
  },
  SERIALIZATION_FAILURE: {
    status: 503,
    code: 'SERIALIZATION_FAILURE',
    message: 'A concurrent transaction conflict prevented completion. Please retry shortly.',
    retryAfterSeconds: 1,
  },
  DEADLOCK_DETECTED: {
    status: 503,
    code: 'DEADLOCK_DETECTED',
    message: 'A temporary database lock conflict prevented completion. Please retry shortly.',
    retryAfterSeconds: 1,
  },
};

function mapRecognizedSqlState(
  sqlState: string,
  constraint?: string
): DomainErrorSpec | null {
  switch (sqlState) {
    case '23505': {
      const domainCode = mapUniqueConstraintToCode(constraint);
      return DOMAIN_ERROR_SPECS[domainCode] || DOMAIN_ERROR_SPECS.UNIQUE_VIOLATION;
    }
    case '23503':
      return DOMAIN_ERROR_SPECS.FOREIGN_KEY_VIOLATION;
    case '23514':
      return DOMAIN_ERROR_SPECS.CHECK_VIOLATION;
    case '40001':
      return DOMAIN_ERROR_SPECS.SERIALIZATION_FAILURE;
    case '40P01':
      return DOMAIN_ERROR_SPECS.DEADLOCK_DETECTED;
    default:
      return null;
  }
}

/**
 * Centralised PostgreSQL persistence error-to-HTTP mapper.
 *
 * Classification relies STRICTLY on `PostgresPersistenceConflictError` domain codes
 * or recognised PostgreSQL SQLSTATE codes (`23505`, `23503`, `23514`, `40001`, `40P01`).
 * Never inspects free-form `err.message` text, never misclassifies auth/validation/application
 * errors, and returns `null` for unknown errors so they continue through the safe HTTP 500 path.
 */
export function mapPersistenceErrorToHttp(err: unknown): MappedPersistenceHttpError | null {
  if (!err || typeof err !== 'object') {
    return null;
  }

  // 1. Structured PostgresPersistenceConflictError thrown by PostgresStorageAdapter
  if (err instanceof PostgresPersistenceConflictError) {
    const byDomain = DOMAIN_ERROR_SPECS[err.code];
    if (byDomain) {
      return {
        status: byDomain.status,
        code: byDomain.code,
        message: byDomain.message,
        ...(byDomain.retryAfterSeconds ? { retryAfterSeconds: byDomain.retryAfterSeconds } : {}),
        pgCode: err.pgCode,
        table: err.table,
        constraint: err.constraint,
      };
    }

    if (typeof err.pgCode === 'string') {
      const bySqlState = mapRecognizedSqlState(err.pgCode, err.constraint);
      if (bySqlState) {
        return {
          status: bySqlState.status,
          code: bySqlState.code,
          message: bySqlState.message,
          ...(bySqlState.retryAfterSeconds
            ? { retryAfterSeconds: bySqlState.retryAfterSeconds }
            : {}),
          pgCode: err.pgCode,
          table: err.table,
          constraint: err.constraint,
        };
      }
    }

    return null;
  }

  // 2. Raw PostgreSQL driver errors carrying recognised SQLSTATE codes
  //    (e.g., exhausted 40001/40P01 retries from PostgresStorageAdapter.transact(),
  //     or deferred constraint violations raised at COMMIT).
  const pgErr = err as PgErrorLike;
  if (typeof pgErr.code === 'string') {
    const bySqlState = mapRecognizedSqlState(pgErr.code, pgErr.constraint);
    if (bySqlState) {
      return {
        status: bySqlState.status,
        code: bySqlState.code,
        message: bySqlState.message,
        ...(bySqlState.retryAfterSeconds
          ? { retryAfterSeconds: bySqlState.retryAfterSeconds }
          : {}),
        pgCode: pgErr.code,
        table: pgErr.table,
        constraint: pgErr.constraint,
      };
    }
  }

  // Unknown database errors and arbitrary application errors return null -> safe 500 path.
  return null;
}

/**
 * Redacts embedded credentials from database URLs before writing server-side error logs.
 */
export function sanitizeErrorMessageForLog(message: string): string {
  return message.replace(/\b(postgres(?:ql)?:\/\/)([^:@\s]+):([^@\s]+)@/gi, '$1***:***@');
}
