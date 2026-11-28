import crypto from 'node:crypto';
import type { ContractRecord, StorageHealthReport } from '../src/types/streamsplit.ts';
import {
  JsonFileStorageAdapter,
  getActiveProductDbFile,
  getIsolatedTestProductDbPath,
  runWithProductDbFile,
} from './storage/jsonAdapter.ts';
import { CURRENT_SCHEMA_VERSION, runMigrations } from './storage/migrations.ts';
import { PostgresStorageAdapter } from './storage/postgresAdapter.ts';
import type {
  PendingInviteRecord,
  PersistedAuthSession,
  ProductDatabaseSchema,
  StorageAdapter,
  StoredUserRecord,
  TransactOptions,
} from './storage/types.ts';

export type {
  PendingInviteRecord,
  PersistedAuthSession,
  ProductDatabaseSchema,
  StorageAdapter,
  StoredUserRecord,
  TransactOptions,
};

export {
  CURRENT_SCHEMA_VERSION,
  getActiveProductDbFile,
  getIsolatedTestProductDbPath,
  runMigrations,
  runWithProductDbFile,
};

const jsonAdapter = new JsonFileStorageAdapter();
let activeAdapter: StorageAdapter | null = null;

export function getConfiguredStorageProvider(): 'json_file' | 'postgresql' {
  const configured = (process.env.STREAMSPLIT_STORAGE_PROVIDER || 'json_file').trim().toLowerCase();
  return configured === 'postgresql' ? 'postgresql' : 'json_file';
}

export function getStorageAdapter(): StorageAdapter {
  if (activeAdapter) return activeAdapter;
  const provider = getConfiguredStorageProvider();
  activeAdapter = provider === 'postgresql' ? new PostgresStorageAdapter() : jsonAdapter;
  return activeAdapter;
}

/**
 * Allows tests or startup hooks to inject a custom StorageAdapter (e.g. mocked PgPool)
 * and reset cleanly back to default.
 */
export function setStorageAdapterForTesting(adapter: StorageAdapter | null): void {
  activeAdapter = adapter;
}

export async function initializeStorage(): Promise<void> {
  await getStorageAdapter().initialize();
}

export function readProductDb(): ProductDatabaseSchema {
  return getStorageAdapter().readState();
}

export async function readProductDbAsync(): Promise<ProductDatabaseSchema> {
  return getStorageAdapter().readStateAsync();
}

export function mutateProductDb<T>(mutator: (db: ProductDatabaseSchema) => T): T {
  return getStorageAdapter().mutateSync(mutator);
}

export async function transactProductDb<T>(
  mutator: (db: ProductDatabaseSchema) => T | Promise<T>,
  options?: TransactOptions
): Promise<T> {
  return getStorageAdapter().transact(mutator, options);
}

export async function getOrgScopedContracts(orgId: string): Promise<ContractRecord[]> {
  return getStorageAdapter().getOrgContracts(orgId);
}

export async function getOrgScopedContract(
  orgId: string,
  contractId: string
): Promise<ContractRecord | null> {
  return getStorageAdapter().getOrgContract(orgId, contractId);
}

export async function getStorageHealth(): Promise<StorageHealthReport> {
  return getStorageAdapter().healthCheck();
}

export async function closeStorage(): Promise<void> {
  if (activeAdapter) {
    await activeAdapter.close();
  }
}

export function generateId(prefix: string): string {
  return `${prefix}-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
}
