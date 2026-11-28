import type { AdaptiveThinkingLevel } from './config.ts';
import type { WaterfallRulesGraph, WebhookPayload } from '../src/types/streamsplit.ts';

export interface ComplexityClassification {
  thinkingLevel: AdaptiveThinkingLevel;
  complexityTier: 'standard' | 'complex';
  reasons: string[];
}

/**
 * Classifies contract compilation complexity before calling Gemini 4 Neon.
 * Defaults to LOW for simple splits and single-fee contracts; escalates to MEDIUM
 * (never HIGH) when tiers, recoupment, amendments, conflicts, guarantees, or
 * multimodal PDF attachments require deeper reasoning.
 */
export function classifyCompilerComplexity(params: {
  contractText?: string;
  hasPdfAttachment?: boolean;
  defaultLevel?: AdaptiveThinkingLevel;
}): ComplexityClassification {
  const text = (params.contractText || '').trim();
  const lower = text.toLowerCase();
  const reasons: string[] = [];

  if (params.hasPdfAttachment) {
    reasons.push('Multimodal PDF attachment requires layout and clause cross-reference analysis');
  }

  if (/\b(tier|tiers|tiered|threshold|thresholds|cumulative|marginal|bracket|graduated|exceeding|up\s+to\s+\$|above\s+\$|over\s+\$)\b/i.test(lower)) {
    reasons.push('Tiered revenue thresholds or cumulative bracket logic detected');
  }

  if (/\b(recoup|recoupment|unrecouped|advance|carryover|recover\s+100%)\b/i.test(lower)) {
    reasons.push('Recoupment cap or carryover balance clauses detected');
  }

  if (/\b(amendment|addendum|supersede|supersedes|replace|replaces|notwithstanding|override|overrides|conflict|contradict|in\s+the\s+event\s+of)\b/i.test(lower)) {
    reasons.push('Amendment override or potentially conflicting clause language detected');
  }

  if (/\b(minimum\s+guarantee|chargeback|refund|holdback|clawback|exclusion|excludes)\b/i.test(lower)) {
    reasons.push('Minimum guarantees, exclusions, or refund/chargeback adjustments detected');
  }

  const feeOrPercentMatches = text.match(/(\d+(?:\.\d+)?%|\$[\d,]+(?:\.\d{2})?)/g) || [];
  if (feeOrPercentMatches.length >= 6) {
    reasons.push(`High financial parameter density (${feeOrPercentMatches.length} monetary/rate tokens)`);
  }

  if (text.length > 2500) {
    reasons.push(`Extended agreement length (${text.length} characters)`);
  }

  if (reasons.length > 0) {
    return {
      thinkingLevel: 'MEDIUM',
      complexityTier: 'complex',
      reasons,
    };
  }

  return {
    thinkingLevel: params.defaultLevel === 'MEDIUM' ? 'MEDIUM' : 'LOW',
    complexityTier: 'standard',
    reasons: ['Standard single-stage revenue split or fee structure (LOW default)'],
  };
}

/**
 * Classifies webhook audit complexity before calling Gemini 4 Hydrogen.
 * Defaults to LOW for routine matched payouts and single-variance checks; escalates
 * to MEDIUM (never HIGH) for multi-party discrepancies, tiered/recoupment waterfalls,
 * or unusual dispute/adjustment notes.
 */
export function classifyAuditorComplexity(params: {
  rulesGraph: WaterfallRulesGraph;
  webhook: WebhookPayload;
  mismatchedPartyCount: number;
  hasFeeVariance: boolean;
  defaultLevel?: AdaptiveThinkingLevel;
}): ComplexityClassification {
  const reasons: string[] = [];
  const rules = params.rulesGraph.rules || [];
  const notes = (params.webhook.raw_notes || '').toLowerCase();

  if (params.mismatchedPartyCount >= 2) {
    reasons.push(`Multiple party payout variances detected (${params.mismatchedPartyCount} mismatched parties)`);
  }

  if (params.hasFeeVariance && params.mismatchedPartyCount >= 1) {
    reasons.push('Fee variance combined with downstream payout discrepancy');
  }

  if (rules.some((r) => r.type === 'tiered_split' || r.type === 'recoupment') || rules.length >= 3) {
    reasons.push('Multi-step waterfall with tiered splits or recoupment mechanics');
  }

  const isPositiveDecimal = (raw: string | undefined): boolean => {
    const cleaned = (raw || '0').trim();
    return /^\d+(\.\d+)?$/.test(cleaned) && /[1-9]/.test(cleaned);
  };

  if (
    isPositiveDecimal(params.webhook.prior_cumulative_revenue) ||
    Object.values(params.webhook.prior_recouped_by_recipient || {}).some((v) => isPositiveDecimal(v))
  ) {
    reasons.push('Prior cumulative revenue or prior recoupment carryover balances active');
  }

  if (/\b(chargeback|refund|dispute|hidden|double|override|mismatch|clawback|unusual|manual)\b/i.test(notes)) {
    reasons.push('Unusual adjustment or dispute indicators in webhook notes');
  }

  if (reasons.length > 0) {
    return {
      thinkingLevel: 'MEDIUM',
      complexityTier: 'complex',
      reasons,
    };
  }

  return {
    thinkingLevel: params.defaultLevel === 'MEDIUM' ? 'MEDIUM' : 'LOW',
    complexityTier: 'standard',
    reasons: ['Routine webhook reconciliation check (LOW default)'],
  };
}
