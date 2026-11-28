import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { OrgRole } from '../../src/types/streamsplit.ts';
import {
  requireAuth,
  requireOrgRole,
  type AuthenticatedRequest,
} from '../authService.ts';
import { isProductionMode, isStandaloneModeAllowed } from '../config.ts';
import { logStructured } from '../logger.ts';
import {
  mapPersistenceErrorToHttp,
  sanitizeErrorMessageForLog,
} from '../storage/postgresErrorMapper.ts';

export interface HardenedRequest extends Request {
  requestId?: string;
}

export function sendApiError(
  res: Response,
  status: number,
  message: string,
  code: string,
  details?: Record<string, unknown>
): void {
  const reqId = (res.req as HardenedRequest | undefined)?.requestId;
  res.status(status).json({
    error: message,
    code,
    ...(reqId ? { request_id: reqId } : {}),
    ...(details ? { details } : {}),
  });
}

export function requestContextMiddleware(
  req: HardenedRequest,
  res: Response,
  next: NextFunction
): void {
  const incomingId = req.header('x-request-id');
  const reqId =
    incomingId && /^[a-zA-Z0-9_.-]{4,64}$/.test(incomingId)
      ? incomingId
      : `req_${crypto.randomBytes(6).toString('hex')}`;
  req.requestId = reqId;

  res.setHeader('X-Request-Id', reqId);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');

  const startedAt = Date.now();
  res.on('finish', () => {
    if (!req.path.startsWith('/api/')) return;
    const durationMs = Date.now() - startedAt;
    const level = res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info';
    logStructured(level, 'api_request', {
      request_id: reqId,
      method: req.method,
      path: req.path,
      status: res.statusCode,
      duration_ms: durationMs,
      org_id: req.header('x-streamsplit-org-id') || null,
    });
  });

  next();
}

/**
 * Blocks standalone-only legacy endpoints whenever standalone mode is disallowed (NODE_ENV=production).
 */
export function requireStandaloneModeOnly(
  _req: Request,
  res: Response,
  next: NextFunction
): void {
  if (!isStandaloneModeAllowed()) {
    sendApiError(
      res,
      403,
      'This standalone endpoint is disabled in production. Use authenticated /api/v1 organisation endpoints.',
      'STANDALONE_MODE_DISABLED'
    );
    return;
  }
  next();
}

/**
 * Protects shared routes that are open in development/standalone mode but required by the
 * authenticated SaaS workspace in production. Enforces authentication, CSRF (for cookie mutations),
 * tenant isolation when an org context is present, and active organisation role checks.
 */
export function requireAuthInProduction(allowedRoles?: OrgRole[]) {
  return async (req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      if (isStandaloneModeAllowed()) {
        next();
        return;
      }

      const hasOrgContext = Boolean(
        (typeof req.params?.orgId === 'string' && req.params.orgId.trim()) ||
          req.header('x-streamsplit-org-id')?.trim() ||
          (typeof req.query?.orgId === 'string' && req.query.orgId.trim()) ||
          (typeof req.body?.orgId === 'string' && req.body.orgId.trim())
      );

      if (allowedRoles && allowedRoles.length > 0 && hasOrgContext) {
        await requireOrgRole(allowedRoles)(req, res, next);
        return;
      }

      await requireAuth(req, res, (authErr?: unknown) => {
        if (authErr) {
          next(authErr);
          return;
        }
        if (!allowedRoles || allowedRoles.length === 0) {
          next();
          return;
        }

        const hasActiveAllowedRole = (req.auth?.memberships || []).some(
          (m) => (m.membership_status || 'ACTIVE') === 'ACTIVE' && allowedRoles.includes(m.role)
        );
        if (!hasActiveAllowedRole) {
          sendApiError(
            res,
            403,
            `Permission denied: requires an active organisation membership with role in [${allowedRoles.join(', ')}].`,
            'INSUFFICIENT_ORG_ROLE'
          );
          return;
        }
        next();
      });
    } catch (err) {
      next(err);
    }
  };
}

/**
 * Routes test requests carrying x-streamsplit-test-ledger to isolated temp storage in non-production
 * environments only. In production (NODE_ENV=production), this header is completely ignored so
 * clients can never redirect production storage, ledger, or usage writes to temporary files.
 */
export function createTestIsolationMiddleware(
  runIsolated: (testLedgerId: string, next: NextFunction) => void
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (isProductionMode()) {
      next();
      return;
    }
    const testLedgerId = req.header('x-streamsplit-test-ledger');
    if (!testLedgerId) {
      next();
      return;
    }
    if (!/^[a-zA-Z0-9_-]{4,64}$/.test(testLedgerId)) {
      sendApiError(res, 400, 'Invalid x-streamsplit-test-ledger identifier.', 'INVALID_TEST_LEDGER_ID');
      return;
    }
    runIsolated(testLedgerId, next);
  };
}

export interface RateLimiterOptions {
  name: string;
  windowMs: number;
  maxRequests: number;
}

export function createRateLimiter(options: RateLimiterOptions) {
  const buckets = new Map<string, number[]>();

  return (req: HardenedRequest, res: Response, next: NextFunction): void => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    // In production, ignore client-controlled x-streamsplit-test-ledger and x-streamsplit-rate-scope
    // headers completely and bucket strictly by trusted server-derived IP (+ authenticated user if present).
    let key: string;
    if (isProductionMode()) {
      const authUserId = (req as AuthenticatedRequest).auth?.user?.id || '';
      key = authUserId ? `${options.name}:${ip}:${authUserId}` : `${options.name}:${ip}`;
    } else {
      const testScope = req.header('x-streamsplit-test-ledger') || '';
      const rateScope = req.header('x-streamsplit-rate-scope') || '';
      key = `${options.name}:${ip}:${testScope}:${rateScope}`;
    }

    const now = Date.now();
    const cutoff = now - options.windowMs;

    const existing = buckets.get(key) || [];
    const active = existing.filter((ts) => ts > cutoff);

    if (active.length >= options.maxRequests) {
      const oldest = active[0] || now;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + options.windowMs - now) / 1000));
      res.setHeader('X-RateLimit-Limit', String(options.maxRequests));
      res.setHeader('X-RateLimit-Remaining', '0');
      res.setHeader('Retry-After', String(retryAfterSec));
      sendApiError(
        res,
        429,
        `Too many ${options.name} requests. Try again in ${retryAfterSec}s.`,
        'RATE_LIMIT_EXCEEDED',
        { retry_after_seconds: retryAfterSec }
      );
      return;
    }

    active.push(now);
    buckets.set(key, active);

    // Opportunistic cleanup to keep memory bounded
    if (buckets.size > 5000) {
      for (const [k, list] of buckets.entries()) {
        if (list.every((ts) => ts <= cutoff)) buckets.delete(k);
      }
    }

    res.setHeader('X-RateLimit-Limit', String(options.maxRequests));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, options.maxRequests - active.length)));
    next();
  };
}

export function apiErrorHandler(
  err: unknown,
  req: HardenedRequest,
  res: Response,
  next: NextFunction
): void {
  if (res.headersSent) {
    next(err);
    return;
  }

  const errObj = err as { type?: string; status?: number; message?: string };
  if (errObj?.type === 'entity.parse.failed') {
    sendApiError(res, 400, 'Malformed JSON request payload.', 'MALFORMED_JSON');
    return;
  }
  if (errObj?.type === 'entity.too.large' || errObj?.status === 413) {
    sendApiError(res, 413, 'Request payload exceeds maximum allowed size.', 'PAYLOAD_TOO_LARGE');
    return;
  }

  const mappedPersistence = mapPersistenceErrorToHttp(err);
  if (mappedPersistence) {
    const level = mappedPersistence.status >= 500 ? 'error' : 'warn';
    logStructured(level, 'persistence_api_error', {
      request_id: req.requestId,
      method: req.method,
      path: req.path,
      status: mappedPersistence.status,
      code: mappedPersistence.code,
      pg_code: mappedPersistence.pgCode || null,
      table: mappedPersistence.table || null,
      constraint: mappedPersistence.constraint || null,
    });
    if (mappedPersistence.retryAfterSeconds) {
      res.setHeader('Retry-After', String(mappedPersistence.retryAfterSeconds));
    }
    sendApiError(res, mappedPersistence.status, mappedPersistence.message, mappedPersistence.code);
    return;
  }

  logStructured('error', 'unhandled_api_error', {
    request_id: req.requestId,
    method: req.method,
    path: req.path,
    error_message: sanitizeErrorMessageForLog(errObj?.message || 'Unexpected internal error'),
  });

  sendApiError(
    res,
    500,
    'An unexpected internal error occurred.',
    'INTERNAL_ERROR'
  );
}
