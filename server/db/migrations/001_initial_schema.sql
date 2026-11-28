-- StreamSplit AI — Migration 001: Multi-Organisation Contract & Financial Reporting Schema (PostgreSQL / Cloud SQL)
-- Non-destructive relational DDL with strict tenant isolation keys, RBAC constraints, and financial immutability guards.

CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS organisations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  org_type TEXT NOT NULL CHECK (org_type IN ('studio', 'creator', 'production', 'agency')),
  is_sandbox BOOLEAN NOT NULL DEFAULT FALSE,
  created_by TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_organisations_slug ON organisations(slug);

CREATE TABLE IF NOT EXISTS org_memberships (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_email TEXT NOT NULL,
  user_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('ADMIN', 'FINANCE', 'REVIEWER', 'READ_ONLY')),
  invited_by TEXT NOT NULL,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (org_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_memberships_user ON org_memberships(user_id);
CREATE INDEX IF NOT EXISTS idx_memberships_org_role ON org_memberships(org_id, role);

CREATE TABLE IF NOT EXISTS pending_invites (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('ADMIN', 'FINANCE', 'REVIEWER', 'READ_ONLY')),
  invited_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (org_id, email)
);

CREATE TABLE IF NOT EXISTS contracts (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE RESTRICT,
  contract_code TEXT NOT NULL,
  title TEXT NOT NULL,
  counterparty TEXT NOT NULL,
  contract_type TEXT NOT NULL CHECK (contract_type IN ('creator_studio', 'saas_partnership', 'affiliate', 'other')),
  currency CHAR(3) NOT NULL DEFAULT 'USD',
  status TEXT NOT NULL CHECK (status IN ('DRAFT', 'COMPILING', 'NEEDS_REVIEW', 'APPROVED', 'PROCESSED', 'REJECTED', 'FAILED')),
  created_by TEXT NOT NULL,
  created_by_email TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  submitted_for_review_at TIMESTAMPTZ,
  submitted_by TEXT,
  approved_at TIMESTAMPTZ,
  approved_by TEXT,
  rejected_at TIMESTAMPTZ,
  rejected_by TEXT,
  rejection_reason TEXT,
  last_error TEXT,
  current_version_number INTEGER NOT NULL DEFAULT 1 CHECK (current_version_number >= 1)
);

CREATE INDEX IF NOT EXISTS idx_contracts_org_status ON contracts(org_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_contracts_org_code ON contracts(org_id, contract_code);

CREATE TABLE IF NOT EXISTS contract_versions (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE RESTRICT,
  contract_record_id TEXT NOT NULL REFERENCES contracts(id) ON DELETE RESTRICT,
  version_number INTEGER NOT NULL CHECK (version_number >= 1),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by TEXT NOT NULL,
  created_by_email TEXT NOT NULL,
  change_summary TEXT NOT NULL,
  is_amendment BOOLEAN NOT NULL DEFAULT FALSE,
  original_file_name TEXT NOT NULL,
  original_text TEXT NOT NULL,
  has_pdf_attachment BOOLEAN NOT NULL DEFAULT FALSE,
  pdf_sha256 CHAR(64),
  status TEXT NOT NULL CHECK (status IN ('DRAFT', 'COMPILING', 'NEEDS_REVIEW', 'APPROVED', 'PROCESSED', 'REJECTED', 'FAILED')),
  rules_graph JSONB,
  rules_hash CHAR(64),
  compile_error TEXT,
  telemetry JSONB,
  UNIQUE (contract_record_id, version_number)
);

CREATE INDEX IF NOT EXISTS idx_versions_org_contract ON contract_versions(org_id, contract_record_id, version_number DESC);

-- Financial settlement calculations: ON DELETE RESTRICT preserves financial immutability.
CREATE TABLE IF NOT EXISTS calculations (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE RESTRICT,
  contract_record_id TEXT NOT NULL REFERENCES contracts(id) ON DELETE RESTRICT,
  contract_code TEXT NOT NULL,
  contract_title TEXT NOT NULL,
  version_number INTEGER NOT NULL,
  rules_hash CHAR(64) NOT NULL,
  period_label TEXT NOT NULL,
  period_start DATE NOT NULL,
  period_end DATE NOT NULL,
  inputs JSONB NOT NULL,
  result JSONB NOT NULL,
  payout_status TEXT NOT NULL CHECK (payout_status IN ('CALCULATED', 'PENDING_SETTLEMENT', 'PAYMENT_CONFIRMED')),
  payment_reference TEXT,
  paid_confirmed_at TIMESTAMPTZ,
  paid_confirmed_by TEXT,
  calculated_by TEXT NOT NULL,
  calculated_by_email TEXT NOT NULL,
  calculated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ledger_entry_hash CHAR(64),
  CHECK (payout_status <> 'PAYMENT_CONFIRMED' OR (payment_reference IS NOT NULL AND length(trim(payment_reference)) >= 3))
);

CREATE INDEX IF NOT EXISTS idx_calculations_org_period ON calculations(org_id, period_label, calculated_at DESC);
CREATE INDEX IF NOT EXISTS idx_calculations_org_contract ON calculations(org_id, contract_record_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_calculations_org_payment_ref_unique
  ON calculations(org_id, payment_reference)
  WHERE payment_reference IS NOT NULL;

CREATE TABLE IF NOT EXISTS activity_events (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE RESTRICT,
  contract_record_id TEXT REFERENCES contracts(id) ON DELETE RESTRICT,
  contract_code TEXT,
  version_number INTEGER,
  event_type TEXT NOT NULL,
  actor_user_id TEXT NOT NULL,
  actor_email TEXT NOT NULL,
  actor_role TEXT NOT NULL CHECK (actor_role IN ('ADMIN', 'FINANCE', 'REVIEWER', 'READ_ONLY')),
  summary TEXT NOT NULL,
  source_clauses JSONB NOT NULL DEFAULT '[]'::jsonb,
  ledger_entry_hash CHAR(64),
  timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_activity_org_time ON activity_events(org_id, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_activity_org_contract ON activity_events(org_id, contract_record_id);
