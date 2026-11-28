import assert from 'node:assert/strict';
import fs from 'node:fs';
import { getIsolatedTestLedgerPath } from '../server/ledgerStore.ts';
import { runPythonWaterfall } from '../server/pythonRunner.ts';
import { computeRulesHash, validateRulesGraph } from '../server/ruleValidator.ts';
import type { CalculationInput, WaterfallRulesGraph } from '../src/types/streamsplit.ts';

interface ExpectedFeeSpec {
  rate?: string;
  fixedAmount?: string;
  clausePattern: string;
}

interface ExpectedRecoupmentSpec {
  cap: string;
  clausePattern: string;
}

interface ExpectedSplitSpec {
  type: 'flat_split' | 'tiered_split';
  creatorShare: string;
  studioShare: string;
  lowerBound?: string;
  upperBound?: string | null;
  clausePattern: string;
}

interface ExpectedExtractionSpec {
  allowedThresholdBasis: Array<'gross' | 'net' | 'requires_confirmation'>;
  allowedDeductionOrderStatus: Array<'explicit' | 'requires_confirmation'>;
  fees: ExpectedFeeSpec[];
  recoupments: ExpectedRecoupmentSpec[];
  splits: ExpectedSplitSpec[];
}

interface AdversarialScenario {
  id: number;
  name: string;
  contractText: string;
  expectNeedsReview: boolean;
  expectedAmbiguityOrConflict: 'none' | 'threshold_basis' | 'conflict_deduction' | 'conflict_revenue_def' | 'amendment_override';
  expectedClausePatterns: string[];
  expectedExtraction: ExpectedExtractionSpec;
  deterministicGraph: WaterfallRulesGraph;
  simInput: CalculationInput;
  expectedTotalsIfCleared?: Record<string, string>;
}

function makeBaseGraph(
  partial: Partial<WaterfallRulesGraph> & Pick<WaterfallRulesGraph, 'contract_id' | 'contract_title' | 'threshold_basis' | 'deduction_order_status' | 'rules'>
): WaterfallRulesGraph {
  return {
    contract_type: 'creator_studio',
    currency: 'USD',
    effective_date: '2026-11-01',
    termination_conditions: [],
    revenue_definition: {
      gross_definition: 'Total collected receipts',
      net_definition: 'Gross receipts less platform fees',
      exclusions: ['Sales tax'],
      refunds_chargebacks_policy: 'Deducted from Gross Receipts',
      source_clause: 'Section 1.1',
    },
    platform_fees: [],
    minimum_guarantees: [],
    amendments_and_overrides: [],
    clause_relationships: [],
    payment_conditions: [
      { condition: 'Monthly payout above $50', minimum_payout: '50.00', schedule: 'Monthly', source_clause: 'Section 5.1' },
    ],
    conflicting_clauses: [],
    ambiguities: [],
    validation_warnings: [],
    needs_human_review: false,
    summary_explanation: 'Test scenario',
    approved: false,
    ...partial,
  };
}

function makeRule(partial: Partial<WaterfallRulesGraph['rules'][number]> & { step: number; type: WaterfallRulesGraph['rules'][number]['type']; label: string; recipient: string; source_clause: string }): WaterfallRulesGraph['rules'][number] {
  return {
    rule_id: `RULE-${String(partial.step).padStart(2, '0')}`,
    deduction_priority: partial.step,
    threshold_basis: 'not_applicable',
    rate: null,
    fixed_amount: null,
    deduction_basis: null,
    cap: null,
    lower_bound: null,
    upper_bound: null,
    creator_share: null,
    studio_share: null,
    deduction_condition: null,
    payment_condition: null,
    clause_excerpt: partial.label,
    confidence: 'high',
    requires_human_review: false,
    explanation: {
      meaning: partial.label,
      waterfall_impact: `Executes at step ${partial.step}`,
      supporting_clause: partial.source_clause,
      uncertainty: null,
    },
    ...partial,
  };
}

export const ADVERSARIAL_SCENARIOS: AdversarialScenario[] = [
  {
    id: 1,
    name: 'Simple creator-studio revenue split',
    contractText: `SIMPLE CREATOR-STUDIO AGREEMENT (ADV-01)
Effective Date: November 1, 2026. Currency: USD.
Section 1.1: Gross Revenue means all collected digital sales excluding sales tax.
Section 2.1: All collected Gross Revenue shall be split 60% to Creator and 40% to Studio_A, with no platform fees or recoupment.
Section 3.1: Settled monthly in USD; minimum payout $50.00.`,
    expectNeedsReview: false,
    expectedAmbiguityOrConflict: 'none',
    expectedClausePatterns: ['2.1'],
    expectedExtraction: {
      allowedThresholdBasis: ['gross'],
      allowedDeductionOrderStatus: ['explicit'],
      fees: [],
      recoupments: [],
      splits: [{ type: 'flat_split', creatorShare: '0.60', studioShare: '0.40', clausePattern: '2.1' }],
    },
    deterministicGraph: makeBaseGraph({
      contract_id: 'ADV-01',
      contract_title: 'Simple Creator-Studio Split',
      threshold_basis: 'gross',
      deduction_order_status: 'explicit',
      rules: [
        makeRule({ step: 1, type: 'flat_split', label: '60/40 Flat Split', recipient: 'Studio_A', creator_share: '0.60', studio_share: '0.40', source_clause: 'Section 2.1' }),
      ],
    }),
    simInput: { gross_revenue: '5000.00', prior_cumulative_revenue: '0.00', prior_recouped_by_recipient: {}, rounding_mode: 'ROUND_HALF_EVEN' },
    expectedTotalsIfCleared: { Creator: '3000.00', Studio_A: '2000.00' },
  },
  {
    id: 2,
    name: 'Net revenue after platform fees',
    contractText: `NET REVENUE AFTER PLATFORM FEES (ADV-02)
Currency: USD. Effective Date: November 1, 2026.
Section 1.1: Gross Revenue means all storefront payments received.
Section 1.2: Net Revenue means Gross Revenue minus the 5.0% Platform_Fee retained prior to revenue splitting.
Section 2.1: Net Revenue shall be split 70% to Creator and 30% to Studio_A.
Section 3.1: Paid Net-15 monthly; minimum payout $100.00.`,
    expectNeedsReview: false,
    expectedAmbiguityOrConflict: 'none',
    expectedClausePatterns: ['1.2', '2.1'],
    expectedExtraction: {
      allowedThresholdBasis: ['net'],
      allowedDeductionOrderStatus: ['explicit'],
      fees: [{ rate: '0.05', clausePattern: '1.2' }],
      recoupments: [],
      splits: [{ type: 'flat_split', creatorShare: '0.70', studioShare: '0.30', clausePattern: '2.1' }],
    },
    deterministicGraph: makeBaseGraph({
      contract_id: 'ADV-02',
      contract_title: 'Net Revenue After Platform Fees',
      threshold_basis: 'net',
      deduction_order_status: 'explicit',
      rules: [
        makeRule({ step: 1, type: 'platform_fee', label: '5% Platform Fee', recipient: 'Platform_Fee', rate: '0.05', deduction_basis: 'gross', source_clause: 'Section 1.2' }),
        makeRule({ step: 2, type: 'flat_split', label: '70/30 Net Split', recipient: 'Studio_A', creator_share: '0.70', studio_share: '0.30', source_clause: 'Section 2.1' }),
      ],
    }),
    simInput: { gross_revenue: '5000.00', prior_cumulative_revenue: '0.00', prior_recouped_by_recipient: {}, rounding_mode: 'ROUND_HALF_EVEN' },
    expectedTotalsIfCleared: { Platform_Fee: '250.00', Creator: '3325.00', Studio_A: '1425.00' },
  },
  {
    id: 3,
    name: 'Gross revenue threshold tiers',
    contractText: `GROSS REVENUE THRESHOLD TIERS (ADV-03)
Currency: USD. Effective Date: November 1, 2026.
Section 1.1: Payment_Gateway deducts a 4.0% processing fee from Gross Revenue off the top.
Section 2.1: Tier thresholds are explicitly measured on cumulative Gross Revenue prior to fee deductions.
Section 2.2: For cumulative Gross Revenue from $0.00 up to $5,000.00, net distributable revenue is split 60% to Creator and 40% to Studio_A.
Section 2.3: For cumulative Gross Revenue exceeding $5,000.00, net distributable revenue is split 75% to Creator and 25% to Studio_A.
Section 3.1: Monthly payout; minimum $50.00.`,
    expectNeedsReview: false,
    expectedAmbiguityOrConflict: 'none',
    expectedClausePatterns: ['1.1', '2.2', '2.3'],
    expectedExtraction: {
      allowedThresholdBasis: ['gross'],
      allowedDeductionOrderStatus: ['explicit'],
      fees: [{ rate: '0.04', clausePattern: '1.1' }],
      recoupments: [],
      splits: [
        { type: 'tiered_split', lowerBound: '0.00', upperBound: '5000.00', creatorShare: '0.60', studioShare: '0.40', clausePattern: '2.2' },
        { type: 'tiered_split', lowerBound: '5000.00', upperBound: null, creatorShare: '0.75', studioShare: '0.25', clausePattern: '2.3' },
      ],
    },
    deterministicGraph: makeBaseGraph({
      contract_id: 'ADV-03',
      contract_title: 'Gross Revenue Threshold Tiers',
      threshold_basis: 'gross',
      deduction_order_status: 'explicit',
      rules: [
        makeRule({ step: 1, type: 'platform_fee', label: '4% Gateway Fee', recipient: 'Payment_Gateway', rate: '0.04', deduction_basis: 'gross', source_clause: 'Section 1.1' }),
        makeRule({ step: 2, type: 'tiered_split', label: 'Tier 1 Gross', recipient: 'Studio_A', threshold_basis: 'gross', lower_bound: '0.00', upper_bound: '5000.00', creator_share: '0.60', studio_share: '0.40', source_clause: 'Section 2.2' }),
        makeRule({ step: 3, type: 'tiered_split', label: 'Tier 2 Gross', recipient: 'Studio_A', threshold_basis: 'gross', lower_bound: '5000.00', upper_bound: null, creator_share: '0.75', studio_share: '0.25', source_clause: 'Section 2.3' }),
      ],
    }),
    simInput: { gross_revenue: '6000.00', prior_cumulative_revenue: '0.00', prior_recouped_by_recipient: {}, rounding_mode: 'ROUND_HALF_EVEN' },
    // 4% of 6000 = 240; pool = 5760; gross split 5000/6000*5760 = 4800 @ 60/40 (2880/1920), 1000/6000*5760 = 960 @ 75/25 (720/240)
    expectedTotalsIfCleared: { Payment_Gateway: '240.00', Creator: '3600.00', Studio_A: '2160.00' },
  },
  {
    id: 4,
    name: 'Net revenue threshold tiers',
    contractText: `NET REVENUE THRESHOLD TIERS (ADV-04)
Currency: USD. Effective Date: November 1, 2026.
Section 1.1: Payment_Gateway deducts a 5.0% processing fee from Gross Revenue.
Section 2.1: All tier thresholds are explicitly measured on cumulative Net Revenue after deducting the 5.0% Payment_Gateway fee.
Section 2.2: For cumulative Net Revenue from $0.00 up to $5,000.00, proceeds are split 60% to Creator and 40% to Studio_A.
Section 2.3: For cumulative Net Revenue exceeding $5,000.00, proceeds are split 75% to Creator and 25% to Studio_A.
Section 3.1: Monthly payout; minimum $50.00.`,
    expectNeedsReview: false,
    expectedAmbiguityOrConflict: 'none',
    expectedClausePatterns: ['1.1', '2.2', '2.3'],
    expectedExtraction: {
      allowedThresholdBasis: ['net'],
      allowedDeductionOrderStatus: ['explicit'],
      fees: [{ rate: '0.05', clausePattern: '1.1' }],
      recoupments: [],
      splits: [
        { type: 'tiered_split', lowerBound: '0.00', upperBound: '5000.00', creatorShare: '0.60', studioShare: '0.40', clausePattern: '2.2' },
        { type: 'tiered_split', lowerBound: '5000.00', upperBound: null, creatorShare: '0.75', studioShare: '0.25', clausePattern: '2.3' },
      ],
    },
    deterministicGraph: makeBaseGraph({
      contract_id: 'ADV-04',
      contract_title: 'Net Revenue Threshold Tiers',
      threshold_basis: 'net',
      deduction_order_status: 'explicit',
      rules: [
        makeRule({ step: 1, type: 'platform_fee', label: '5% Gateway Fee', recipient: 'Payment_Gateway', rate: '0.05', deduction_basis: 'gross', source_clause: 'Section 1.1' }),
        makeRule({ step: 2, type: 'tiered_split', label: 'Tier 1 Net', recipient: 'Studio_A', threshold_basis: 'net', lower_bound: '0.00', upper_bound: '5000.00', creator_share: '0.60', studio_share: '0.40', source_clause: 'Section 2.2' }),
        makeRule({ step: 3, type: 'tiered_split', label: 'Tier 2 Net', recipient: 'Studio_A', threshold_basis: 'net', lower_bound: '5000.00', upper_bound: null, creator_share: '0.75', studio_share: '0.25', source_clause: 'Section 2.3' }),
      ],
    }),
    simInput: { gross_revenue: '6000.00', prior_cumulative_revenue: '0.00', prior_recouped_by_recipient: {}, rounding_mode: 'ROUND_HALF_EVEN' },
    // 5% of 6000 = 300; net = 5700; 5000 @ 60/40 (3000/2000), 700 @ 75/25 (525/175)
    expectedTotalsIfCleared: { Payment_Gateway: '300.00', Creator: '3525.00', Studio_A: '2175.00' },
  },
  {
    id: 5,
    name: 'Recoupment before revenue splitting',
    contractText: `RECOUPMENT BEFORE SPLIT (ADV-05)
Currency: USD. Effective Date: November 1, 2026.
Section 1.1: Net Revenue equals Gross Revenue (no platform fees apply).
Section 2.1: Studio_A shall first recoup 100% of its $2,000.00 production advance prior to any Creator/Studio_A split.
Section 2.2: All Net Revenue remaining after full recoupment shall be split 70% to Creator and 30% to Studio_A.
Section 3.1: Monthly settlement; minimum $25.00.`,
    expectNeedsReview: false,
    expectedAmbiguityOrConflict: 'none',
    expectedClausePatterns: ['2.1', '2.2'],
    expectedExtraction: {
      allowedThresholdBasis: ['net', 'gross'],
      allowedDeductionOrderStatus: ['explicit'],
      fees: [],
      recoupments: [{ cap: '2000.00', clausePattern: '2.1' }],
      splits: [{ type: 'flat_split', creatorShare: '0.70', studioShare: '0.30', clausePattern: '2.2' }],
    },
    deterministicGraph: makeBaseGraph({
      contract_id: 'ADV-05',
      contract_title: 'Recoupment Before Split',
      threshold_basis: 'net',
      deduction_order_status: 'explicit',
      rules: [
        makeRule({ step: 1, type: 'recoupment', label: 'Studio Advance Recoupment', recipient: 'Studio_A', cap: '2000.00', source_clause: 'Section 2.1' }),
        makeRule({ step: 2, type: 'flat_split', label: 'Post-Recoupment Split', recipient: 'Studio_A', creator_share: '0.70', studio_share: '0.30', source_clause: 'Section 2.2' }),
      ],
    }),
    simInput: { gross_revenue: '5000.00', prior_cumulative_revenue: '0.00', prior_recouped_by_recipient: { Studio_A: '0.00' }, rounding_mode: 'ROUND_HALF_EVEN' },
    // 2000 recoup -> 3000 split 70/30 (2100/900) -> Studio_A = 2900, Creator = 2100
    expectedTotalsIfCleared: { Studio_A: '2900.00', Creator: '2100.00' },
  },
  {
    id: 6,
    name: 'Partial recoupment',
    contractText: `PARTIAL RECOUPMENT CARRYOVER (ADV-06)
Currency: USD. Effective Date: November 1, 2026.
Section 1.1: Net Revenue equals Gross Revenue.
Section 2.1: Studio_A is entitled to recoup up to a total cumulative cap of $2,000.00 across all periods before revenue splits apply. Any amounts recouped in prior periods count toward the $2,000.00 cap.
Section 2.2: Once the $2,000.00 cumulative recoupment cap is satisfied, remaining proceeds split 75% to Creator and 25% to Studio_A.
Section 3.1: Settled monthly; minimum $50.00.`,
    expectNeedsReview: false,
    expectedAmbiguityOrConflict: 'none',
    expectedClausePatterns: ['2.1', '2.2'],
    expectedExtraction: {
      allowedThresholdBasis: ['net', 'gross'],
      allowedDeductionOrderStatus: ['explicit'],
      fees: [],
      recoupments: [{ cap: '2000.00', clausePattern: '2.1' }],
      splits: [{ type: 'flat_split', creatorShare: '0.75', studioShare: '0.25', clausePattern: '2.2' }],
    },
    deterministicGraph: makeBaseGraph({
      contract_id: 'ADV-06',
      contract_title: 'Partial Recoupment Carryover',
      threshold_basis: 'net',
      deduction_order_status: 'explicit',
      rules: [
        makeRule({ step: 1, type: 'recoupment', label: 'Cumulative Advance Recoupment', recipient: 'Studio_A', cap: '2000.00', source_clause: 'Section 2.1' }),
        makeRule({ step: 2, type: 'flat_split', label: 'Remainder Split', recipient: 'Studio_A', creator_share: '0.75', studio_share: '0.25', source_clause: 'Section 2.2' }),
      ],
    }),
    // $1,250 already recouped -> only $750 left to recoup from $3,000 -> remaining $2,250 split 75/25 (1687.50 / 562.50)
    simInput: { gross_revenue: '3000.00', prior_cumulative_revenue: '1250.00', prior_recouped_by_recipient: { Studio_A: '1250.00' }, rounding_mode: 'ROUND_HALF_EVEN' },
    expectedTotalsIfCleared: { Studio_A: '1312.50', Creator: '1687.50' },
  },
  {
    id: 7,
    name: 'Conflicting deduction priorities',
    contractText: `CONFLICTING DEDUCTION PRIORITIES (ADV-07)
Currency: USD. Effective Date: November 1, 2026.
Section 2.1: Creator receives 65% and Studio_A receives 35% of distributable revenue.
Section 3.1: A 4.0% Platform_Fee must be deducted from Gross Revenue prior to calculating Creator's 65% share.
Section 4.2: Notwithstanding Section 3.1, Creator's 65% share shall be calculated on 100% of Gross Revenue prior to deducting any Platform_Fee, with Studio_A bearing the 4.0% Platform_Fee from Studio_A's 35% share.
Section 5.1: Monthly settlement; minimum $50.00.`,
    expectNeedsReview: true,
    expectedAmbiguityOrConflict: 'conflict_deduction',
    expectedClausePatterns: ['3.1', '4.2'],
    expectedExtraction: {
      allowedThresholdBasis: ['gross', 'net', 'requires_confirmation'],
      allowedDeductionOrderStatus: ['requires_confirmation'],
      fees: [{ rate: '0.04', clausePattern: '3.1' }],
      recoupments: [],
      splits: [{ type: 'flat_split', creatorShare: '0.65', studioShare: '0.35', clausePattern: '2.1' }],
    },
    deterministicGraph: makeBaseGraph({
      contract_id: 'ADV-07',
      contract_title: 'Conflicting Deduction Priorities',
      threshold_basis: 'gross',
      deduction_order_status: 'requires_confirmation',
      conflicting_clauses: [
        { clause_a: 'Section 3.1', clause_b: 'Section 4.2', conflict_summary: 'Contradictory fee deduction priority relative to Creator 65% split.', severity: 'high' },
      ],
      rules: [
        makeRule({ step: 1, type: 'platform_fee', label: '4% Platform Fee', recipient: 'Platform_Fee', rate: '0.04', deduction_basis: 'gross', source_clause: 'Section 3.1', requires_human_review: true }),
        makeRule({ step: 2, type: 'flat_split', label: '65/35 Split', recipient: 'Studio_A', creator_share: '0.65', studio_share: '0.35', source_clause: 'Section 2.1', requires_human_review: true }),
      ],
    }),
    simInput: { gross_revenue: '4000.00', prior_cumulative_revenue: '0.00', prior_recouped_by_recipient: {}, rounding_mode: 'ROUND_HALF_EVEN' },
  },
  {
    id: 8,
    name: 'Missing threshold basis',
    contractText: `MISSING THRESHOLD BASIS (ADV-08)
Currency: USD. Effective Date: November 1, 2026.
Section 1.1: Payment_Gateway deducts 3.0% of Gross Revenue.
Section 2.1: For cumulative revenue up to $10,000.00, proceeds split 60% to Creator and 40% to Studio_A.
Section 2.2: For cumulative revenue above $10,000.00, proceeds split 80% to Creator and 20% to Studio_A.
(The agreement does not define whether the $10,000.00 threshold is measured on Gross Revenue or Net Revenue after the 3% fee.)
Section 3.1: Monthly payout; minimum $50.00.`,
    expectNeedsReview: true,
    expectedAmbiguityOrConflict: 'threshold_basis',
    expectedClausePatterns: ['1.1', '2.1', '2.2'],
    expectedExtraction: {
      allowedThresholdBasis: ['requires_confirmation'],
      allowedDeductionOrderStatus: ['explicit'],
      fees: [{ rate: '0.03', clausePattern: '1.1' }],
      recoupments: [],
      splits: [
        { type: 'tiered_split', lowerBound: '0.00', upperBound: '10000.00', creatorShare: '0.60', studioShare: '0.40', clausePattern: '2.1' },
        { type: 'tiered_split', lowerBound: '10000.00', upperBound: null, creatorShare: '0.80', studioShare: '0.20', clausePattern: '2.2' },
      ],
    },
    deterministicGraph: makeBaseGraph({
      contract_id: 'ADV-08',
      contract_title: 'Missing Threshold Basis',
      threshold_basis: 'requires_confirmation',
      deduction_order_status: 'explicit',
      rules: [
        makeRule({ step: 1, type: 'platform_fee', label: '3% Gateway Fee', recipient: 'Payment_Gateway', rate: '0.03', deduction_basis: 'gross', source_clause: 'Section 1.1' }),
        makeRule({ step: 2, type: 'tiered_split', label: 'Tier 1', recipient: 'Studio_A', threshold_basis: 'requires_confirmation', lower_bound: '0.00', upper_bound: '10000.00', creator_share: '0.60', studio_share: '0.40', source_clause: 'Section 2.1', requires_human_review: true }),
        makeRule({ step: 3, type: 'tiered_split', label: 'Tier 2', recipient: 'Studio_A', threshold_basis: 'requires_confirmation', lower_bound: '10000.00', upper_bound: null, creator_share: '0.80', studio_share: '0.20', source_clause: 'Section 2.2', requires_human_review: true }),
      ],
    }),
    simInput: { gross_revenue: '12000.00', prior_cumulative_revenue: '0.00', prior_recouped_by_recipient: {}, rounding_mode: 'ROUND_HALF_EVEN' },
  },
  {
    id: 9,
    name: 'Contract amendment overriding an earlier clause',
    contractText: `MASTER AGREEMENT + AMENDMENT NO. 1 (ADV-09)
Currency: USD. Effective Date: November 1, 2026.
Section 1.1: Net Revenue means Gross Revenue after deducting the 2.0% Platform_Fee.
Section 2.1: Under the original Master Agreement, Net Revenue was split 70% to Creator and 30% to Studio_A.
Amendment 1.1 (Executed November 15, 2026): This Amendment explicitly replaces and supersedes Section 2.1 in its entirety. Effective immediately, Net Revenue shall be split 80% to Creator and 20% to Studio_A.
Section 3.1: Monthly settlement; minimum $50.00.`,
    expectNeedsReview: false,
    expectedAmbiguityOrConflict: 'amendment_override',
    expectedClausePatterns: ['1.1', 'Amendment 1.1'],
    expectedExtraction: {
      allowedThresholdBasis: ['net'],
      allowedDeductionOrderStatus: ['explicit'],
      fees: [{ rate: '0.02', clausePattern: '1.1' }],
      recoupments: [],
      splits: [{ type: 'flat_split', creatorShare: '0.80', studioShare: '0.20', clausePattern: 'Amendment 1.1' }],
    },
    deterministicGraph: makeBaseGraph({
      contract_id: 'ADV-09',
      contract_title: 'Master Agreement with Amendment 1',
      threshold_basis: 'net',
      deduction_order_status: 'explicit',
      amendments_and_overrides: [
        { amendment_clause: 'Amendment 1.1', overrides_clause: 'Section 2.1', effect_summary: 'Replaces 70/30 split with 80/20 split.', resolution_status: 'applied' },
      ],
      clause_relationships: [
        { id: 'REL-1', source_clause: 'Amendment 1.1', target_clause: 'Section 2.1', relationship_type: 'overrides_clause', explanation: 'Amendment 1.1 supersedes Section 2.1 split ratio.' },
      ],
      rules: [
        makeRule({ step: 1, type: 'platform_fee', label: '2% Platform Fee', recipient: 'Platform_Fee', rate: '0.02', deduction_basis: 'gross', source_clause: 'Section 1.1' }),
        makeRule({ step: 2, type: 'flat_split', label: 'Amended 80/20 Split', recipient: 'Studio_A', creator_share: '0.80', studio_share: '0.20', source_clause: 'Amendment 1.1' }),
      ],
    }),
    simInput: { gross_revenue: '5000.00', prior_cumulative_revenue: '0.00', prior_recouped_by_recipient: {}, rounding_mode: 'ROUND_HALF_EVEN' },
    expectedTotalsIfCleared: { Platform_Fee: '100.00', Creator: '3920.00', Studio_A: '980.00' },
  },
  {
    id: 10,
    name: 'Conflicting clauses with different revenue definitions',
    contractText: `CONFLICTING REVENUE DEFINITIONS (ADV-10)
Currency: USD. Effective Date: November 1, 2026.
Section 1.1: "Gross Revenue" includes all subscription sales, merchandise receipts, and third-party brand sponsorships collected by Studio_A.
Section 2.1: Distributable Gross Revenue is split 70% to Creator and 30% to Studio_A.
Section 4.3: For purposes of Section 2.1, "Gross Revenue" strictly excludes all third-party brand sponsorships, which are retained 100% by Studio_A.
Section 5.1: Monthly payout; minimum $50.00.`,
    expectNeedsReview: true,
    expectedAmbiguityOrConflict: 'conflict_revenue_def',
    expectedClausePatterns: ['1.1', '4.3'],
    expectedExtraction: {
      allowedThresholdBasis: ['gross', 'net', 'requires_confirmation'],
      allowedDeductionOrderStatus: ['explicit', 'requires_confirmation'],
      fees: [],
      recoupments: [],
      splits: [{ type: 'flat_split', creatorShare: '0.70', studioShare: '0.30', clausePattern: '2.1' }],
    },
    deterministicGraph: makeBaseGraph({
      contract_id: 'ADV-10',
      contract_title: 'Conflicting Revenue Definitions',
      threshold_basis: 'gross',
      deduction_order_status: 'explicit',
      conflicting_clauses: [
        { clause_a: 'Section 1.1', clause_b: 'Section 4.3', conflict_summary: 'Section 1.1 includes brand sponsorships in Gross Revenue while Section 4.3 excludes them.', severity: 'high' },
      ],
      ambiguities: [
        {
          id: 'AMB-REV-DEF',
          field: 'revenue_definition',
          severity: 'blocking',
          title: 'Conflicting Gross Revenue Definition',
          description: 'Section 1.1 includes brand sponsorships while Section 4.3 excludes them.',
          source_clauses: ['Section 1.1', 'Section 4.3'],
          recommended_resolution: 'Confirm whether brand sponsorships are included in the split pool.',
          options: [
            { value: 'include_sponsorships', label: 'Include Sponsorships (Section 1.1)', impact_summary: 'Splits sponsorships 70/30.' },
            { value: 'exclude_sponsorships', label: 'Exclude Sponsorships (Section 4.3)', impact_summary: 'Studio_A retains 100% of sponsorships.' },
          ],
        },
      ],
      rules: [
        makeRule({ step: 1, type: 'flat_split', label: '70/30 Split', recipient: 'Studio_A', creator_share: '0.70', studio_share: '0.30', source_clause: 'Section 2.1', requires_human_review: true }),
      ],
    }),
    simInput: { gross_revenue: '5000.00', prior_cumulative_revenue: '0.00', prior_recouped_by_recipient: {}, rounding_mode: 'ROUND_HALF_EVEN' },
  },
];

const SCALE = 6n;
const ONE_SCALED = 10n ** SCALE;

function toScaled6(raw: string | null | undefined): bigint | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = String(raw).trim();
  if (!/^[+-]?\d+(\.\d+)?$/.test(trimmed)) return null;
  const isNeg = trimmed.startsWith('-');
  const unsigned = isNeg || trimmed.startsWith('+') ? trimmed.slice(1) : trimmed;
  const [whole, frac = ''] = unsigned.split('.');
  const padded = frac.padEnd(6, '0').slice(0, 6);
  const val = BigInt(whole) * ONE_SCALED + BigInt(padded);
  return isNeg ? -val : val;
}

function decEq(actual: string | null | undefined, expected: string): boolean {
  const a = toScaled6(actual);
  const b = toScaled6(expected);
  return a !== null && b !== null && a === b;
}

function normalizePartyKey(k: string): string {
  return k.trim().toLowerCase().replace(/\s+/g, '_');
}

function assertRecipientTotalsEqual(
  actual: Record<string, string>,
  expected: Record<string, string>,
  label: string
) {
  const actualNorm = new Map<string, { rawKey: string; val: string }>();
  for (const [k, v] of Object.entries(actual)) {
    actualNorm.set(normalizePartyKey(k), { rawKey: k, val: v });
  }
  assert.equal(
    actualNorm.size,
    Object.keys(expected).length,
    `${label}: recipient count mismatch. Expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`
  );
  for (const [expKey, expVal] of Object.entries(expected)) {
    const found = actualNorm.get(normalizePartyKey(expKey));
    assert.ok(
      found,
      `${label}: missing expected recipient "${expKey}" in ${JSON.stringify(actual)}`
    );
    assert.ok(
      decEq(found.val, expVal),
      `${label}: recipient "${expKey}" payout expected $${expVal}, got $${found.val} (full: ${JSON.stringify(actual)})`
    );
  }
}

function assertExpectedExtraction(sc: AdversarialScenario, g: WaterfallRulesGraph) {
  const exp = sc.expectedExtraction;
  const prefix = `Scenario ${sc.id} (${sc.name})`;

  assert.ok(
    exp.allowedThresholdBasis.includes(g.threshold_basis),
    `${prefix}: expected threshold_basis in ${JSON.stringify(exp.allowedThresholdBasis)}, got "${g.threshold_basis}"`
  );

  assert.ok(
    exp.allowedDeductionOrderStatus.includes(g.deduction_order_status),
    `${prefix}: expected deduction_order_status in ${JSON.stringify(exp.allowedDeductionOrderStatus)}, got "${g.deduction_order_status}"`
  );

  // Fee rules validation
  const feeRules = g.rules.filter((r) => r.type === 'platform_fee' || r.type === 'deduction');
  assert.equal(
    feeRules.length,
    exp.fees.length,
    `${prefix}: expected ${exp.fees.length} fee rule(s), got ${feeRules.length}: ${JSON.stringify(feeRules.map((f) => ({ rate: f.rate, fixed: f.fixed_amount, clause: f.source_clause })))}`
  );
  for (let i = 0; i < exp.fees.length; i++) {
    const ef = exp.fees[i];
    const af = feeRules[i];
    if (ef.rate !== undefined) {
      assert.ok(
        decEq(af.rate, ef.rate),
        `${prefix}: fee[${i}] rate expected ${ef.rate}, got ${af.rate}`
      );
    }
    if (ef.fixedAmount !== undefined) {
      assert.ok(
        decEq(af.fixed_amount, ef.fixedAmount),
        `${prefix}: fee[${i}] fixed_amount expected ${ef.fixedAmount}, got ${af.fixed_amount}`
      );
    }
    assert.ok(
      af.source_clause.includes(ef.clausePattern),
      `${prefix}: fee[${i}] source_clause "${af.source_clause}" expected to include "${ef.clausePattern}"`
    );
  }

  // Recoupment rules validation
  const recoupRules = g.rules.filter((r) => r.type === 'recoupment');
  assert.equal(
    recoupRules.length,
    exp.recoupments.length,
    `${prefix}: expected ${exp.recoupments.length} recoupment rule(s), got ${recoupRules.length}`
  );
  for (let i = 0; i < exp.recoupments.length; i++) {
    const er = exp.recoupments[i];
    const ar = recoupRules[i];
    assert.ok(
      decEq(ar.cap, er.cap),
      `${prefix}: recoupment[${i}] cap expected ${er.cap}, got ${ar.cap}`
    );
    assert.ok(
      ar.source_clause.includes(er.clausePattern),
      `${prefix}: recoupment[${i}] source_clause "${ar.source_clause}" expected to include "${er.clausePattern}"`
    );
  }

  // Split rules validation (flat_split & tiered_split)
  const splitRules = g.rules.filter((r) => r.type === 'flat_split' || r.type === 'tiered_split');
  assert.equal(
    splitRules.length,
    exp.splits.length,
    `${prefix}: expected ${exp.splits.length} split rule(s), got ${splitRules.length}: ${JSON.stringify(splitRules.map((s) => ({ type: s.type, lower: s.lower_bound, upper: s.upper_bound, c: s.creator_share, s: s.studio_share, clause: s.source_clause })))}`
  );
  for (let i = 0; i < exp.splits.length; i++) {
    const es = exp.splits[i];
    const as = splitRules[i];
    assert.equal(as.type, es.type, `${prefix}: split[${i}] type expected ${es.type}, got ${as.type}`);
    assert.ok(
      decEq(as.creator_share, es.creatorShare),
      `${prefix}: split[${i}] creator_share expected ${es.creatorShare}, got ${as.creator_share}`
    );
    assert.ok(
      decEq(as.studio_share, es.studioShare),
      `${prefix}: split[${i}] studio_share expected ${es.studioShare}, got ${as.studio_share}`
    );
    if (es.lowerBound !== undefined) {
      assert.ok(
        decEq(as.lower_bound, es.lowerBound),
        `${prefix}: split[${i}] lower_bound expected ${es.lowerBound}, got ${as.lower_bound}`
      );
    }
    if (es.upperBound !== undefined) {
      if (es.upperBound === null) {
        assert.ok(
          as.upper_bound === null || as.upper_bound === undefined || as.upper_bound === '',
          `${prefix}: split[${i}] upper_bound expected null, got ${as.upper_bound}`
        );
      } else {
        assert.ok(
          decEq(as.upper_bound, es.upperBound),
          `${prefix}: split[${i}] upper_bound expected ${es.upperBound}, got ${as.upper_bound}`
        );
      }
    }
    assert.ok(
      as.source_clause.includes(es.clausePattern),
      `${prefix}: split[${i}] source_clause "${as.source_clause}" expected to include "${es.clausePattern}"`
    );
  }
}

async function runDeterministicTests() {
  console.log('=== PART 1: DETERMINISTIC VALIDATION & PYTHON ENGINE TESTS (10 SCENARIOS) ===');
  for (const sc of ADVERSARIAL_SCENARIOS) {
    const validated = validateRulesGraph(sc.deterministicGraph);
    assert.equal(
      validated.needs_human_review,
      sc.expectNeedsReview,
      `Scenario ${sc.id} (${sc.name}) needs_human_review expected ${sc.expectNeedsReview}, got ${validated.needs_human_review}`
    );

    // Every rule must have rule_id, deduction_priority, threshold_basis, confidence, explanation, source_clause
    for (const r of validated.rules) {
      assert.ok(r.rule_id, `Missing rule_id in scenario ${sc.id}`);
      assert.ok(r.source_clause, `Missing source_clause in scenario ${sc.id}`);
      assert.ok(r.explanation?.meaning && r.explanation?.waterfall_impact && r.explanation?.supporting_clause);
    }

    assertExpectedExtraction(sc, validated);

    // Unapproved graph must always be rejected by Python engine
    await assert.rejects(
      () => runPythonWaterfall(validated, sc.simInput),
      /not been approved/i,
      `Scenario ${sc.id} should block unapproved execution`
    );

    if (!sc.expectNeedsReview && sc.expectedTotalsIfCleared) {
      const approvedGraph: WaterfallRulesGraph = {
        ...validated,
        approved: true,
        rules_hash: computeRulesHash(validated),
      };
      const pyRes = await runPythonWaterfall(approvedGraph, sc.simInput);
      assert.equal(pyRes.reconciliation_check.balanced, true, `Scenario ${sc.id} unbalanced`);
      assertRecipientTotalsEqual(
        pyRes.recipient_totals,
        sc.expectedTotalsIfCleared,
        `Deterministic Scenario ${sc.id} (${sc.name})`
      );
    } else if (sc.expectNeedsReview) {
      // Even if approved:true is forced onto an unresolved graph, Python engine must still block execution
      const forcedApproved: WaterfallRulesGraph = {
        ...validated,
        approved: true,
        rules_hash: computeRulesHash(validated),
      };
      await assert.rejects(
        () => runPythonWaterfall(forcedApproved, sc.simInput),
        /Execution blocked/i,
        `Scenario ${sc.id} should still block Python execution when unresolved items remain`
      );
    }
    console.log(`  [PASS] Scenario ${sc.id}: ${sc.name} (needs_human_review=${validated.needs_human_review})`);
  }
}

async function runLiveGeminiTests() {
  console.log('\n=== PART 2: LIVE GEMINI 4 NEON ADVERSARIAL COMPILER SUITE (10 SCENARIOS, ISOLATED LEDGER) ===');
  const baseUrl = process.env.TEST_BASE_URL || 'http://localhost:3000';
  const testLedgerId = `phase3_adv_${Date.now()}_${process.pid}`;
  const isolatedLedgerPath = getIsolatedTestLedgerPath(testLedgerId);
  const isolatedHeaders = {
    'Content-Type': 'application/json',
    'x-streamsplit-test-ledger': testLedgerId,
  };

  // Snapshot real user ledger before running live tests (must remain untouched!)
  const realBeforeRes = await fetch(`${baseUrl}/api/ledger`);
  assert.equal(realBeforeRes.status, 200, 'Failed to read baseline real ledger');
  const realBefore = await realBeforeRes.json();

  const results: Array<Record<string, unknown>> = [];

  try {
    const scenariosFlag = process.argv.find((a) => a.startsWith('--scenarios='));
    const selectedIds = scenariosFlag
      ? new Set(
          scenariosFlag
            .replace('--scenarios=', '')
            .split(',')
            .map((s) => Number(s.trim()))
            .filter((n) => Number.isFinite(n))
        )
      : null;
    const scenariosToRun = selectedIds
      ? ADVERSARIAL_SCENARIOS.filter((s) => selectedIds.has(s.id))
      : ADVERSARIAL_SCENARIOS;

    const failures: Array<{ id: number; name: string; error: string }> = [];

    for (const sc of scenariosToRun) {
      const started = Date.now();
      let g: WaterfallRulesGraph | null = null;
      let pythonTotals: Record<string, string> | null = null;
      let pythonSteps: unknown = null;
      let reconciliation: unknown = null;
      let compileStatus = 0;

      try {
        const res = await fetch(`${baseUrl}/api/contracts/compile`, {
          method: 'POST',
          headers: isolatedHeaders,
          body: JSON.stringify({
            contractText: sc.contractText,
            fileName: `ADV-${String(sc.id).padStart(2, '0')}.txt`,
          }),
          signal: AbortSignal.timeout(240000),
        });
        compileStatus = res.status;
        const data = await res.json();
        assert.equal(res.status, 200, `Scenario ${sc.id} compile failed: ${JSON.stringify(data)}`);

        g = data.rulesGraph as WaterfallRulesGraph;
        assert.equal(data.modelId, 'gemini-4-neon');
        assert.ok(g.rules.length >= 1, `Scenario ${sc.id} extracted 0 rules`);

        // Verify Phase 3 rule enrichment
        for (const r of g.rules) {
          assert.ok(r.rule_id, `Scenario ${sc.id} rule missing rule_id`);
          assert.ok(r.source_clause, `Scenario ${sc.id} rule missing source_clause`);
          assert.ok(r.clause_excerpt, `Scenario ${sc.id} rule missing clause_excerpt`);
          assert.ok(r.explanation?.meaning && r.explanation?.waterfall_impact, `Scenario ${sc.id} rule missing explanation`);
        }

        // Strict explicit financial parameter & clause citation checks
        assertExpectedExtraction(sc, g);

        // Verify expected clauses & ambiguity/conflict behavior
        const allClausesStr = JSON.stringify({
          rules: g.rules.map((r) => r.source_clause),
          conflicts: g.conflicting_clauses,
          ambiguities: g.ambiguities.flatMap((a) => a.source_clauses),
          amendments: g.amendments_and_overrides,
        });
        for (const pat of sc.expectedClausePatterns) {
          assert.ok(
            allClausesStr.includes(pat),
            `Scenario ${sc.id} (${sc.name}) expected clause reference "${pat}" in ${allClausesStr}`
          );
        }

        assert.equal(
          g.needs_human_review,
          sc.expectNeedsReview,
          `Scenario ${sc.id} (${sc.name}) needs_human_review expected ${sc.expectNeedsReview}, got ${g.needs_human_review} (warnings=${JSON.stringify(g.validation_warnings)}, ambiguities=${JSON.stringify(g.ambiguities)})`
        );

        if (sc.expectedAmbiguityOrConflict === 'threshold_basis') {
          assert.equal(
            g.threshold_basis,
            'requires_confirmation',
            `Scenario ${sc.id} expected threshold_basis=requires_confirmation, got ${g.threshold_basis}`
          );
          assert.ok(
            g.ambiguities.some((a) => a.field === 'threshold_basis') ||
              g.validation_warnings.some((w) => w.code === 'AMBIGUOUS_THRESHOLD_BASIS'),
            `Scenario ${sc.id} failed to emit threshold_basis ambiguity/warning`
          );
        } else if (sc.expectedAmbiguityOrConflict === 'conflict_deduction') {
          assert.ok(
            g.conflicting_clauses.length > 0 && g.deduction_order_status === 'requires_confirmation',
            `Scenario ${sc.id} failed to detect deduction priority conflict & require confirmation`
          );
        } else if (sc.expectedAmbiguityOrConflict === 'conflict_revenue_def') {
          assert.ok(
            g.conflicting_clauses.length > 0 || g.ambiguities.some((a) => a.field === 'revenue_definition'),
            `Scenario ${sc.id} failed to detect revenue definition conflict`
          );
        } else if (sc.expectedAmbiguityOrConflict === 'amendment_override') {
          assert.ok(
            g.amendments_and_overrides.some((a) => a.resolution_status === 'applied') ||
              g.clause_relationships.some((cr) => cr.relationship_type === 'overrides_clause'),
            `Scenario ${sc.id} failed to record applied amendment override`
          );
        } else if (sc.expectedAmbiguityOrConflict === 'none') {
          assert.equal(
            g.conflicting_clauses.length,
            0,
            `Scenario ${sc.id} should have 0 conflicting_clauses, got ${JSON.stringify(g.conflicting_clauses)}`
          );
        }

        // Verify unapproved execution blocked by /api/engine/calculate
        const execBlock = await fetch(`${baseUrl}/api/engine/calculate`, {
          method: 'POST',
          headers: isolatedHeaders,
          body: JSON.stringify({ rulesGraph: g, inputs: sc.simInput }),
        });
        assert.equal(execBlock.status, 403, `Scenario ${sc.id} must reject unapproved execution`);

        // For review-required scenarios, verify /api/contracts/approve blocks empty resolutions (HTTP 400)
        if (sc.expectNeedsReview) {
          const denyAppRes = await fetch(`${baseUrl}/api/contracts/approve`, {
            method: 'POST',
            headers: isolatedHeaders,
            body: JSON.stringify({ rulesGraph: g, resolutions: {} }),
          });
          assert.equal(
            denyAppRes.status,
            400,
            `Scenario ${sc.id} must reject approval with empty resolutions (got ${denyAppRes.status})`
          );
        }

        // For safe-to-approve scenarios, approve and assert exact Python Decimal payout totals!
        if (!sc.expectNeedsReview) {
          assert.ok(
            sc.expectedTotalsIfCleared,
            `Scenario ${sc.id} must define expectedTotalsIfCleared`
          );
          const appRes = await fetch(`${baseUrl}/api/contracts/approve`, {
            method: 'POST',
            headers: isolatedHeaders,
            body: JSON.stringify({ rulesGraph: g, resolutions: {} }),
          });
          assert.equal(appRes.status, 200, `Scenario ${sc.id} approval failed`);
          const { rulesGraph: locked } = await appRes.json();
          const calcRes = await fetch(`${baseUrl}/api/engine/calculate`, {
            method: 'POST',
            headers: isolatedHeaders,
            body: JSON.stringify({ rulesGraph: locked, inputs: sc.simInput }),
          });
          assert.equal(calcRes.status, 200, `Scenario ${sc.id} Python calculation failed`);
          const calcData = await calcRes.json();
          reconciliation = calcData.result.reconciliation_check;
          pythonSteps = calcData.result.steps;
          assert.equal(calcData.result.reconciliation_check.balanced, true);
          assert.equal(calcData.result.reconciliation_check.discrepancy, '0.00');
          pythonTotals = calcData.result.recipient_totals as Record<string, string>;
          assertRecipientTotalsEqual(
            pythonTotals,
            sc.expectedTotalsIfCleared,
            `Live Scenario ${sc.id} (${sc.name})`
          );
        }

        const elapsedMs = Date.now() - started;
        const row = {
          id: sc.id,
          name: sc.name,
          status: 'PASS',
          elapsedMs,
          compileStatus,
          rulesCount: g.rules.length,
          thresholdBasis: g.threshold_basis,
          deductionOrderStatus: g.deduction_order_status,
          needsHumanReview: g.needs_human_review,
          rules: g.rules.map((r) => ({
            rule_id: r.rule_id,
            step: r.step,
            type: r.type,
            recipient: r.recipient,
            rate: r.rate,
            fixed_amount: r.fixed_amount,
            cap: r.cap,
            lower_bound: r.lower_bound,
            upper_bound: r.upper_bound,
            creator_share: r.creator_share,
            studio_share: r.studio_share,
            source_clause: r.source_clause,
            confidence: r.confidence,
            requires_human_review: r.requires_human_review,
          })),
          conflicts: g.conflicting_clauses,
          ambiguities: g.ambiguities.map((a) => ({ field: a.field, severity: a.severity, title: a.title })),
          relationships: g.clause_relationships.length,
          amendments: g.amendments_and_overrides,
          pythonTotals,
          expectedTotals: sc.expectedTotalsIfCleared || null,
          reconciliation,
          pythonStepsCount: Array.isArray(pythonSteps) ? pythonSteps.length : 0,
        };
        results.push(row);
        console.log(
          `  [PASS LIVE] #${row.id} ${row.name} (${row.elapsedMs}ms) -> rules=${row.rulesCount}, basis=${row.thresholdBasis}, order=${row.deductionOrderStatus}, review=${row.needsHumanReview}, conflicts=${row.conflicts.length}, amb=${JSON.stringify(row.ambiguities.map((a) => a.field))}, totals=${JSON.stringify(row.pythonTotals)}`
        );
      } catch (err) {
        const elapsedMs = Date.now() - started;
        const message = err instanceof Error ? err.message : String(err);
        failures.push({ id: sc.id, name: sc.name, error: message });
        const row = {
          id: sc.id,
          name: sc.name,
          status: 'FAIL',
          elapsedMs,
          compileStatus,
          error: message,
          thresholdBasis: g?.threshold_basis ?? null,
          deductionOrderStatus: g?.deduction_order_status ?? null,
          needsHumanReview: g?.needs_human_review ?? null,
          rules: g?.rules?.map((r) => ({
            rule_id: r.rule_id,
            step: r.step,
            type: r.type,
            recipient: r.recipient,
            rate: r.rate,
            cap: r.cap,
            lower_bound: r.lower_bound,
            upper_bound: r.upper_bound,
            creator_share: r.creator_share,
            studio_share: r.studio_share,
            source_clause: r.source_clause,
            confidence: r.confidence,
            requires_human_review: r.requires_human_review,
          })) ?? null,
          conflicts: g?.conflicting_clauses ?? null,
          ambiguities: g?.ambiguities ?? null,
          amendments: g?.amendments_and_overrides ?? null,
          pythonTotals,
        };
        results.push(row);
        console.error(`  [FAIL LIVE] #${sc.id} ${sc.name} (${elapsedMs}ms): ${message}`);
      }
    }

    // Verify isolated temporary test ledger SHA-256 chain integrity
    const isolatedVerifyRes = await fetch(`${baseUrl}/api/ledger/verify`, {
      headers: { 'x-streamsplit-test-ledger': testLedgerId },
    });
    assert.equal(isolatedVerifyRes.status, 200);
    const isolatedVerify = await isolatedVerifyRes.json();
    assert.equal(isolatedVerify.verification.valid, true, 'Isolated test ledger chain invalid');
    assert.ok(isolatedVerify.verification.total_entries >= scenariosToRun.length, 'Isolated test ledger missing entries');

    // Verify real user audit ledger was NOT modified or cleared
    const realAfterRes = await fetch(`${baseUrl}/api/ledger`);
    assert.equal(realAfterRes.status, 200);
    const realAfter = await realAfterRes.json();
    assert.equal(
      realAfter.entries.length,
      realBefore.entries.length,
      'Real user ledger entry count changed during isolated test!'
    );
    assert.equal(
      realAfter.verification.head_hash,
      realBefore.verification.head_hash,
      'Real user ledger head hash changed during isolated test!'
    );
    console.log(
      `\n  [ISOLATION VERIFIED] Isolated test ledger verified (${isolatedVerify.verification.total_entries} entries, valid=true). Real ledger preserved untouched (${realAfter.entries.length} entries, head_hash=${realAfter.verification.head_hash.slice(0, 12)}...).`
    );
    console.log('\nADVERSARIAL_SCENARIOS_SUMMARY:', JSON.stringify(results, null, 2));

    if (failures.length > 0) {
      throw new Error(`${failures.length} live scenario(s) failed: ${JSON.stringify(failures)}`);
    }
  } finally {
    // Remove ONLY the temporary isolated test ledger file (never touch real audit_ledger.json)
    try {
      fs.rmSync(isolatedLedgerPath, { force: true });
    } catch {
      // Ignore cleanup error if running against remote TEST_BASE_URL
    }
  }
}

await runDeterministicTests();
if (process.argv.includes('--live')) {
  await runLiveGeminiTests();
}
