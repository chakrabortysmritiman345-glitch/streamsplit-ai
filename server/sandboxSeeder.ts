import { EXAMPLE_CONTRACTS } from './examples.ts';
import { runPythonWaterfall } from './pythonRunner.ts';
import { computeRulesHash, validateRulesGraph } from './ruleValidator.ts';
import { appendLedgerEntry } from './ledgerStore.ts';
import { appendOrgActivity } from './authService.ts';
import { generateId, transactProductDb } from './productStore.ts';
import type {
  ContractRecord,
  OrgRole,
  PersistedCalculationRecord,
  WaterfallRulesGraph,
} from '../src/types/streamsplit.ts';

/**
 * Seeds isolated Pilot Sandbox sample contracts and deterministic Python Decimal calculations
 * strictly for organisations flagged with is_sandbox = true.
 */
export async function seedSandboxContractsForOrg(params: {
  orgId: string;
  actorUserId: string;
  actorEmail: string;
  actorRole: OrgRole;
}): Promise<{ contractsCreated: number; calculationsCreated: number }> {
  const saasExample = EXAMPLE_CONTRACTS[1]; // SS-SAAS-002 (explicit net basis)
  const creatorExample = EXAMPLE_CONTRACTS[0]; // SS-CREATOR-001 (ambiguous basis -> NEEDS_REVIEW)

  // Version 1 of SaaS Agreement (5% platform fee, $4,000 recoupment, 65/35 -> 75/25)
  const saasV1Raw: WaterfallRulesGraph = {
    contract_id: 'SS-SAAS-002',
    contract_title: saasExample.title,
    contract_type: 'saas_partnership',
    currency: 'USD',
    effective_date: '2026-10-01',
    termination_conditions: ['30-day written notice after initial 12-month term.'],
    revenue_definition: {
      gross_definition: 'Total invoiced and collected enterprise subscription fees from Referred Customers.',
      net_definition: 'Gross Billings minus the 5.0% Cloud Infrastructure & Billing Fee.',
      exclusions: ['Sales tax', 'VAT'],
      refunds_chargebacks_policy: 'Refunds offset gross billings in the period settled.',
      source_clause: 'Section 1.1–1.2',
    },
    threshold_basis: 'net',
    deduction_order_status: 'explicit',
    platform_fees: [
      {
        name: 'Cloud Infrastructure & Billing Fee',
        rate: '0.05',
        fixed_amount: null,
        deduction_priority: 1,
        deduction_basis: 'gross',
        source_clause: 'Section 2.1',
      },
    ],
    minimum_guarantees: [],
    amendments_and_overrides: [],
    clause_relationships: [
      {
        id: 'REL-01',
        source_clause: 'Section 1.2',
        target_clause: 'Section 2.3',
        relationship_type: 'defines_term_for',
        explanation: 'Defines Net Revenue after 5% fee as threshold basis for ARR tiers.',
      },
    ],
    rules: [
      {
        rule_id: 'RULE-01',
        step: 1,
        type: 'platform_fee',
        label: 'Cloud Infrastructure & Billing Fee (5%)',
        recipient: 'Platform_Fee',
        deduction_priority: 1,
        threshold_basis: 'gross',
        rate: '0.05',
        fixed_amount: null,
        deduction_basis: 'gross',
        cap: null,
        lower_bound: null,
        upper_bound: null,
        creator_share: null,
        studio_share: null,
        deduction_condition: null,
        payment_condition: null,
        source_clause: 'Section 2.1',
        clause_excerpt: 'Meridian Cloud Inc. retains 5.0% of Gross Billings.',
        confidence: 'high',
        requires_human_review: false,
        explanation: {
          meaning: 'Deducts 5% platform infrastructure fee off the top.',
          waterfall_impact: 'Reduces Gross Billings before recoupment and ARR splits.',
          supporting_clause: 'Section 2.1',
          uncertainty: null,
        },
      },
      {
        rule_id: 'RULE-02',
        step: 2,
        type: 'recoupment',
        label: 'Partner Enablement Recoupment ($4,000 Cap)',
        recipient: 'Studio_A',
        deduction_priority: 2,
        threshold_basis: 'not_applicable',
        rate: null,
        fixed_amount: null,
        deduction_basis: 'remaining_pool',
        cap: '4000.00',
        lower_bound: null,
        upper_bound: null,
        creator_share: null,
        studio_share: null,
        deduction_condition: null,
        payment_condition: null,
        source_clause: 'Section 2.2',
        clause_excerpt: 'Studio_A shall recoup 100% up to a strict cap of $4,000.00 USD.',
        confidence: 'high',
        requires_human_review: false,
        explanation: {
          meaning: 'Directs remaining pool to Studio_A until $4,000.00 is recouped.',
          waterfall_impact: 'Delays split distributions until onboarding cap is satisfied.',
          supporting_clause: 'Section 2.2',
          uncertainty: null,
        },
      },
      {
        rule_id: 'RULE-03',
        step: 3,
        type: 'tiered_split',
        label: 'Tier I Split ($0 - $10,000 Net: 65/35)',
        recipient: 'Studio_A',
        deduction_priority: 3,
        threshold_basis: 'net',
        rate: null,
        fixed_amount: null,
        deduction_basis: null,
        cap: null,
        lower_bound: '0.00',
        upper_bound: '10000.00',
        creator_share: '0.65',
        studio_share: '0.35',
        deduction_condition: null,
        payment_condition: null,
        source_clause: 'Section 2.3',
        clause_excerpt: 'First $10,000.00 of Net Revenue split 65% Creator / 35% Studio_A.',
        confidence: 'high',
        requires_human_review: false,
        explanation: {
          meaning: 'Allocates 65% ISV / Creator and 35% Channel Partner up to $10k net.',
          waterfall_impact: 'Applies to marginal cumulative Net Revenue up to $10,000.',
          supporting_clause: 'Section 2.3',
          uncertainty: null,
        },
      },
      {
        rule_id: 'RULE-04',
        step: 4,
        type: 'tiered_split',
        label: 'Tier II Split (Above $10,000 Net: 75/25)',
        recipient: 'Studio_A',
        deduction_priority: 4,
        threshold_basis: 'net',
        rate: null,
        fixed_amount: null,
        deduction_basis: null,
        cap: null,
        lower_bound: '10000.00',
        upper_bound: null,
        creator_share: '0.75',
        studio_share: '0.25',
        deduction_condition: null,
        payment_condition: null,
        source_clause: 'Section 2.4',
        clause_excerpt: 'Net Revenue above $10,000.00 split 75% Creator / 25% Studio_A.',
        confidence: 'high',
        requires_human_review: false,
        explanation: {
          meaning: 'Escalates Creator/ISV share to 75% above $10k cumulative Net Revenue.',
          waterfall_impact: 'Increases ISV retention at higher ARR volume.',
          supporting_clause: 'Section 2.4',
          uncertainty: null,
        },
      },
    ],
    payment_conditions: [
      {
        condition: 'Net 30 quarterly settlement',
        minimum_payout: '100.00',
        schedule: 'Monthly',
        source_clause: 'Section 3.1',
      },
    ],
    conflicting_clauses: [],
    ambiguities: [],
    validation_warnings: [],
    needs_human_review: false,
    summary_explanation:
      '5% cloud platform fee deducted first, followed by $4,000 Studio_A recoupment, then 65/35 and 75/25 tiered splits on Net Revenue.',
    approved: false,
  };

  const validatedSaasV1 = validateRulesGraph(saasV1Raw);

  // Version 2 Amendment (reduces cloud fee from 5% to 4% effective Nov 2026)
  const saasV2Raw: WaterfallRulesGraph = {
    ...validatedSaasV1,
    effective_date: '2026-11-01',
    platform_fees: [
      {
        ...validatedSaasV1.platform_fees[0],
        rate: '0.04',
        source_clause: 'Amendment 1.1',
      },
    ],
    amendments_and_overrides: [
      {
        amendment_clause: 'Amendment 1.1',
        overrides_clause: 'Section 2.1',
        effect_summary: 'Reduces Cloud Infrastructure & Billing Fee from 5.0% to 4.0%.',
        resolution_status: 'applied',
      },
    ],
    rules: validatedSaasV1.rules.map((r) =>
      r.rule_id === 'RULE-01'
        ? {
            ...r,
            label: 'Cloud Infrastructure & Billing Fee (4% Amended)',
            rate: '0.04',
            source_clause: 'Amendment 1.1',
            clause_excerpt: 'Amendment 1.1 reduces Cloud Infrastructure Fee from 5.0% to 4.0%.',
          }
        : r
    ),
    summary_explanation:
      'Amended 4% cloud platform fee (Amendment 1.1), $4,000 Studio_A recoupment, and 65/35 -> 75/25 Net Revenue splits.',
  };

  const validatedSaasV2 = validateRulesGraph(saasV2Raw);
  const saasApprovedGraph: WaterfallRulesGraph = {
    ...validatedSaasV2,
    approved: true,
    approved_at: new Date().toISOString(),
    approved_by: `${params.actorEmail} (Pilot Sandbox Review)`,
    rules_hash: computeRulesHash(validatedSaasV2),
  };

  // Run genuine Python Decimal calculation on the approved v2 graph!
  const calcResult = await runPythonWaterfall(saasApprovedGraph, saasExample.default_simulation);
  const saasContractId = generateId('CTR');
  const nowIso = new Date().toISOString();

  const saasLedgerEntry = appendLedgerEntry({
    event_type: 'PAYOUT_CALCULATED',
    contract_id: saasApprovedGraph.contract_id,
    actor: `Python Decimal (${calcResult.engine_metadata.python_version})`,
    summary: `[Sandbox] Calculated ${calcResult.currency} ${calcResult.gross_revenue} gross waterfall`,
    snapshot: {
      contract_id: saasApprovedGraph.contract_id,
      rules_hash: calcResult.engine_metadata.rules_hash,
      inputs: saasExample.default_simulation,
      recipient_totals: calcResult.recipient_totals,
      reconciliation_check: calcResult.reconciliation_check,
    },
  });

  const saasRecord: ContractRecord = {
    id: saasContractId,
    org_id: params.orgId,
    contract_code: 'SS-SAAS-002',
    title: saasExample.title,
    counterparty: 'Apex Enterprise Partners (Studio_A)',
    contract_type: 'saas_partnership',
    currency: 'USD',
    status: 'PROCESSED',
    created_by: params.actorUserId,
    created_by_email: params.actorEmail,
    created_at: nowIso,
    updated_at: nowIso,
    submitted_for_review_at: nowIso,
    submitted_by: params.actorEmail,
    approved_at: nowIso,
    approved_by: params.actorEmail,
    rejected_at: null,
    rejected_by: null,
    rejection_reason: null,
    last_error: null,
    current_version_number: 2,
    versions: [
      {
        version_number: 1,
        created_at: nowIso,
        created_by: params.actorUserId,
        created_by_email: params.actorEmail,
        change_summary: 'Initial master reseller agreement',
        is_amendment: false,
        original_file_name: 'SS-SAAS-002-v1.txt',
        original_text: saasExample.text,
        has_pdf_attachment: false,
        pdf_sha256: null,
        status: 'APPROVED',
        rules_graph: {
          ...validatedSaasV1,
          approved: true,
          rules_hash: computeRulesHash(validatedSaasV1),
        },
        rules_hash: computeRulesHash(validatedSaasV1),
        compile_error: null,
        telemetry: null,
      },
      {
        version_number: 2,
        created_at: nowIso,
        created_by: params.actorUserId,
        created_by_email: params.actorEmail,
        change_summary: 'Amendment 1.1: Cloud Infrastructure Fee reduced from 5.0% to 4.0%',
        is_amendment: true,
        original_file_name: 'SS-SAAS-002-v2-Amendment.txt',
        original_text: `${saasExample.text}\n\nAmendment 1.1 (Effective November 1, 2026): Section 2.1 is amended to reduce the Cloud Infrastructure & Billing Fee from 5.0% to 4.0% of Gross Billings.`,
        has_pdf_attachment: false,
        pdf_sha256: null,
        status: 'PROCESSED',
        rules_graph: saasApprovedGraph,
        rules_hash: saasApprovedGraph.rules_hash || null,
        compile_error: null,
        telemetry: null,
      },
    ],
  };

  // Second sandbox contract in NEEDS_REVIEW state (Creator-Studio with gross vs net ambiguity)
  const creatorNeedsReviewRaw: WaterfallRulesGraph = validateRulesGraph({
    contract_id: 'SS-CREATOR-001',
    contract_title: creatorExample.title,
    contract_type: 'creator_studio',
    currency: 'USD',
    effective_date: '2026-11-01',
    termination_conditions: [],
    revenue_definition: {
      gross_definition: 'All cash receipts collected from digital subscriptions, storefront, and licensing.',
      net_definition: 'Gross Revenue minus 3.0% Payment Processing Fee.',
      exclusions: ['Sales tax'],
      refunds_chargebacks_policy: 'Deducted before settlement.',
      source_clause: 'Section 1.1–1.2',
    },
    threshold_basis: 'requires_confirmation',
    deduction_order_status: 'explicit',
    platform_fees: [
      {
        name: 'Payment Processing Fee',
        rate: '0.03',
        fixed_amount: null,
        deduction_priority: 1,
        deduction_basis: 'gross',
        source_clause: 'Section 1.2',
      },
    ],
    minimum_guarantees: [],
    amendments_and_overrides: [],
    clause_relationships: [
      {
        id: 'REL-CR-1',
        source_clause: 'Section 1.2',
        target_clause: 'Section 2.2',
        relationship_type: 'modifies_threshold_for',
        explanation: '3% fee creates divergence between Gross vs. Net $5,000 tier threshold.',
      },
    ],
    rules: [
      {
        rule_id: 'RULE-01',
        step: 1,
        type: 'platform_fee',
        label: 'Stripe Payment Processing Fee (3%)',
        recipient: 'Payment_Gateway',
        deduction_priority: 1,
        threshold_basis: 'gross',
        rate: '0.03',
        fixed_amount: null,
        deduction_basis: 'gross',
        cap: null,
        lower_bound: null,
        upper_bound: null,
        creator_share: null,
        studio_share: null,
        deduction_condition: null,
        payment_condition: null,
        source_clause: 'Section 1.2',
        clause_excerpt: '3.0% of Gross Revenue retained by Payment_Gateway.',
        confidence: 'high',
        requires_human_review: false,
        explanation: {
          meaning: 'Deducts 3% gateway fee prior to studio settlement.',
          waterfall_impact: 'Reduces Gross Revenue before recoupment.',
          supporting_clause: 'Section 1.2',
          uncertainty: null,
        },
      },
      {
        rule_id: 'RULE-02',
        step: 2,
        type: 'recoupment',
        label: 'Production Advance Recoupment ($1,500 Cap)',
        recipient: 'Studio_A',
        deduction_priority: 2,
        threshold_basis: 'not_applicable',
        rate: null,
        fixed_amount: null,
        deduction_basis: 'remaining_pool',
        cap: '1500.00',
        lower_bound: null,
        upper_bound: null,
        creator_share: null,
        studio_share: null,
        deduction_condition: null,
        payment_condition: null,
        source_clause: 'Section 2.1',
        clause_excerpt: 'Studio_A shall recoup 100% up to $1,500.00 USD.',
        confidence: 'high',
        requires_human_review: false,
        explanation: {
          meaning: 'Studio_A recoups up to $1,500 advance before splits.',
          waterfall_impact: 'First $1,500 of net receipts goes to Studio_A.',
          supporting_clause: 'Section 2.1',
          uncertainty: null,
        },
      },
      {
        rule_id: 'RULE-03',
        step: 3,
        type: 'tiered_split',
        label: 'Tier I Split ($1,500 - $5,000: 70/30)',
        recipient: 'Studio_A',
        deduction_priority: 3,
        threshold_basis: 'requires_confirmation',
        rate: null,
        fixed_amount: null,
        deduction_basis: null,
        cap: null,
        lower_bound: '1500.00',
        upper_bound: '5000.00',
        creator_share: '0.70',
        studio_share: '0.30',
        deduction_condition: null,
        payment_condition: null,
        source_clause: 'Section 2.2',
        clause_excerpt: 'For cumulative revenue above $1,500 up to $5,000: 70% Creator / 30% Studio_A.',
        confidence: 'medium',
        requires_human_review: true,
        explanation: {
          meaning: '70/30 split up to $5,000 cumulative revenue.',
          waterfall_impact: 'Requires operator confirmation on Gross vs. Net threshold basis.',
          supporting_clause: 'Section 2.2',
          uncertainty: 'Clause does not state whether $5,000 threshold is Gross or Net.',
        },
      },
      {
        rule_id: 'RULE-04',
        step: 4,
        type: 'tiered_split',
        label: 'Tier II Escalator (Above $5,000: 80/20)',
        recipient: 'Studio_A',
        deduction_priority: 4,
        threshold_basis: 'requires_confirmation',
        rate: null,
        fixed_amount: null,
        deduction_basis: null,
        cap: null,
        lower_bound: '5000.00',
        upper_bound: null,
        creator_share: '0.80',
        studio_share: '0.20',
        deduction_condition: null,
        payment_condition: null,
        source_clause: 'Section 2.3',
        clause_excerpt: 'For cumulative revenue exceeding $5,000: 80% Creator / 20% Studio_A.',
        confidence: 'medium',
        requires_human_review: true,
        explanation: {
          meaning: 'Escalates Creator share to 80% above $5,000.',
          waterfall_impact: 'Depends on confirmed threshold basis from Section 2.2.',
          supporting_clause: 'Section 2.3',
          uncertainty: 'Depends on Gross vs. Net confirmation.',
        },
      },
    ],
    payment_conditions: [
      {
        condition: 'Monthly payout above $50.00',
        minimum_payout: '50.00',
        schedule: 'Monthly',
        source_clause: 'Section 3.1',
      },
    ],
    conflicting_clauses: [],
    ambiguities: [
      {
        id: 'AMB-THRESHOLD-01',
        field: 'threshold_basis',
        severity: 'blocking',
        title: 'Gross vs. Net Cumulative Tier Basis',
        description:
          'Section 2.2 references "cumulative revenue" at $5,000.00 without specifying Gross Revenue vs. Net Revenue after the 3% Payment Processing Fee.',
        source_clauses: ['Section 1.2', 'Section 2.2'],
        recommended_resolution: 'Confirm whether $5,000 threshold is measured on Gross or Net revenue.',
        options: [
          {
            value: 'net',
            label: 'Net Revenue Basis (After 3% Fee)',
            impact_summary: 'Tier II escalator triggers after $5,000 net of processing fees.',
          },
          {
            value: 'gross',
            label: 'Gross Revenue Basis (Before 3% Fee)',
            impact_summary: 'Tier II escalator triggers earlier once gross receipts pass $5,000.',
          },
        ],
      },
    ],
    validation_warnings: [],
    needs_human_review: true,
    summary_explanation:
      'Extracted 3% gateway fee, $1,500 recoupment, and 70/30 -> 80/20 splits; blocked on Gross vs. Net tier confirmation.',
    approved: false,
  });

  const creatorContractId = generateId('CTR');
  const creatorRecord: ContractRecord = {
    id: creatorContractId,
    org_id: params.orgId,
    contract_code: 'SS-CREATOR-001',
    title: creatorExample.title,
    counterparty: 'Aria Vance (Creator) & Studio_A',
    contract_type: 'creator_studio',
    currency: 'USD',
    status: 'NEEDS_REVIEW',
    created_by: params.actorUserId,
    created_by_email: params.actorEmail,
    created_at: nowIso,
    updated_at: nowIso,
    submitted_for_review_at: nowIso,
    submitted_by: params.actorEmail,
    approved_at: null,
    approved_by: null,
    rejected_at: null,
    rejected_by: null,
    rejection_reason: null,
    last_error: null,
    current_version_number: 1,
    versions: [
      {
        version_number: 1,
        created_at: nowIso,
        created_by: params.actorUserId,
        created_by_email: params.actorEmail,
        change_summary: 'Initial upload — flagged for Gross/Net threshold review',
        is_amendment: false,
        original_file_name: 'SS-CREATOR-001.txt',
        original_text: creatorExample.text,
        has_pdf_attachment: false,
        pdf_sha256: null,
        status: 'NEEDS_REVIEW',
        rules_graph: creatorNeedsReviewRaw,
        rules_hash: null,
        compile_error: null,
        telemetry: null,
      },
    ],
  };

  const calcRecord: PersistedCalculationRecord = {
    id: generateId('CALC'),
    org_id: params.orgId,
    contract_record_id: saasContractId,
    contract_code: saasRecord.contract_code,
    contract_title: saasRecord.title,
    version_number: 2,
    rules_hash: saasApprovedGraph.rules_hash!,
    period_label: '2026-11',
    period_start: '2026-11-01',
    period_end: '2026-11-30',
    inputs: saasExample.default_simulation,
    result: calcResult,
    payout_status: 'CALCULATED',
    payment_reference: null,
    paid_confirmed_at: null,
    paid_confirmed_by: null,
    calculated_by: params.actorUserId,
    calculated_by_email: params.actorEmail,
    calculated_at: nowIso,
    ledger_entry_hash: saasLedgerEntry.entry_hash,
  };

  await transactProductDb((db) => {
    db.contracts.push(saasRecord, creatorRecord);
    db.calculations.push(calcRecord);
    appendOrgActivity(db, {
      org_id: params.orgId,
      contract_record_id: null,
      contract_code: null,
      version_number: null,
      event_type: 'SANDBOX_SEEDED',
      actor_user_id: params.actorUserId,
      actor_email: params.actorEmail,
      actor_role: params.actorRole,
      summary: 'Initialized isolated Pilot Sandbox with 2 contracts and 1 Python Decimal settlement period.',
      source_clauses: ['Section 1.2', 'Section 2.1', 'Amendment 1.1'],
      ledger_entry_hash: saasLedgerEntry.entry_hash,
    });
  });

  return { contractsCreated: 2, calculationsCreated: 1 };
}
