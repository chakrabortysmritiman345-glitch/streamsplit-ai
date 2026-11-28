import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ContractRecord, StorageHealthReport } from '../../src/types/streamsplit.ts';
import { createEmptyProductDb, runMigrations } from './migrations.ts';
import type { ProductDatabaseSchema, StorageAdapter } from './types.ts';

const DATA_DIR = path.resolve(process.env.STREAMSPLIT_DATA_DIR || path.join(process.cwd(), 'data'));
const DEFAULT_DB_FILE = path.resolve(DATA_DIR, 'streamsplit_product_db.json');
const TEST_DB_DIR = path.resolve(os.tmpdir(), 'streamsplit-test-product-db');

const dbPathStorage = new AsyncLocalStorage<string>();

export function getIsolatedTestProductDbPath(testId: string): string {
  if (!/^[a-zA-Z0-9_-]{4,64}$/.test(testId)) {
    throw new Error('Invalid isolated test product db identifier.');
  }
  const resolved = path.resolve(TEST_DB_DIR, `${testId}.json`);
  if (!resolved.startsWith(TEST_DB_DIR + path.sep)) {
    throw new Error('Test DB path escapes allowed directory.');
  }
  return resolved;
}

export function runWithProductDbFile<T>(dbFilePath: string, fn: () => T): T {
  return dbPathStorage.run(dbFilePath, fn);
}

export function getActiveProductDbFile(): string {
  const ctxPath = dbPathStorage.getStore();
  if (ctxPath) return ctxPath;
  if (process.env.STREAMSPLIT_PRODUCT_DB_FILE) {
    return path.resolve(process.env.STREAMSPLIT_PRODUCT_DB_FILE);
  }
  return DEFAULT_DB_FILE;
}

export class JsonFileStorageAdapter implements StorageAdapter {
  public readonly provider = 'json_file' as const;
  private fileLocks = new Map<string, Promise<unknown>>();
  private closed = false;

  async initialize(): Promise<void> {
    this.closed = false;
    this.readState();
  }

  private withFileLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.fileLocks.get(filePath) || Promise.resolve();
    const run = previous.then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined
    );
    this.fileLocks.set(filePath, tail);
    return run;
  }

  readState(): ProductDatabaseSchema {
    const file = getActiveProductDbFile();
    const dir = path.dirname(file);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    if (!fs.existsSync(file)) {
      const empty = createEmptyProductDb();
      this.writeFileAtomic(file, empty);
      return empty;
    }
    const rawText = fs.readFileSync(file, 'utf-8');
    let parsed: Partial<ProductDatabaseSchema>;
    try {
      parsed = JSON.parse(rawText) as Partial<ProductDatabaseSchema>;
    } catch (err) {
      // Preserve corrupted snapshot for forensic recovery before re-initializing safely
      const corruptBackup = `${file}.corrupt.${Date.now()}.bak`;
      try {
        fs.copyFileSync(file, corruptBackup);
      } catch {
        // ignore backup error
      }
      const empty = createEmptyProductDb();
      this.writeFileAtomic(file, empty);
      throw new Error(
        `Corrupted JSON product database backed up to ${path.basename(corruptBackup)}: ${(err as Error).message}`
      );
    }

    const { db, migrated } = runMigrations(parsed);
    if (migrated) {
      // Save pre-migration snapshot before writing migrated schema
      const preMigBackup = `${file}.pre-v${db.schema_version}.${Date.now()}.bak`;
      try {
        fs.writeFileSync(preMigBackup, rawText, 'utf-8');
      } catch {
        // non-fatal
      }
      this.writeFileAtomic(file, db);
    }
    return db;
  }

  async readStateAsync(): Promise<ProductDatabaseSchema> {
    const file = getActiveProductDbFile();
    return this.withFileLock(file, async () => this.readState());
  }

  private writeFileAtomic(file: string, db: ProductDatabaseSchema): void {
    const dir = path.dirname(file);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const tmpFile = `${file}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(db, null, 2), 'utf-8');
    fs.renameSync(tmpFile, file);
  }

  mutateSync<T>(mutator: (db: ProductDatabaseSchema) => T): T {
    if (this.closed) {
      throw new Error('Storage adapter is closed.');
    }
    const file = getActiveProductDbFile();
    const current = this.readState();
    // Clone draft so failed mutators automatically roll back cleanly without mutating committed state
    const draft = structuredClone(current);
    const result = mutator(draft);
    this.writeFileAtomic(file, draft);
    return result;
  }

  async transact<T>(mutator: (db: ProductDatabaseSchema) => T | Promise<T>): Promise<T> {
    if (this.closed) {
      throw new Error('Storage adapter is closed.');
    }
    const file = getActiveProductDbFile();
    return this.withFileLock(file, async () => {
      const current = this.readState();
      const draft = structuredClone(current);
      const result = await mutator(draft);
      this.writeFileAtomic(file, draft);
      return result;
    });
  }

  async getOrgContracts(orgId: string): Promise<ContractRecord[]> {
    const state = await this.readStateAsync();
    return state.contracts.filter((c) => c.org_id === orgId);
  }

  async getOrgContract(orgId: string, contractId: string): Promise<ContractRecord | null> {
    const state = await this.readStateAsync();
    return state.contracts.find((c) => c.id === contractId && c.org_id === orgId) || null;
  }

  async healthCheck(): Promise<StorageHealthReport> {
    const started = Date.now();
    const file = getActiveProductDbFile();
    const dir = path.dirname(file);
    try {
      const db = await this.readStateAsync();
      fs.accessSync(dir, fs.constants.R_OK | fs.constants.W_OK);
      const backupDir = process.env.STREAMSPLIT_BACKUP_DIR
        ? path.resolve(process.env.STREAMSPLIT_BACKUP_DIR)
        : path.join(dir, 'backups');
      const localBackupsCount = fs.existsSync(backupDir)
        ? fs.readdirSync(backupDir).filter((f) => f.endsWith('.json')).length
        : 0;

      return {
        provider: 'json_file',
        status: 'healthy',
        persistent_storage_configured: Boolean(process.env.STREAMSPLIT_DATA_DIR),
        data_dir: dir,
        schema_version: db.schema_version,
        migrations_applied: db.migrations_applied.length,
        writable: true,
        latency_ms: Date.now() - started,
        gcs_backup_bucket: process.env.GCS_BACKUP_BUCKET || null,
        local_backups_count: localBackupsCount,
        details: 'JSON file storage operational with per-file mutex and atomic temp-rename writes.',
      };
    } catch (err) {
      return {
        provider: 'json_file',
        status: 'degraded',
        persistent_storage_configured: Boolean(process.env.STREAMSPLIT_DATA_DIR),
        data_dir: dir,
        schema_version: 0,
        migrations_applied: 0,
        writable: false,
        latency_ms: Date.now() - started,
        gcs_backup_bucket: process.env.GCS_BACKUP_BUCKET || null,
        local_backups_count: 0,
        details: `Storage health check failed: ${(err as Error).message}`,
      };
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.all(Array.from(this.fileLocks.values()));
    this.fileLocks.clear();
  }
}
