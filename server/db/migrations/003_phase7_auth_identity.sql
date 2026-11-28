-- StreamSplit AI — Migration 003: Phase 7 Production Identity, Sessions & MFA Readiness
-- Additive, non-destructive migration preserving existing user IDs, memberships, roles, and legacy hashes.

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS account_status TEXT NOT NULL DEFAULT 'ACTIVE'
    CHECK (account_status IN ('ACTIVE', 'DISABLED', 'SUSPENDED')),
  ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS firebase_uid TEXT,
  ADD COLUMN IF NOT EXISTS oidc_subject TEXT,
  ADD COLUMN IF NOT EXISTS auth_providers JSONB NOT NULL DEFAULT '["local_scrypt"]'::jsonb,
  ADD COLUMN IF NOT EXISTS migration_status TEXT NOT NULL DEFAULT 'LEGACY_LOCAL'
    CHECK (migration_status IN ('LEGACY_LOCAL', 'LINK_PENDING', 'MIGRATED_FIREBASE', 'NATIVE_FIREBASE')),
  ADD COLUMN IF NOT EXISTS mfa_enrolled BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS mfa_factors JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS sessions_revoked_before TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_reauth_at TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_firebase_uid_unique
  ON users(firebase_uid)
  WHERE firebase_uid IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_oidc_subject_unique
  ON users(oidc_subject)
  WHERE oidc_subject IS NOT NULL;

ALTER TABLE org_memberships
  ADD COLUMN IF NOT EXISTS membership_status TEXT NOT NULL DEFAULT 'ACTIVE'
    CHECK (membership_status IN ('ACTIVE', 'SUSPENDED'));

CREATE TABLE IF NOT EXISTS auth_sessions (
  id TEXT PRIMARY KEY,
  session_token_hash CHAR(64) NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('firebase', 'oidc', 'local_scrypt')),
  firebase_uid TEXT,
  csrf_token TEXT NOT NULL,
  mfa_verified BOOLEAN NOT NULL DEFAULT FALSE,
  mfa_factors JSONB NOT NULL DEFAULT '[]'::jsonb,
  auth_time TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  revocation_reason TEXT,
  last_reauth_at TIMESTAMPTZ,
  ip_hint TEXT,
  user_agent_hint TEXT
);

CREATE INDEX IF NOT EXISTS idx_auth_sessions_user_active
  ON auth_sessions(user_id, revoked_at, expires_at DESC);
