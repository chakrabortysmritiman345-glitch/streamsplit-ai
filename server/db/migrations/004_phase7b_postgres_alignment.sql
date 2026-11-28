-- StreamSplit AI — Migration 004: Phase 7B.1 PostgreSQL Schema Alignment
-- Additive, non-destructive alignment between PostgreSQL DDL and TypeScript domain models:
--   1. Align auth_sessions.provider CHECK constraint with IdentityProviderType + legacy values.
--   2. Align users.auth_providers default with TypeScript ('["local_legacy"]'::jsonb).
--   3. Replace case-sensitive payment_reference unique index with normalized case-insensitive index.
--   4. Add case-insensitive normalized email uniqueness protection on users.
--   5. Convert all fixed-width CHAR(64) hash columns to TEXT using RTRIM() to prevent space-padding corruption.

-- 1. Identity provider alignment on auth_sessions
ALTER TABLE auth_sessions
  DROP CONSTRAINT IF EXISTS auth_sessions_provider_check;

ALTER TABLE auth_sessions
  ADD CONSTRAINT auth_sessions_provider_check
    CHECK (provider IN ('firebase', 'local_legacy', 'enterprise_oidc', 'oidc', 'local_scrypt'));

-- 2. Align users.auth_providers default with TypeScript IdentityProviderType
ALTER TABLE users
  ALTER COLUMN auth_providers SET DEFAULT '["local_legacy"]'::jsonb;

-- 3. Case-insensitive unique protection on users.email (normalized trim + lowercase)
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_ci_unique
  ON users (LOWER(TRIM(email)));

-- 4. Replace case-sensitive payment_reference unique index with normalized case-insensitive index
DROP INDEX IF EXISTS idx_calculations_org_payment_ref_unique;

CREATE UNIQUE INDEX IF NOT EXISTS idx_calculations_org_payment_ref_ci_unique
  ON calculations (org_id, LOWER(TRIM(payment_reference)))
  WHERE payment_reference IS NOT NULL AND length(TRIM(payment_reference)) > 0;

-- 5. Convert all fixed-width CHAR(64) hash columns to TEXT, preserving existing values without trailing spaces
ALTER TABLE contract_versions
  ALTER COLUMN pdf_sha256 TYPE TEXT USING RTRIM(pdf_sha256),
  ALTER COLUMN rules_hash TYPE TEXT USING RTRIM(rules_hash);

ALTER TABLE calculations
  ALTER COLUMN rules_hash TYPE TEXT USING RTRIM(rules_hash),
  ALTER COLUMN ledger_entry_hash TYPE TEXT USING RTRIM(ledger_entry_hash);

ALTER TABLE activity_events
  ALTER COLUMN ledger_entry_hash TYPE TEXT USING RTRIM(ledger_entry_hash);

ALTER TABLE idempotency_records
  ALTER COLUMN request_hash TYPE TEXT USING RTRIM(request_hash);

ALTER TABLE webhook_audits
  ALTER COLUMN payload_hash TYPE TEXT USING RTRIM(payload_hash),
  ALTER COLUMN ledger_entry_hash TYPE TEXT USING RTRIM(ledger_entry_hash);

ALTER TABLE audit_ledger_entries
  ALTER COLUMN payload_hash TYPE TEXT USING RTRIM(payload_hash),
  ALTER COLUMN prev_hash TYPE TEXT USING RTRIM(prev_hash),
  ALTER COLUMN entry_hash TYPE TEXT USING RTRIM(entry_hash);

ALTER TABLE auth_sessions
  ALTER COLUMN session_token_hash TYPE TEXT USING RTRIM(session_token_hash);
