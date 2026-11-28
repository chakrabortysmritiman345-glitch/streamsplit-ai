import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import type { IdempotencyRecord } from '../src/types/streamsplit.ts';
import { generateId, readProductDbAsync, transactProductDb } from './productStore.ts';

const contractLocks = new Map<string, Promise<unknown>>();
const operationLocks = new Map<string, Promise<unknown>>();

function runQueued<T>(map: Map<string, Promise<unknown>>, lockKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = map.get(lockKey) || Promise.resolve();
  const next = prev.then(fn, fn);
  const cleanup = next.then(
    () => undefined,
    () => undefined
  );
  map.set(lockKey, cleanup);
  void cleanup.then(() => {
    if (map.get(lockKey) === cleanup) {
      map.delete(lockKey);
    }
  });
  return next;
}

/**
 * Serializes mutating operations on the same (orgId, contractId) so concurrent
 * compile / approve / reject / version / calculate requests never race state transitions.
 */
export function withContractLock<T>(
  orgId: string,
  contractId: string,
  fn: () => Promise<T>
): Promise<T> {
  return runQueued(contractLocks, `${orgId}:${contractId}`, fn);
}

/**
 * Serializes concurrent calls sharing an operation + key (e.g. duplicate concurrent payouts).
 */
export function withOperationLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
  return runQueued(operationLocks, lockKey, fn);
}

function canonicalStringify(val: unknown): string {
  if (val === null || val === undefined) return 'null';
  if (typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) {
    return `[${val.map((item) => canonicalStringify(item)).join(',')}]`;
  }
  const keys = Object.keys(val as Record<string, unknown>).sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${canonicalStringify((val as Record<string, unknown>)[k])}`)
    .join(',')}}`;
}

export function computeCanonicalHash(payload: unknown): string {
  return crypto.createHash('sha256').update(canonicalStringify(payload)).digest('hex');
}

export function extractIdempotencyKey(req: Request): string | null {
  const headerKey = req.header('idempotency-key') || req.header('x-idempotency-key');
  const bodyKey =
    req.body && typeof req.body === 'object' && typeof (req.body as Record<string, unknown>).idempotency_key === 'string'
      ? ((req.body as Record<string, unknown>).idempotency_key as string)
      : undefined;
  const raw = (headerKey || bodyKey || '').trim();
  if (!raw) return null;
  if (!/^[a-zA-Z0-9_.:-]{4,128}$/.test(raw)) {
    throw new Error('Invalid Idempotency-Key format. Expected 4-128 characters [a-zA-Z0-9_.:-].');
  }
  return raw;
}

export interface IdempotentExecutionResult<T = unknown> {
  statusCode: number;
  body: T;
  replayed: boolean;
}

/**
 * Executes an operation with optional durable Idempotency-Key enforcement scoped to (orgId, operation).
 * Concurrent callers with the same key serialize cleanly; retries with identical request payloads replay
 * the original response without duplicating financial records or audit events.
 */
export async function executeWithIdempotency(params: {
  req: Request;
  res: Response;
  orgId: string;
  operation: string;
  requestPayload: unknown;
  handler: () => Promise<{ statusCode: number; body: unknown; persistIdempotency?: boolean }>;
}): Promise<boolean> {
  let key: string | null = null;
  try {
    key = extractIdempotencyKey(params.req);
  } catch (err) {
    params.res.status(400).json({
      error: (err as Error).message,
      code: 'INVALID_IDEMPOTENCY_KEY',
    });
    return true;
  }

  if (!key) {
    const outcome = await params.handler();
    params.res.status(outcome.statusCode).json(outcome.body);
    return true;
  }

  const requestHash = computeCanonicalHash(params.requestPayload);
  const lockKey = `idem:${params.orgId}:${params.operation}:${key}`;

  await withOperationLock(lockKey, async () => {
    const db = await readProductDbAsync();
    const existing = (db.idempotency_records || []).find(
      (r) => r.org_id === params.orgId && r.operation === params.operation && r.idempotency_key === key
    );

    if (existing) {
      if (existing.request_hash !== requestHash) {
        params.res.status(409).json({
          error:
            'Idempotency-Key conflict: this key was previously used with a different request payload.',
          code: 'IDEMPOTENCY_KEY_MISMATCH',
        });
        return;
      }
      params.res.setHeader('Idempotent-Replayed', 'true');
      params.res.status(existing.status_code).json(existing.response_body);
      return;
    }

    const outcome = await params.handler();
    const shouldPersist = outcome.persistIdempotency !== false && outcome.statusCode >= 200 && outcome.statusCode < 300;
    if (shouldPersist) {
      await transactProductDb((mutableDb) => {
        if (!Array.isArray(mutableDb.idempotency_records)) {
          mutableDb.idempotency_records = [];
        }
        const dup = mutableDb.idempotency_records.find(
          (r) => r.org_id === params.orgId && r.operation === params.operation && r.idempotency_key === key
        );
        if (!dup) {
          const rec: IdempotencyRecord = {
            id: generateId('IDEM'),
            org_id: params.orgId,
            operation: params.operation,
            idempotency_key: key!,
            request_hash: requestHash,
            status_code: outcome.statusCode,
            response_body: outcome.body,
            created_at: new Date().toISOString(),
          };
          mutableDb.idempotency_records.push(rec);
          if (mutableDb.idempotency_records.length > 5000) {
            mutableDb.idempotency_records = mutableDb.idempotency_records.slice(
              mutableDb.idempotency_records.length - 5000
            );
          }
        }
      });
    }
    params.res.setHeader('Idempotent-Replayed', 'false');
    params.res.status(outcome.statusCode).json(outcome.body);
  });

  return true;
}
