import crypto from 'node:crypto';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { classifyAuditorComplexity } from './adaptiveThinking.ts';
import { loadModelConfig, type AdaptiveThinkingLevel } from './config.ts';
import { runPythonWaterfall } from './pythonRunner.ts';
import { recordTokenUsage } from './tokenTracker.ts';
import type {
  CalculationResult,
  OperationTelemetry,
  WaterfallRulesGraph,
  WebhookAuditResult,
  WebhookPayload,
} from '../src/types/streamsplit.ts';

function getClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured in environment secrets.');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function resolveThinkingLevel(level: AdaptiveThinkingLevel): ThinkingLevel {
  // Phase 4 policy: strictly LOW or MEDIUM; never HIGH or XHIGH
  return level === 'MEDIUM' ? ThinkingLevel.MEDIUM : ThinkingLevel.LOW;
}

const AUDITOR_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    status: {
      type: Type.STRING,
      description: 'Must be "MATCHED" if all party payouts and fees reconcile within $0.00, otherwise "DISCREPANCY_DETECTED".',
    },
    discrepancies: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          category: {
            type: Type.STRING,
            description:
              'One of: UNDERSTATED_GROSS, HIDDEN_FEE, DOUBLE_FEE_DEDUCTION, WRONG_TIER_RATE, UNAPPLIED_RECOUPMENT, THRESHOLD_BASIS_MISMATCH, PAYOUT_VARIANCE, ROUNDING_DRIFT, NOMINAL_MATCH.',
          },
          severity: {
            type: Type.STRING,
            description: 'One of: critical, high, medium, low, none.',
          },
          affected_party: { type: Type.STRING },
          expected_amount: { type: Type.STRING },
          reported_amount: { type: Type.STRING },
          delta_amount: { type: Type.STRING },
          source_clause: { type: Type.STRING },
          explanation: { type: Type.STRING },
          recommended_action: { type: Type.STRING },
        },
        required: [
          'category',
          'severity',
          'affected_party',
          'expected_amount',
          'reported_amount',
          'delta_amount',
          'source_clause',
          'explanation',
          'recommended_action',
        ],
      },
    },
    executive_summary: {
      type: Type.STRING,
      description:
        'Concise 2-3 sentence plain-English audit verdict referencing the exact variances and contract clauses.',
    },
  },
  required: ['status', 'discrepancies', 'executive_summary'],
};

const AUDITOR_SYSTEM_INSTRUCTION = `You are the StreamSplit AI Webhook Auditor powered by Gemini 4 Hydrogen.
Your role is: "Gemini interprets. Python calculates. The auditor verifies."

You are given:
1. The locked & approved Waterfall Rules Graph (with exact source_clause citations).
2. The deterministic Python Decimal calculation result (source of mathematical truth).
3. The incoming payment webhook payload (reported gross, fees, net, and party payouts).
4. A deterministic party-by-party numeric comparison table computed in exact cents.

INSTRUCTIONS:
- Never contradict the Python Decimal math. Use the Python expected amounts as mathematical truth.
- Identify every discrepancy between the webhook payload and the Python Decimal waterfall result (such as hidden/uncontracted fees, double fee deductions, wrong tier rates, unapplied or double-applied recoupment, understated gross, or threshold basis mismatch).
- Cite exact contract source clauses (e.g. "Section 1.2", "Section 2.1") for every finding.
- If all party payouts match Python Decimal expected amounts to the cent ($0.00 delta), return status "MATCHED" with a single NOMINAL_MATCH item of severity "none".
- Keep explanations sharp, forensic, and concise.`;

export async function auditWebhookWithHydrogen(params: {
  rulesGraph: WaterfallRulesGraph;
  webhook: WebhookPayload;
}): Promise<{ audit: WebhookAuditResult; modelId: string; telemetry: OperationTelemetry }> {
  const modelConfig = loadModelConfig();

  // Step 1: Execute deterministic Python Decimal engine on the webhook's reported gross
  const pythonExpected: CalculationResult = await runPythonWaterfall(params.rulesGraph, {
    gross_revenue: params.webhook.gross_reported,
    prior_cumulative_revenue: params.webhook.prior_cumulative_revenue || '0.00',
    prior_recouped_by_recipient: params.webhook.prior_recouped_by_recipient || {},
    rounding_mode: 'ROUND_HALF_EVEN',
  });

  // Step 2: Deterministic cent comparison in exact integer cents (no JS float arithmetic)
  const toCents = (v: string | undefined): number => {
    const cleaned = (v ?? '0').trim().replace(/[^0-9.-]/g, '');
    const isNeg = cleaned.startsWith('-');
    const unsigned = isNeg ? cleaned.slice(1) : cleaned.replace(/^\+/, '');
    const parts = unsigned.split('.');
    const whole = Number.parseInt(parts[0] || '0', 10) || 0;
    const fracStr = (parts[1] || '00').padEnd(2, '0').slice(0, 2);
    const frac = Number.parseInt(fracStr, 10) || 0;
    const total = whole * 100 + frac;
    return isNeg && total !== 0 ? -total : total;
  };
  const fromCents = (c: number): string => {
    const sign = c < 0 ? '-' : '';
    const abs = Math.abs(c);
    const whole = Math.floor(abs / 100);
    const frac = String(abs % 100).padStart(2, '0');
    return `${sign}${whole}.${frac}`;
  };

  const allParties = Array.from(
    new Set([
      ...Object.keys(pythonExpected.recipient_totals),
      ...Object.keys(params.webhook.payouts_reported || {}),
    ])
  );

  const partyComparison = allParties.map((party) => {
    const expCents = toCents(pythonExpected.recipient_totals[party] ?? '0.00');
    const repCents = toCents(params.webhook.payouts_reported?.[party] ?? '0.00');
    const deltaCents = repCents - expCents;
    return {
      party,
      expected: fromCents(expCents),
      reported: fromCents(repCents),
      delta: fromCents(deltaCents),
      matched: deltaCents === 0,
    };
  });

  const expectedTotalCents = Object.values(pythonExpected.recipient_totals).reduce(
    (acc, v) => acc + toCents(v),
    0
  );
  const reportedTotalCents = Object.values(params.webhook.payouts_reported || {}).reduce(
    (acc, v) => acc + toCents(v),
    0
  );

  const mismatchedPartyCount = partyComparison.filter((p) => !p.matched).length;
  const expectedFeesCents = toCents(pythonExpected.total_fees_deducted);
  const reportedFeesCents = toCents(params.webhook.fees_reported);
  const hasFeeVariance = expectedFeesCents !== reportedFeesCents;

  const classification = classifyAuditorComplexity({
    rulesGraph: params.rulesGraph,
    webhook: params.webhook,
    mismatchedPartyCount,
    hasFeeVariance,
    defaultLevel: modelConfig.auditor.defaultThinkingLevel,
  });

  // Step 3: Call Gemini 4 Hydrogen with compact JSON prompt (reduced token overhead)
  const ai = getClient();
  const compactRules = (params.rulesGraph.rules || []).map((r) => ({
    step: r.step,
    type: r.type,
    label: r.label,
    recipient: r.recipient,
    rate: r.rate,
    fixed_amount: r.fixed_amount,
    deduction_basis: r.deduction_basis,
    cap: r.cap,
    lower_bound: r.lower_bound,
    upper_bound: r.upper_bound,
    creator_share: r.creator_share,
    studio_share: r.studio_share,
    source_clause: r.source_clause,
  }));

  const auditPrompt = JSON.stringify({
    contract_id: params.rulesGraph.contract_id,
    threshold_basis: params.rulesGraph.threshold_basis,
    rules: compactRules,
    python_expected: {
      gross_revenue: pythonExpected.gross_revenue,
      total_fees_deducted: pythonExpected.total_fees_deducted,
      net_distributable_revenue: pythonExpected.net_distributable_revenue,
      recipient_totals: pythonExpected.recipient_totals,
      recoupment_status: pythonExpected.recoupment_status,
    },
    webhook: params.webhook,
    party_comparison: partyComparison,
  });

  const started = Date.now();
  const response = await ai.models.generateContent({
    model: modelConfig.auditor.modelId,
    contents: auditPrompt,
    config: {
      systemInstruction: AUDITOR_SYSTEM_INSTRUCTION,
      responseMimeType: 'application/json',
      responseSchema: AUDITOR_RESPONSE_SCHEMA,
      thinkingConfig: {
        thinkingLevel: resolveThinkingLevel(classification.thinkingLevel),
      },
    },
  });
  const elapsedMs = Date.now() - started;

  const rawText = (response.text ?? '').trim();
  if (!rawText) {
    throw new Error('Gemini 4 Hydrogen returned an empty audit response.');
  }

  const aiVerdict = JSON.parse(rawText) as {
    status: 'MATCHED' | 'DISCREPANCY_DETECTED';
    discrepancies: WebhookAuditResult['discrepancies'];
    executive_summary: string;
  };

  const usageRec = recordTokenUsage({
    operation: 'webhook_audit',
    role: 'auditor',
    modelId: modelConfig.auditor.modelId,
    thinkingLevel: classification.thinkingLevel,
    complexityTier: classification.complexityTier,
    complexityReasons: classification.reasons,
    contractId: params.rulesGraph.contract_id,
    usageMetadata: response.usageMetadata,
    elapsedMs,
  });

  const telemetry: OperationTelemetry = {
    model_id: modelConfig.auditor.modelId,
    thinking_level: classification.thinkingLevel,
    complexity_tier: classification.complexityTier,
    complexity_reasons: classification.reasons,
    input_tokens: usageRec.input_tokens,
    output_tokens: usageRec.output_tokens,
    thinking_tokens: usageRec.thinking_tokens,
    total_tokens: usageRec.total_tokens,
    estimated_cost_usd: usageRec.estimated_cost_usd,
    elapsed_ms: elapsedMs,
  };

  const hasNumericMismatch = mismatchedPartyCount > 0;
  const finalStatus: WebhookAuditResult['status'] =
    hasNumericMismatch || aiVerdict.status === 'DISCREPANCY_DETECTED'
      ? 'DISCREPANCY_DETECTED'
      : 'MATCHED';

  const audit: WebhookAuditResult = {
    audit_id: `AUD-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
    webhook_id: params.webhook.webhook_id,
    provider: params.webhook.provider,
    status: finalStatus,
    auditor_model: modelConfig.auditor.modelId,
    total_expected_payout_pool: fromCents(expectedTotalCents),
    total_reported_payout_pool: fromCents(reportedTotalCents),
    net_variance: fromCents(reportedTotalCents - expectedTotalCents),
    python_expected: pythonExpected,
    party_comparison: partyComparison,
    discrepancies: aiVerdict.discrepancies,
    executive_summary: aiVerdict.executive_summary,
    audited_at: new Date().toISOString(),
    audit_telemetry: telemetry,
  };

  return { audit, modelId: modelConfig.auditor.modelId, telemetry };
}
