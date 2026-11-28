import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AuditLedgerEntry } from '../src/types/streamsplit.ts';

const DATA_DIR = path.resolve(process.env.STREAMSPLIT_DATA_DIR || path.join(process.cwd(), 'data'));
const DEFAULT_LEDGER_FILE = path.resolve(DATA_DIR, 'audit_ledger.json');
const TEST_LEDGER_DIR = path.resolve(os.tmpdir(), 'streamsplit-test-ledgers');
const GENESIS_HASH = '0'.repeat(64);

const ledgerPathStorage = new AsyncLocalStorage<string>();

export function getIsolatedTestLedgerPath(testLedgerId: string): string {
  if (!/^[a-zA-Z0-9_-]{4,64}$/.test(testLedgerId)) {
    throw new Error('Invalid isolated test ledger identifier.');
  }
  return path.resolve(TEST_LEDGER_DIR, `${testLedgerId}.json`);
}

export function runWithLedgerFile<T>(ledgerFilePath: string, fn: () => T): T {
  return ledgerPathStorage.run(ledgerFilePath, fn);
}

function getActiveLedgerFile(): string {
  const ctxPath = ledgerPathStorage.getStore();
  if (ctxPath) return ctxPath;
  if (process.env.STREAMSPLIT_LEDGER_FILE) {
    return path.resolve(process.env.STREAMSPLIT_LEDGER_FILE);
  }
  return DEFAULT_LEDGER_FILE;
}

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export class AuditLedgerCorruptionError extends Error {
  public readonly code = 'AUDIT_LEDGER_CORRUPTED' as const;
  public readonly statusCode = 500;

  constructor(message: string) {
    super(message);
    this.name = 'AuditLedgerCorruptionError';
  }
}

function isValidLedgerEntryShape(value: unknown): value is AuditLedgerEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.seq === 'number' &&
    Number.isInteger(entry.seq) &&
    entry.seq >= 1 &&
    typeof entry.timestamp === 'string' &&
    entry.timestamp.trim().length > 0 &&
    typeof entry.event_type === 'string' &&
    entry.event_type.trim().length > 0 &&
    typeof entry.contract_id === 'string' &&
    typeof entry.actor === 'string' &&
    typeof entry.summary === 'string' &&
    typeof entry.payload_hash === 'string' &&
    entry.payload_hash.length > 0 &&
    typeof entry.prev_hash === 'string' &&
    entry.prev_hash.length > 0 &&
    typeof entry.entry_hash === 'string' &&
    entry.entry_hash.length > 0 &&
    entry.snapshot !== null &&
    typeof entry.snapshot === 'object' &&
    !Array.isArray(entry.snapshot)
  );
}

function ensureStorage(): AuditLedgerEntry[] {
  const ledgerFile = getActiveLedgerFile();
  const ledgerDir = path.dirname(ledgerFile);
  if (!fs.existsSync(ledgerDir)) {
    fs.mkdirSync(ledgerDir, { recursive: true });
  }
  if (!fs.existsSync(ledgerFile)) {
    fs.writeFileSync(ledgerFile, '[]', 'utf-8');
    return [];
  }

  let raw: string;
  try {
    raw = fs.readFileSync(ledgerFile, 'utf-8');
  } catch {
    throw new AuditLedgerCorruptionError(
      'Existing audit ledger file could not be read. Original file preserved for investigation.'
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AuditLedgerCorruptionError(
      'Existing audit ledger contains malformed JSON. Refusing to treat as empty or overwrite; original file preserved for investigation.'
    );
  }

  if (!Array.isArray(parsed)) {
    throw new AuditLedgerCorruptionError(
      'Existing audit ledger has an invalid root structure (expected a JSON array). Original file preserved for investigation.'
    );
  }

  for (let i = 0; i < parsed.length; i++) {
    if (!isValidLedgerEntryShape(parsed[i])) {
      throw new AuditLedgerCorruptionError(
        `Existing audit ledger contains an invalid entry structure at index ${i}. Original file preserved for investigation.`
      );
    }
  }

  return parsed as AuditLedgerEntry[];
}

function writeLedger(entries: AuditLedgerEntry[]): void {
  const ledgerFile = getActiveLedgerFile();
  const ledgerDir = path.dirname(ledgerFile);
  if (!fs.existsSync(ledgerDir)) {
    fs.mkdirSync(ledgerDir, { recursive: true });
  }
  const tmpFile = `${ledgerFile}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(entries, null, 2), 'utf-8');
  fs.renameSync(tmpFile, ledgerFile);
}

function verifyEntriesChain(entries: AuditLedgerEntry[]): {
  valid: boolean;
  total_entries: number;
  head_hash: string;
  broken_at_seq: number | null;
  reason: string;
} {
  if (entries.length === 0) {
    return {
      valid: true,
      total_entries: 0,
      head_hash: GENESIS_HASH,
      broken_at_seq: null,
      reason: 'Ledger is empty at genesis state.',
    };
  }

  let expectedPrev = GENESIS_HASH;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.prev_hash !== expectedPrev) {
      return {
        valid: false,
        total_entries: entries.length,
        head_hash: entries[entries.length - 1].entry_hash,
        broken_at_seq: entry.seq,
        reason: `Previous hash mismatch at sequence #${entry.seq}.`,
      };
    }

    const recomputedPayloadHash = sha256(JSON.stringify(entry.snapshot));
    if (recomputedPayloadHash !== entry.payload_hash) {
      return {
        valid: false,
        total_entries: entries.length,
        head_hash: entries[entries.length - 1].entry_hash,
        broken_at_seq: entry.seq,
        reason: `Payload hash tamper detected at sequence #${entry.seq}.`,
      };
    }

    const canonicalEnvelope = JSON.stringify({
      seq: entry.seq,
      timestamp: entry.timestamp,
      event_type: entry.event_type,
      contract_id: entry.contract_id,
      actor: entry.actor,
      summary: entry.summary,
      payload_hash: entry.payload_hash,
      prev_hash: entry.prev_hash,
    });

    const recomputedEntryHash = sha256(canonicalEnvelope);
    if (recomputedEntryHash !== entry.entry_hash) {
      return {
        valid: false,
        total_entries: entries.length,
        head_hash: entries[entries.length - 1].entry_hash,
        broken_at_seq: entry.seq,
        reason: `Entry hash mismatch at sequence #${entry.seq}.`,
      };
    }

    expectedPrev = entry.entry_hash;
  }

  return {
    valid: true,
    total_entries: entries.length,
    head_hash: entries[entries.length - 1].entry_hash,
    broken_at_seq: null,
    reason: `All ${entries.length} ledger entries verified cleanly against SHA-256 chain.`,
  };
}

export function getLedgerEntries(): AuditLedgerEntry[] {
  return ensureStorage();
}

export function appendLedgerEntry(params: {
  event_type: AuditLedgerEntry['event_type'];
  contract_id: string;
  actor: string;
  summary: string;
  snapshot: Record<string, unknown>;
}): AuditLedgerEntry {
  const entries = ensureStorage();
  const chainCheck = verifyEntriesChain(entries);
  if (!chainCheck.valid) {
    throw new AuditLedgerCorruptionError(
      `Refusing to append to corrupted audit ledger (${chainCheck.reason}). Original file preserved for investigation.`
    );
  }

  const seq = entries.length + 1;
  const timestamp = new Date().toISOString();
  const prev_hash = entries.length > 0 ? entries[entries.length - 1].entry_hash : GENESIS_HASH;
  const payload_hash = sha256(JSON.stringify(params.snapshot));

  const canonicalEnvelope = JSON.stringify({
    seq,
    timestamp,
    event_type: params.event_type,
    contract_id: params.contract_id,
    actor: params.actor,
    summary: params.summary,
    payload_hash,
    prev_hash,
  });

  const entry_hash = sha256(canonicalEnvelope);

  const entry: AuditLedgerEntry = {
    seq,
    timestamp,
    event_type: params.event_type,
    contract_id: params.contract_id,
    actor: params.actor,
    summary: params.summary,
    payload_hash,
    prev_hash,
    entry_hash,
    snapshot: params.snapshot,
  };

  entries.push(entry);
  writeLedger(entries);
  return entry;
}

export function verifyLedgerChain(): {
  valid: boolean;
  total_entries: number;
  head_hash: string;
  broken_at_seq: number | null;
  reason: string;
} {
  try {
    const entries = ensureStorage();
    return verifyEntriesChain(entries);
  } catch (err) {
    if (err instanceof AuditLedgerCorruptionError) {
      return {
        valid: false,
        total_entries: 0,
        head_hash: GENESIS_HASH,
        broken_at_seq: null,
        reason: err.message,
      };
    }
    throw err;
  }
}

export function clearLedger(): void {
  writeLedger([]);
}

function getBackupDir(): string {
  const ctxPath = ledgerPathStorage.getStore();
  if (ctxPath) {
    return path.resolve(path.dirname(ctxPath), 'backups');
  }
  if (process.env.STREAMSPLIT_BACKUP_DIR) {
    return path.resolve(process.env.STREAMSPLIT_BACKUP_DIR);
  }
  return path.resolve(path.dirname(getActiveLedgerFile()), 'backups');
}

export function createLedgerBackup(): {
  backup_file: string;
  created_at: string;
  entries_count: number;
  head_hash: string;
  chain_valid: boolean;
  bundle_sha256: string;
  gcs_backup_bucket: string | null;
} {
  const entries = ensureStorage();
  const verification = verifyLedgerChain();
  if (!verification.valid) {
    throw new Error(`Refusing backup: SHA-256 chain integrity failed at seq #${verification.broken_at_seq}`);
  }
  const backupDir = getBackupDir();
  if (!fs.existsSync(backupDir)) {
    fs.mkdirSync(backupDir, { recursive: true });
  }
  const createdAt = new Date().toISOString();
  const safeStamp = createdAt.replace(/[:.]/g, '-');
  const fileName = `audit-ledger-backup-${safeStamp}.json`;
  const fullPath = path.join(backupDir, fileName);

  const payload = {
    schema_version: '1.0',
    created_at: createdAt,
    verification,
    entries,
  };
  const serialized = JSON.stringify(payload, null, 2);
  const bundleSha256 = sha256(serialized);
  fs.writeFileSync(fullPath, serialized, 'utf-8');

  return {
    backup_file: fileName,
    created_at: createdAt,
    entries_count: entries.length,
    head_hash: verification.head_hash,
    chain_valid: verification.valid,
    bundle_sha256: bundleSha256,
    gcs_backup_bucket: process.env.GCS_BACKUP_BUCKET || null,
  };
}

export function getStorageConfigStatus() {
  const ledgerFile = getActiveLedgerFile();
  const backupDir = getBackupDir();
  const backupsCount = fs.existsSync(backupDir)
    ? fs.readdirSync(backupDir).filter((f) => f.endsWith('.json')).length
    : 0;
  return {
    data_dir: path.dirname(ledgerFile),
    persistent_storage_configured: Boolean(process.env.STREAMSPLIT_DATA_DIR),
    gcs_backup_bucket: process.env.GCS_BACKUP_BUCKET || null,
    local_backups_count: backupsCount,
  };
}

export function evaluateLedgerClearPolicy(params: {
  isProduction: boolean;
  allowLedgerClearFlag?: boolean;
  isIsolatedTestLedger?: boolean;
  isAuthenticatedAdmin?: boolean;
}): { allowed: boolean; status: number; code?: string; reason?: string } {
  if (params.isProduction) {
    return {
      allowed: false,
      status: 403,
      code: 'LEDGER_CLEAR_DISABLED',
      reason: 'Clearing the audit ledger via HTTP is permanently disabled in production.',
    };
  }
  return { allowed: true, status: 200 };
}
