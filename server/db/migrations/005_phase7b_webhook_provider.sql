-- StreamSplit AI — Migration 005: Phase 7B.2a Webhook Audits Provider Column Alignment
-- Additive, non-destructive migration adding the missing provider column to webhook_audits
-- so PostgreSQL round-trip matches TypeScript PersistedWebhookAuditRecord.provider.

ALTER TABLE webhook_audits
  ADD COLUMN IF NOT EXISTS provider TEXT NOT NULL DEFAULT 'unknown';
