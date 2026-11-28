import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractText, getDocumentProxy } from 'unpdf';
import { isProductionMode, loadModelConfig, validateRuntimeConfig } from './server/config.ts';
import { EXAMPLE_CONTRACTS } from './server/examples.ts';
import { compileContractWithNeon } from './server/geminiCompiler.ts';
import { auditWebhookWithHydrogen } from './server/geminiAuditor.ts';
import {
  appendLedgerEntry,
  clearLedger,
  createLedgerBackup,
  evaluateLedgerClearPolicy,
  getIsolatedTestLedgerPath,
  getLedgerEntries,
  getStorageConfigStatus,
  runWithLedgerFile,
  verifyLedgerChain,
} from './server/ledgerStore.ts';
import { logStructured } from './server/logger.ts';
import {
  apiErrorHandler,
  createRateLimiter,
  createTestIsolationMiddleware,
  requestContextMiddleware,
  requireAuthInProduction,
  requireStandaloneModeOnly,
  sendApiError,
} from './server/middleware/hardening.ts';
import { registerPhase5Routes } from './server/phase5Routes.ts';
import { firebaseIdentityProvider } from './server/auth/firebaseProvider.ts';
import { registerPhase7AuthRoutes } from './server/auth/phase7Routes.ts';
import {
  closeStorage,
  getIsolatedTestProductDbPath,
  getStorageHealth,
  initializeStorage,
  runWithProductDbFile,
} from './server/productStore.ts';
import { checkPythonEngineHealth, runPythonWaterfall } from './server/pythonRunner.ts';
import { computeRulesHash, validateRulesGraph } from './server/ruleValidator.ts';
import {
  getIsolatedTestUsagePath,
  getUsageSummary,
  runWithUsageFile,
} from './server/tokenTracker.ts';
import type {
  CalculationInput,
  WaterfallRulesGraph,
  WebhookPayload,
} from './src/types/streamsplit.ts';

const PORT = Number(process.env.PORT) || 3000;
const modelConfig = loadModelConfig();

export function createStreamSplitApp() {
  const legacyAiRateLimiter = createRateLimiter({
    name: 'legacy_ai',
    windowMs: 60_000,
    maxRequests: Number(process.env.STREAMSPLIT_AI_RATE_LIMIT_MAX || 25),
  });

  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(requestContextMiddleware);
  app.use(express.json({ limit: '15mb' }));

  // Route test requests with x-streamsplit-test-ledger to isolated temp files (NON-PRODUCTION ONLY; ignored in production)
  app.use(
    createTestIsolationMiddleware((testLedgerId, next) => {
      const isolatedLedgerPath = getIsolatedTestLedgerPath(testLedgerId);
      const isolatedUsagePath = getIsolatedTestUsagePath(testLedgerId);
      const isolatedProductPath = getIsolatedTestProductDbPath(testLedgerId);
      runWithLedgerFile(isolatedLedgerPath, () =>
        runWithUsageFile(isolatedUsagePath, () =>
          runWithProductDbFile(isolatedProductPath, () => next())
        )
      );
    })
  );

// Health, adaptive thinking policy, storage/database readiness, Python engine & billing alert inspection
app.get('/api/health', async (_req, res) => {
  const chainStatus = verifyLedgerChain();
  const usage = getUsageSummary();
  const [storageHealth, pythonEngine] = await Promise.all([
    getStorageHealth(),
    checkPythonEngineHealth(),
  ]);
  const configStatus = validateRuntimeConfig();
  const healthy =
    configStatus.valid &&
    pythonEngine.available &&
    storageHealth.status !== 'unavailable' &&
    chainStatus.valid;

  res.status(healthy ? 200 : 503).json({
    ok: healthy,
    models: modelConfig,
    thinkingPolicy: {
      default: 'LOW',
      max: 'MEDIUM',
      highDisabled: true,
    },
    storage: {
      ...getStorageConfigStatus(),
      adapter: storageHealth,
    },
    database: {
      provider: storageHealth.provider,
      status: storageHealth.status,
      schema_version: storageHealth.schema_version,
      migrations_applied: storageHealth.migrations_applied,
      latency_ms: storageHealth.latency_ms,
    },
    pythonEngine,
    config: {
      valid: configStatus.valid,
      node_env: configStatus.node_env,
      storage_provider: configStatus.storage_provider,
      gemini_api_key_configured: configStatus.gemini_api_key_configured,
      session_secret_configured: configStatus.session_secret_configured,
      database_url_configured: configStatus.database_url_configured,
      persistent_data_dir_configured: configStatus.persistent_data_dir_configured,
      legacy_local_auth_allowed: configStatus.legacy_local_auth_allowed,
      standalone_mode_allowed: configStatus.standalone_mode_allowed,
      firebase_admin_privileged_enabled: configStatus.firebase_admin_privileged_enabled,
      warnings: configStatus.warnings,
      errors: configStatus.errors,
    },
    firebaseAuth: firebaseIdentityProvider.getCapabilityStatus(),
    usageAlerts: usage.alerts,
    ledger: chainStatus,
  });
});

// Token usage & estimated USD cost tracking summary (authenticated workspace members in production)
app.get(
  '/api/usage',
  requireAuthInProduction(['ADMIN', 'FINANCE', 'REVIEWER', 'READ_ONLY']),
  (_req, res) => {
    res.json({ usage: getUsageSummary() });
  }
);

// Example contract library (static non-sensitive templates)
app.get('/api/examples', (_req, res) => {
  res.json({ examples: EXAMPLE_CONTRACTS });
});

// PDF text extraction for preview & editing (ADMIN/FINANCE in production; open in standalone dev)
app.post(
  '/api/contracts/extract-pdf',
  requireAuthInProduction(['ADMIN', 'FINANCE']),
  async (req, res) => {
  try {
    const { pdfBase64, fileName } = req.body as {
      pdfBase64?: string;
      fileName?: string;
    };

    if (!pdfBase64 || typeof pdfBase64 !== 'string') {
      res.status(400).json({ error: 'Missing pdfBase64 payload.' });
      return;
    }

    const cleaned = pdfBase64.replace(/^data:application\/pdf;base64,/, '');
    const buffer = Buffer.from(cleaned, 'base64');
    if (buffer.byteLength === 0 || buffer.byteLength > 10 * 1024 * 1024) {
      res.status(400).json({ error: 'PDF must be between 1 byte and 10 MB.' });
      return;
    }

    const pdf = await getDocumentProxy(new Uint8Array(buffer));
    const { totalPages, text } = await extractText(pdf, { mergePages: true });
    const extractedText = Array.isArray(text) ? (text as string[]).join('\n\n') : String(text || '');

    res.json({
      fileName: fileName || 'uploaded_contract.pdf',
      totalPages,
      text: extractedText,
    });
  } catch (err) {
    res.status(500).json({
      error: `Failed to parse PDF document: ${(err as Error).message}`,
    });
  }
});

// Compile contract using Gemini 4 Neon (standalone-only; disabled in production -> use /api/v1/contracts/:id/compile)
app.post('/api/contracts/compile', requireStandaloneModeOnly, legacyAiRateLimiter, async (req, res) => {
  try {
    const { contractText, pdfBase64, fileName } = req.body as {
      contractText?: string;
      pdfBase64?: string;
      fileName?: string;
    };

    if ((!contractText || !contractText.trim()) && !pdfBase64) {
      res.status(400).json({ error: 'Provide contract text or a PDF document to compile.' });
      return;
    }

    const cleanedPdf = pdfBase64
      ? pdfBase64.replace(/^data:application\/pdf;base64,/, '')
      : undefined;

    if (cleanedPdf) {
      const pdfBytes = Buffer.from(cleanedPdf, 'base64').byteLength;
      if (pdfBytes === 0 || pdfBytes > 10 * 1024 * 1024) {
        res.status(400).json({ error: 'PDF attachment must be between 1 byte and 10 MB.' });
        return;
      }
    }

    const { rulesGraph, modelId, telemetry } = await compileContractWithNeon({
      contractText,
      pdfBase64: cleanedPdf,
      fileName,
    });

    const ledgerEntry = appendLedgerEntry({
      event_type: 'CONTRACT_COMPILED',
      contract_id: rulesGraph.contract_id,
      actor: `Compiler (${modelId} · ${telemetry.thinking_level})`,
      summary: `Compiled ${rulesGraph.rules.length} waterfall rules (${rulesGraph.needs_human_review ? 'review required' : 'validation clear'})`,
      snapshot: {
        contract_id: rulesGraph.contract_id,
        rules_hash: rulesGraph.rules_hash,
        threshold_basis: rulesGraph.threshold_basis,
        deduction_order_status: rulesGraph.deduction_order_status,
        needs_human_review: rulesGraph.needs_human_review,
        rules_count: rulesGraph.rules.length,
        ambiguities_count: rulesGraph.ambiguities.length,
        thinking_level: telemetry.thinking_level,
        complexity_tier: telemetry.complexity_tier,
        input_tokens: telemetry.input_tokens,
        output_tokens: telemetry.output_tokens,
        thinking_tokens: telemetry.thinking_tokens,
        estimated_cost_usd: telemetry.estimated_cost_usd,
      },
    });

    res.json({
      rulesGraph,
      modelId,
      telemetry,
      ledgerEntry,
    });
  } catch (err) {
    const message = (err as Error).message || 'Contract compilation failed.';
    const status = message.includes('GEMINI_API_KEY') ? 500 : 502;
    res.status(status).json({ error: message });
  }
});

// Human review & rule approval lock gate (standalone-only; disabled in production)
app.post('/api/contracts/approve', requireStandaloneModeOnly, (req, res) => {
  try {
    const {
      rulesGraph,
      resolutions,
    } = req.body as {
      rulesGraph?: WaterfallRulesGraph;
      resolutions?: {
        threshold_basis?: 'gross' | 'net';
        deduction_order_status?: 'explicit';
        rules_order?: number[];
        ambiguity_resolutions?: Record<string, string>;
      };
    };

    if (!rulesGraph || !Array.isArray(rulesGraph.rules) || rulesGraph.rules.length === 0) {
      res.status(400).json({ error: 'Valid rulesGraph with at least one rule is required.' });
      return;
    }

    const resolvedBasis = resolutions?.threshold_basis || rulesGraph.threshold_basis;
    const resolvedOrder = resolutions?.deduction_order_status || rulesGraph.deduction_order_status;
    const ambResMap = resolutions?.ambiguity_resolutions || {};

    const updatedAmbiguities = (rulesGraph.ambiguities || []).map((amb) => {
      const chosen = ambResMap[amb.id];
      if (chosen) {
        return { ...amb, resolved_value: chosen };
      }
      if (amb.field === 'threshold_basis' && resolutions?.threshold_basis) {
        return { ...amb, resolved_value: resolutions.threshold_basis };
      }
      if (
        (amb.field === 'deduction_order' || amb.field === 'recoupment_priority') &&
        resolutions?.deduction_order_status === 'explicit'
      ) {
        return { ...amb, resolved_value: 'confirmed_explicit' };
      }
      return amb;
    });

    const hasResolvedField = (field: string) =>
      updatedAmbiguities.some((a) => a.field === field && Boolean(a.resolved_value));
    const hasUnresolvedBlockingAmbiguity = updatedAmbiguities.some(
      (a) => a.severity === 'blocking' && !a.resolved_value
    );
    const hasExplicitConflictResolution =
      (rulesGraph.deduction_order_status === 'requires_confirmation' &&
        resolutions?.deduction_order_status === 'explicit') ||
      hasResolvedField('deduction_order') ||
      hasResolvedField('revenue_definition') ||
      hasResolvedField('conflicting_amendment');
    const hasUnresolvedConflict =
      (rulesGraph.conflicting_clauses || []).length > 0 && !hasExplicitConflictResolution;

    const updated: WaterfallRulesGraph = {
      ...rulesGraph,
      threshold_basis: resolvedBasis,
      deduction_order_status: resolvedOrder,
      rules: (rulesGraph.rules || []).map((r) => {
        const nextBasis =
          r.type === 'tiered_split' && resolvedBasis !== 'requires_confirmation'
            ? resolvedBasis
            : r.threshold_basis;
        const canClearRuleReview =
          resolvedBasis !== 'requires_confirmation' &&
          resolvedOrder === 'explicit' &&
          !hasUnresolvedBlockingAmbiguity &&
          !hasUnresolvedConflict &&
          r.requires_human_review;
        return {
          ...r,
          threshold_basis: nextBasis,
          requires_human_review: canClearRuleReview ? false : r.requires_human_review,
        };
      }),
      amendments_and_overrides: (rulesGraph.amendments_and_overrides || []).map((a) =>
        Object.keys(ambResMap).length > 0 && a.resolution_status === 'conflicting'
          ? { ...a, resolution_status: 'applied' }
          : a
      ),
      ambiguities: updatedAmbiguities,
    };

    // Re-filter warnings explicitly resolved by operator confirmation; never clear structural math errors
    updated.validation_warnings = (updated.validation_warnings || []).filter((w) => {
      if (w.code === 'AMBIGUOUS_THRESHOLD_BASIS' && updated.threshold_basis !== 'requires_confirmation') {
        return false;
      }
      if (w.code === 'AMBIGUOUS_DEDUCTION_ORDER' && updated.deduction_order_status === 'explicit') {
        return false;
      }
      if (w.code === 'UNSPECIFIED_RECOUPMENT_PRIORITY' && updated.deduction_order_status === 'explicit') {
        return false;
      }
      if (w.code === 'CONFLICTING_CLAUSES' && hasExplicitConflictResolution) {
        return false;
      }
      if (w.code === 'CONFLICTING_AMENDMENT' && hasResolvedField('conflicting_amendment')) {
        return false;
      }
      return true;
    });

    if (updated.threshold_basis === 'requires_confirmation') {
      res.status(400).json({
        error: 'Cannot approve rules graph: select either Gross Revenue or Net Revenue threshold basis.',
      });
      return;
    }

    if (updated.deduction_order_status === 'requires_confirmation') {
      res.status(400).json({
        error: 'Cannot approve rules graph: confirm the deduction priority order first.',
      });
      return;
    }

    const revalidated = validateRulesGraph(updated);
    if (revalidated.needs_human_review) {
      res.status(400).json({
        error: 'Blocking validation errors remain unresolved. Resolve all blocking items before locking.',
        rulesGraph: revalidated,
      });
      return;
    }

    const lockedGraph: WaterfallRulesGraph = {
      ...revalidated,
      approved: true,
      approved_at: new Date().toISOString(),
      approved_by: 'Operator (Human Review Gate)',
      rules_hash: computeRulesHash(revalidated),
    };

    const ledgerEntry = appendLedgerEntry({
      event_type: 'RULES_APPROVED',
      contract_id: lockedGraph.contract_id,
      actor: 'Operator',
      summary: `Approved & locked ${lockedGraph.rules.length} rules (${lockedGraph.threshold_basis} threshold basis)`,
      snapshot: {
        contract_id: lockedGraph.contract_id,
        rules_hash: lockedGraph.rules_hash,
        threshold_basis: lockedGraph.threshold_basis,
        deduction_order_status: lockedGraph.deduction_order_status,
        approved_at: lockedGraph.approved_at,
      },
    });

    res.json({ rulesGraph: lockedGraph, ledgerEntry });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// Python Decimal Engine execution (standalone-only; disabled in production)
app.post('/api/engine/calculate', requireStandaloneModeOnly, async (req, res) => {
  try {
    const { rulesGraph, inputs } = req.body as {
      rulesGraph?: WaterfallRulesGraph;
      inputs?: CalculationInput;
    };

    if (!rulesGraph || !inputs) {
      res.status(400).json({ error: 'rulesGraph and inputs are required.' });
      return;
    }

    if (!rulesGraph.approved || rulesGraph.needs_human_review) {
      res.status(403).json({
        error: 'Execution denied: Rules Graph must pass validation and human approval before Python execution.',
      });
      return;
    }

    if (!rulesGraph.rules_hash || computeRulesHash(rulesGraph) !== rulesGraph.rules_hash) {
      res.status(403).json({
        error: 'Execution denied: Rules Graph hash mismatch detected. Re-approve rules before executing.',
      });
      return;
    }

    const result = await runPythonWaterfall(rulesGraph, inputs);

    const ledgerEntry = appendLedgerEntry({
      event_type: 'PAYOUT_CALCULATED',
      contract_id: rulesGraph.contract_id,
      actor: `Python Decimal (${result.engine_metadata.python_version})`,
      summary: `Calculated ${result.currency} ${result.gross_revenue} gross waterfall (discrepancy: ${result.reconciliation_check.discrepancy})`,
      snapshot: {
        contract_id: rulesGraph.contract_id,
        rules_hash: result.engine_metadata.rules_hash,
        inputs,
        recipient_totals: result.recipient_totals,
        reconciliation_check: result.reconciliation_check,
      },
    });

    res.json({ result, ledgerEntry });
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

// What-If Simulator (standalone-only; disabled in production)
app.post('/api/engine/simulate', requireStandaloneModeOnly, async (req, res) => {
  try {
    const { rulesGraph, inputs, sensitivityGrossAmounts } = req.body as {
      rulesGraph?: WaterfallRulesGraph;
      inputs?: CalculationInput;
      sensitivityGrossAmounts?: string[];
    };

    if (!rulesGraph || !inputs) {
      res.status(400).json({ error: 'rulesGraph and inputs are required.' });
      return;
    }

    if (!rulesGraph.approved || rulesGraph.needs_human_review) {
      res.status(403).json({
        error: 'Simulation denied: Approve and lock the Rules Graph before simulating payouts.',
      });
      return;
    }

    if (!rulesGraph.rules_hash || computeRulesHash(rulesGraph) !== rulesGraph.rules_hash) {
      res.status(403).json({
        error: 'Simulation denied: Rules Graph hash mismatch detected. Re-approve rules before simulating.',
      });
      return;
    }

    const primary = await runPythonWaterfall(rulesGraph, inputs);

    let sensitivity: Array<{
      gross_revenue: string;
      net_distributable: string;
      recipient_totals: Record<string, string>;
      total_recouped: string;
    }> = [];

    if (Array.isArray(sensitivityGrossAmounts) && sensitivityGrossAmounts.length > 0) {
      const capped = sensitivityGrossAmounts.slice(0, 8);
      sensitivity = await Promise.all(
        capped.map(async (gross) => {
          const r = await runPythonWaterfall(rulesGraph, {
            ...inputs,
            gross_revenue: gross,
          });
          return {
            gross_revenue: r.gross_revenue,
            net_distributable: r.net_distributable_revenue,
            recipient_totals: r.recipient_totals,
            total_recouped: r.total_recouped,
          };
        })
      );
    }

    res.json({ result: primary, sensitivity });
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

// Commit a What-If scenario explicitly to the audit ledger (standalone-only; disabled in production)
app.post('/api/engine/commit-simulation', requireStandaloneModeOnly, (req, res) => {
  try {
    const { contract_id, inputs, result } = req.body as {
      contract_id?: string;
      inputs?: CalculationInput;
      result?: Record<string, unknown>;
    };
    if (!contract_id || !inputs || !result) {
      res.status(400).json({ error: 'Missing simulation snapshot fields.' });
      return;
    }
    const ledgerEntry = appendLedgerEntry({
      event_type: 'SIMULATION_COMMITTED',
      contract_id,
      actor: 'Operator + Python Decimal',
      summary: `Committed What-If scenario (${String(result.currency || 'USD')} ${String(inputs.gross_revenue)} gross)`,
      snapshot: { contract_id, inputs, result },
    });
    res.json({ ledgerEntry });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// Gemini 4 Hydrogen Webhook Auditor (standalone-only; disabled in production)
app.post('/api/webhooks/audit', requireStandaloneModeOnly, legacyAiRateLimiter, async (req, res) => {
  try {
    const { rulesGraph, webhook } = req.body as {
      rulesGraph?: WaterfallRulesGraph;
      webhook?: WebhookPayload;
    };

    if (!rulesGraph || !webhook) {
      res.status(400).json({ error: 'rulesGraph and webhook payload are required.' });
      return;
    }

    if (!rulesGraph.approved || rulesGraph.needs_human_review) {
      res.status(403).json({
        error: 'Webhook audit denied: Approve and lock the Rules Graph before auditing webhooks.',
      });
      return;
    }

    if (!rulesGraph.rules_hash || computeRulesHash(rulesGraph) !== rulesGraph.rules_hash) {
      res.status(403).json({
        error: 'Webhook audit denied: Rules Graph hash mismatch detected. Re-approve rules before auditing.',
      });
      return;
    }

    const { audit, modelId, telemetry } = await auditWebhookWithHydrogen({ rulesGraph, webhook });

    const ledgerEntry = appendLedgerEntry({
      event_type: 'WEBHOOK_AUDITED',
      contract_id: rulesGraph.contract_id,
      actor: `Auditor (${modelId} · ${telemetry.thinking_level})`,
      summary: `Webhook ${webhook.webhook_id} (${webhook.provider}): ${audit.status} (net variance ${audit.net_variance})`,
      snapshot: {
        audit_id: audit.audit_id,
        webhook_id: audit.webhook_id,
        status: audit.status,
        net_variance: audit.net_variance,
        discrepancies_count: audit.discrepancies.length,
        party_comparison: audit.party_comparison,
        thinking_level: telemetry.thinking_level,
        complexity_tier: telemetry.complexity_tier,
        input_tokens: telemetry.input_tokens,
        output_tokens: telemetry.output_tokens,
        thinking_tokens: telemetry.thinking_tokens,
        estimated_cost_usd: telemetry.estimated_cost_usd,
      },
    });

    res.json({ audit, modelId, telemetry, ledgerEntry });
  } catch (err) {
    const message = (err as Error).message || 'Webhook audit failed.';
    res.status(502).json({ error: message });
  }
});

// Hash-chained Audit Ledger endpoints (authenticated workspace RBAC in production; open in standalone dev)
app.get(
  '/api/ledger',
  requireAuthInProduction(['ADMIN', 'FINANCE', 'REVIEWER', 'READ_ONLY']),
  (_req, res) => {
    const entries = getLedgerEntries();
    const verification = verifyLedgerChain();
    res.json({ entries, verification });
  }
);

app.get(
  '/api/ledger/verify',
  requireAuthInProduction(['ADMIN', 'FINANCE', 'REVIEWER', 'READ_ONLY']),
  (_req, res) => {
    const verification = verifyLedgerChain();
    res.json({ verification });
  }
);

app.post(
  '/api/ledger/backup',
  requireAuthInProduction(['ADMIN', 'FINANCE']),
  (_req, res) => {
    try {
      const backup = createLedgerBackup();
      res.json({ backup });
    } catch (err) {
      res.status(409).json({ error: (err as Error).message });
    }
  }
);

app.post(
  '/api/ledger/clear',
  requireAuthInProduction(['ADMIN']),
  (req, res) => {
    const policy = evaluateLedgerClearPolicy({
      isProduction: isProductionMode(),
      // Never treat client-supplied x-streamsplit-test-ledger as an isolated test ledger in production
      isIsolatedTestLedger: !isProductionMode() && Boolean(req.header('x-streamsplit-test-ledger')),
    });

    if (!policy.allowed) {
      sendApiError(
        res,
        policy.status,
        policy.reason || 'Ledger clear is blocked.',
        policy.code || 'LEDGER_CLEAR_DISABLED'
      );
      return;
    }

    clearLedger();
    const verification = verifyLedgerChain();
    res.json({ entries: [], verification });
  }
);

// Phase 5 & Phase 7: Multi-Org RBAC, Production Auth, Contract Lifecycle, Versioning & Financial Reporting routes
registerPhase5Routes(app);
registerPhase7AuthRoutes(app);

// Explicit JSON 404 for unknown API routes + central error handler (handles malformed JSON 400 & payload >15MB 413)
app.use('/api', (_req, res) => {
  sendApiError(res, 404, 'API endpoint not found.', 'ROUTE_NOT_FOUND');
});
app.use(apiErrorHandler);

return app;
}

const app = createStreamSplitApp();

async function startServer() {
  const runtimeConfig = validateRuntimeConfig();
  if (!runtimeConfig.valid) {
    logStructured('error', 'startup_config_invalid', { errors: runtimeConfig.errors });
    throw new Error(`Invalid runtime configuration: ${runtimeConfig.errors.join('; ')}`);
  }
  if (runtimeConfig.warnings.length > 0) {
    logStructured('warn', 'startup_config_warnings', { warnings: runtimeConfig.warnings });
  }

  await initializeStorage();
  const storageHealth = await getStorageHealth();
  const pythonHealth = await checkPythonEngineHealth();
  logStructured('info', 'startup_dependencies_checked', {
    storage_provider: storageHealth.provider,
    storage_status: storageHealth.status,
    schema_version: storageHealth.schema_version,
    python_available: pythonHealth.available,
    python_version: pythonHealth.version,
  });

  const httpServer = http.createServer(app);

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const hmrDisabled = process.env.DISABLE_HMR === 'true';
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        ws: hmrDisabled ? false : { server: httpServer },
        hmr: hmrDisabled ? false : undefined,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('/{*splat}', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const shutdown = async (signal: string) => {
    logStructured('info', 'server_shutdown_initiated', { signal });
    httpServer.close(async () => {
      await closeStorage();
      logStructured('info', 'server_shutdown_complete', { signal });
      process.exit(0);
    });
    setTimeout(() => {
      process.exit(1);
    }, 8000).unref();
  };

  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));

  httpServer.listen(PORT, '0.0.0.0', () => {
    logStructured('info', 'server_listening', {
      port: PORT,
      compiler_model: modelConfig.compiler.modelId,
      auditor_model: modelConfig.auditor.modelId,
      storage_provider: storageHealth.provider,
      schema_version: storageHealth.schema_version,
    });
  });
}

const isMainModule =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  startServer().catch((err) => {
    logStructured('error', 'server_start_failed', { error: (err as Error).message });
    process.exit(1);
  });
}
