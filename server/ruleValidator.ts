import crypto from 'node:crypto';
import type { ValidationWarning, WaterfallRule, WaterfallRulesGraph } from '../src/types/streamsplit.ts';

const SCALE = 6;
const ONE_SCALED = 10n ** BigInt(SCALE);

/**
 * Parses a decimal string into an exact scaled BigInt (scale = 6) without any
 * JavaScript floating-point arithmetic. Returns null for invalid strings.
 */
function parseScaledDecimal(raw: string | null | undefined): bigint | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = String(raw).trim();
  if (!/^[+-]?\d+(\.\d+)?$/.test(trimmed)) return null;

  const isNeg = trimmed.startsWith('-');
  const unsigned = isNeg || trimmed.startsWith('+') ? trimmed.slice(1) : trimmed;
  const [wholeStr, fracStr = ''] = unsigned.split('.');
  const paddedFrac = fracStr.padEnd(SCALE, '0').slice(0, SCALE);
  const val = BigInt(wholeStr) * ONE_SCALED + BigInt(paddedFrac);
  return isNeg ? -val : val;
}

function isUnclearRecipient(recipient: string | null | undefined): boolean {
  const val = (recipient || '').trim().toLowerCase();
  return (
    val === '' ||
    val === 'unknown' ||
    val === 'unspecified' ||
    val === 'tbd' ||
    val === 'unclear' ||
    val === 'n/a'
  );
}

/**
 * Canonical rules hash covers the deterministic financial execution surface
 * so post-approval tampering of any financial parameter invalidates the hash.
 */
export function computeRulesHash(rulesGraph: WaterfallRulesGraph): string {
  const canonical = JSON.stringify({
    contract_id: rulesGraph.contract_id,
    currency: rulesGraph.currency,
    threshold_basis: rulesGraph.threshold_basis,
    deduction_order_status: rulesGraph.deduction_order_status,
    rules: (rulesGraph.rules || []).map((r) => ({
      step: r.step,
      type: r.type,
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
    })),
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

function normalizeRule(rule: WaterfallRule, idx: number, graph: WaterfallRulesGraph): WaterfallRule {
  const stepNum = Number.isFinite(rule.step) && rule.step > 0 ? rule.step : idx + 1;
  const defaultBasis =
    rule.type === 'tiered_split'
      ? graph.threshold_basis
      : rule.type === 'platform_fee' || rule.type === 'deduction'
        ? rule.deduction_basis === 'gross'
          ? 'gross'
          : rule.deduction_basis === 'net'
            ? 'net'
            : 'not_applicable'
        : 'not_applicable';

  return {
    ...rule,
    rule_id: rule.rule_id && rule.rule_id.trim() ? rule.rule_id.trim() : `RULE-${String(stepNum).padStart(2, '0')}`,
    step: stepNum,
    deduction_priority:
      Number.isFinite(rule.deduction_priority) && rule.deduction_priority > 0
        ? rule.deduction_priority
        : stepNum,
    threshold_basis: rule.threshold_basis || defaultBasis,
    confidence: rule.confidence || 'medium',
    requires_human_review: Boolean(rule.requires_human_review),
    explanation: rule.explanation || {
      meaning: rule.label || `Waterfall step ${stepNum}`,
      waterfall_impact: `Executes at step ${stepNum} (${rule.type}).`,
      supporting_clause: rule.source_clause || 'Unspecified',
      uncertainty: null,
    },
  };
}

export function validateRulesGraph(graph: WaterfallRulesGraph): WaterfallRulesGraph {
  const warnings: ValidationWarning[] = [...(graph.validation_warnings || [])];
  const existingMessages = new Set(warnings.map((w) => w.message));

  const pushWarning = (w: ValidationWarning) => {
    if (!existingMessages.has(w.message)) {
      existingMessages.add(w.message);
      warnings.push(w);
    }
  };

  if (graph.threshold_basis === 'requires_confirmation') {
    pushWarning({
      code: 'AMBIGUOUS_THRESHOLD_BASIS',
      severity: 'error',
      message:
        'Revenue threshold basis (gross vs. net) is ambiguous in the contract text and requires human confirmation before execution.',
      source_clause: graph.revenue_definition?.source_clause || null,
    });
  }

  if (graph.deduction_order_status === 'requires_confirmation') {
    pushWarning({
      code: 'AMBIGUOUS_DEDUCTION_ORDER',
      severity: 'error',
      message:
        'Fee and recoupment deduction priority order is conflicting or unspecified and requires human confirmation.',
      source_clause: null,
    });
  }

  if (graph.conflicting_clauses && graph.conflicting_clauses.length > 0) {
    for (const conflict of graph.conflicting_clauses) {
      pushWarning({
        code: 'CONFLICTING_CLAUSES',
        severity: conflict.severity === 'high' ? 'error' : 'warning',
        message: `Conflict between ${conflict.clause_a} and ${conflict.clause_b}: ${conflict.conflict_summary}`,
        source_clause: `${conflict.clause_a} / ${conflict.clause_b}`,
      });
    }
  }

  const conflictingAmendments = (graph.amendments_and_overrides || []).filter(
    (a) => a.resolution_status === 'conflicting'
  );
  for (const ca of conflictingAmendments) {
    pushWarning({
      code: 'CONFLICTING_AMENDMENT',
      severity: 'error',
      message: `Amendment ${ca.amendment_clause} conflicts with ${ca.overrides_clause}: ${ca.effect_summary}`,
      source_clause: `${ca.amendment_clause} / ${ca.overrides_clause}`,
    });
  }

  if (!graph.payment_conditions || graph.payment_conditions.length === 0) {
    pushWarning({
      code: 'MISSING_PAYMENT_CONDITIONS',
      severity: 'warning',
      message: 'Contract does not specify payout schedule or minimum disbursement threshold.',
      source_clause: null,
    });
  }

  const sortedRules = [...(graph.rules || [])]
    .sort((a, b) => a.step - b.step)
    .map((r, idx) => normalizeRule(r, idx, graph));

  let seenSplit = false;
  for (const rule of sortedRules) {
    if (!rule.source_clause || rule.source_clause.trim() === '') {
      pushWarning({
        code: 'MISSING_SOURCE_CLAUSE',
        severity: 'warning',
        message: `${rule.rule_id} (${rule.label}) does not cite a specific source clause.`,
        source_clause: null,
      });
    }

    if (isUnclearRecipient(rule.recipient)) {
      pushWarning({
        code: 'UNCLEAR_RECIPIENT_IDENTITY',
        severity: 'error',
        message: `${rule.rule_id} (${rule.label}) has an unclear or missing recipient identity.`,
        source_clause: rule.source_clause,
      });
      rule.requires_human_review = true;
    }

    if (rule.type === 'platform_fee' || rule.type === 'deduction') {
      const rateDec = parseScaledDecimal(rule.rate);
      const fixedDec = parseScaledDecimal(rule.fixed_amount);
      if (rateDec === null && fixedDec === null) {
        pushWarning({
          code: 'MISSING_FEE_PERCENTAGE_OR_AMOUNT',
          severity: 'error',
          message: `${rule.rule_id} (${rule.label}) is missing both fee rate and fixed amount.`,
          source_clause: rule.source_clause,
        });
        rule.requires_human_review = true;
      }
    }

    if (rule.type === 'recoupment') {
      if (seenSplit && graph.deduction_order_status === 'requires_confirmation') {
        pushWarning({
          code: 'UNSPECIFIED_RECOUPMENT_PRIORITY',
          severity: 'error',
          message: `${rule.rule_id} (${rule.label}) recoupment priority relative to revenue splits requires confirmation.`,
          source_clause: rule.source_clause,
        });
        rule.requires_human_review = true;
      }
      const cap = parseScaledDecimal(rule.cap);
      if (cap === null || cap <= 0n) {
        pushWarning({
          code: 'INVALID_RECOUPMENT_CAP',
          severity: 'error',
          message: `${rule.rule_id} (${rule.label}) recoupment cap is missing or non-positive.`,
          source_clause: rule.source_clause,
        });
        rule.requires_human_review = true;
      }
    }

    if (rule.type === 'tiered_split' || rule.type === 'flat_split') {
      seenSplit = true;
      const c = parseScaledDecimal(rule.creator_share);
      const s = parseScaledDecimal(rule.studio_share);
      if (c === null || s === null) {
        pushWarning({
          code: 'MISSING_PERCENTAGE',
          severity: 'error',
          message: `${rule.rule_id} (${rule.label}) is missing creator or partner percentage shares.`,
          source_clause: rule.source_clause,
        });
        rule.requires_human_review = true;
      } else {
        const diff = c + s - ONE_SCALED;
        const absDiff = diff < 0n ? -diff : diff;
        if (absDiff > 100n) {
          pushWarning({
            code: 'SHARES_DO_NOT_SUM_TO_ONE',
            severity: 'error',
            message: `${rule.rule_id} (${rule.label}) split shares (${rule.creator_share} + ${rule.studio_share}) do not equal 100% (1.00).`,
            source_clause: rule.source_clause,
          });
          rule.requires_human_review = true;
        }
      }
    }

    if (rule.type === 'tiered_split') {
      const l = parseScaledDecimal(rule.lower_bound);
      const u = parseScaledDecimal(rule.upper_bound);
      if (l === null) {
        pushWarning({
          code: 'INCOMPLETE_TIER_BOUNDARIES',
          severity: 'error',
          message: `${rule.rule_id} (${rule.label}) is missing a numeric lower_bound.`,
          source_clause: rule.source_clause,
        });
        rule.requires_human_review = true;
      } else if (u !== null && l >= u) {
        pushWarning({
          code: 'INVERTED_TIER_BOUNDARIES',
          severity: 'error',
          message: `${rule.rule_id} (${rule.label}) has lower_bound ($${rule.lower_bound}) >= upper_bound ($${rule.upper_bound}).`,
          source_clause: rule.source_clause,
        });
        rule.requires_human_review = true;
      }
    }
  }

  // Check tiered_split continuity using exact scaled BigInt math
  const tierRules = sortedRules.filter((r) => r.type === 'tiered_split');
  for (let i = 0; i < tierRules.length - 1; i++) {
    const curr = tierRules[i];
    const next = tierRules[i + 1];
    if (curr.upper_bound === null || curr.upper_bound === '') {
      pushWarning({
        code: 'UNBOUNDED_INTERMEDIATE_TIER',
        severity: 'error',
        message: `Tier ${curr.rule_id} has no upper_bound despite subsequent tier ${next.rule_id}.`,
        source_clause: curr.source_clause,
      });
      curr.requires_human_review = true;
    } else if (next.lower_bound !== null && curr.upper_bound !== null) {
      const u = parseScaledDecimal(curr.upper_bound);
      const l = parseScaledDecimal(next.lower_bound);
      if (u !== null && l !== null) {
        const diff = u - l;
        const absDiff = diff < 0n ? -diff : diff;
        if (absDiff > 10000n) {
          pushWarning({
            code: 'TIER_BOUNDARY_GAP_OR_OVERLAP',
            severity: u > l ? 'error' : 'warning',
            message: `Tier boundary ${u > l ? 'overlap' : 'gap'} between ${curr.rule_id} upper ($${curr.upper_bound}) and ${next.rule_id} lower ($${next.lower_bound}).`,
            source_clause: `${curr.source_clause} / ${next.source_clause}`,
          });
        }
      }
    }
  }

  const hasBlockingAmbiguities = (graph.ambiguities || []).some(
    (a) => a.severity === 'blocking' && !a.resolved_value
  );
  const hasBlockingWarnings = warnings.some((w) => w.severity === 'error');
  const hasRuleReviewFlag = sortedRules.some((r) => r.requires_human_review);
  const needsHumanReview =
    graph.threshold_basis === 'requires_confirmation' ||
    graph.deduction_order_status === 'requires_confirmation' ||
    hasBlockingAmbiguities ||
    hasBlockingWarnings ||
    hasRuleReviewFlag;

  return {
    ...graph,
    effective_date: graph.effective_date ?? null,
    termination_conditions: graph.termination_conditions || [],
    minimum_guarantees: graph.minimum_guarantees || [],
    amendments_and_overrides: graph.amendments_and_overrides || [],
    clause_relationships: graph.clause_relationships || [],
    revenue_definition: {
      gross_definition: graph.revenue_definition?.gross_definition || 'Not explicitly defined',
      net_definition: graph.revenue_definition?.net_definition || 'Not explicitly defined',
      exclusions: graph.revenue_definition?.exclusions || [],
      refunds_chargebacks_policy:
        graph.revenue_definition?.refunds_chargebacks_policy || 'Not specified',
      source_clause: graph.revenue_definition?.source_clause || 'Unspecified',
    },
    rules: sortedRules,
    validation_warnings: warnings,
    needs_human_review: needsHumanReview,
    approved: false,
    rules_hash: computeRulesHash({ ...graph, rules: sortedRules }),
  };
}
