-- StreamSplit AI — Migration 002: Idempotency, Duplicate Webhook Protection & Hash-Chained Ledger Schema
-- Safe additive migration for Phase 6 backend hardening.

CREATE TABLE IF NOT EXISTS idempotency_records (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE RESTRICT,
  operation TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash CHAR(64) NOT NULL,
  status_code INTEGER NOT NULL,
  response_body JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (org_id, operation, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_idempotency_org_created
  ON idempotency_records(org_id, created_at DESC);

CREATE TABLE IF NOT EXISTS webhook_audits (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE RESTRICT,
  contract_record_id TEXT NOT NULL REFERENCES contracts(id) ON DELETE RESTRICT,
  contract_code TEXT NOT NULL,
  version_number INTEGER NOT NULL,
  webhook_id TEXT NOT NULL,
  payload_hash CHAR(64) NOT NULL,
  audit JSONB NOT NULL,
  model_id TEXT NOT NULL,
  telemetry JSONB NOT NULL,
  ledger_entry_hash CHAR(64) NOT NULL,
  audited_by TEXT NOT NULL,
  audited_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (org_id, contract_record_id, webhook_id)
);

CREATE INDEX IF NOT EXISTS idx_webhook_audits_org_contract
  ON webhook_audits(org_id, contract_record_id, audited_at DESC);

CREATE TABLE IF NOT EXISTS audit_ledger_entries (
  seq INTEGER PRIMARY KEY CHECK (seq >= 1),
  timestamp TIMESTAMPTZ NOT NULL,
  event_type TEXT NOT NULL,
  contract_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  summary TEXT NOT NULL,
  payload_hash CHAR(64) NOT NULL,
  prev_hash CHAR(64) NOT NULL,
  entry_hash CHAR(64) NOT NULL UNIQUE,
  snapshot JSONB NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ledger_contract ON audit_ledger_entries(contract_id, seq DESC);
