import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  appendLedgerEntry,
  getIsolatedTestLedgerPath,
  runWithLedgerFile,
  verifyLedgerChain,
} from '../server/ledgerStore.ts';
import { runPythonWaterfall } from '../server/pythonRunner.ts';
import { computeRulesHash, validateRulesGraph } from '../server/ruleValidator.ts';
import type { WaterfallRulesGraph, WebhookPayload } from '../src/types/streamsplit.ts';

function buildMinimalPdfBuffer(textLine: string): Buffer {
  const escaped = textLine.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const streamContent = `BT\n/F1 12 Tf\n72 720 Td\n(${escaped}) Tj\nET`;
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `5 0 obj\n<< /Length ${Buffer.byteLength(streamContent, 'utf-8')} >>\nstream\n${streamContent}\nendstream\nendobj\n`,
  ];

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'utf-8'));
    pdf += obj;
  }
  const xrefOffset = Buffer.byteLength(pdf, 'utf-8');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, 'utf-8');
}

function makeAmbiguousGraph(): WaterfallRulesGraph {
  return validateRulesGraph({
    contract_id: 'SAFE-TEST-01',
    contract_title: 'Ambiguous Tiered Split Test',
    contract_type: 'creator_studio',
    currency: 'USD',
    effective_date: '2026-11-01',
    termination_conditions: [],
    revenue_definition: {
      gross_definition: 'Total storefront receipts',
      net_definition: 'Gross less 5% Payment_Gateway fee',
      exclusions: ['Sales tax'],
      refunds_chargebacks_policy: 'Deducted from gross receipts',
      source_clause: 'Section 1.1',
    },
    threshold_basis: 'requires_confirmation',
    deduction_order_status: 'explicit',
    platform_fees: [
      {
        name: 'Payment_Gateway',
        rate: '0.05',
        fixed_amount: null,
        deduction_priority: 1,
        deduction_basis: 'gross',
        source_clause: 'Section 1.1',
      },
    ],
    minimum_guarantees: [],
    amendments_and_overrides: [],
    clause_relationships: [],
    rules: [
      {
        rule_id: 'RULE-01',
        step: 1,
        type: 'platform_fee',
        label: '5% Gateway Fee',
        recipient: 'Payment_Gateway',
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
        source_clause: 'Section 1.1',
        clause_excerpt: '5% fee',
        confidence: 'high',
        requires_human_review: false,
        explanation: {
          meaning: 'Deducts 5% gateway fee.',
          waterfall_impact: 'Reduces pool before splits.',
          supporting_clause: 'Section 1.1',
          uncertainty: null,
        },
      },
      {
        rule_id: 'RULE-02',
        step: 2,
        type: 'tiered_split',
        label: 'Tier 1 Split',
        recipient: 'Studio_A',
        deduction_priority: 2,
        threshold_basis: 'requires_confirmation',
        rate: null,
        fixed_amount: null,
        deduction_basis: null,
        cap: null,
        lower_bound: '0.00',
        upper_bound: '5000.00',
        creator_share: '0.60',
        studio_share: '0.40',
        deduction_condition: null,
        payment_condition: null,
        source_clause: 'Section 2.1',
        clause_excerpt: 'Up to $5,000 split 60/40',
        confidence: 'medium',
        requires_human_review: true,
        explanation: {
          meaning: '60/40 split up to $5,000.',
          waterfall_impact: 'Tier 1 split.',
          supporting_clause: 'Section 2.1',
          uncertainty: 'Threshold basis unspecified.',
        },
      },
      {
        rule_id: 'RULE-03',
        step: 3,
        type: 'tiered_split',
        label: 'Tier 2 Split',
        recipient: 'Studio_A',
        deduction_priority: 3,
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
        source_clause: 'Section 2.2',
        clause_excerpt: 'Above $5,000 split 80/20',
        confidence: 'medium',
        requires_human_review: true,
        explanation: {
          meaning: '80/20 split above $5,000.',
          waterfall_impact: 'Tier 2 split.',
          supporting_clause: 'Section 2.2',
          uncertainty: 'Threshold basis unspecified.',
        },
      },
    ],
    payment_conditions: [
      { condition: 'Monthly payout', minimum_payout: '50.00', schedule: 'Monthly', source_clause: 'Section 3.1' },
    ],
    conflicting_clauses: [],
    ambiguities: [
      {
        id: 'AMB-BASIS-1',
        field: 'threshold_basis',
        severity: 'blocking',
        title: 'Gross vs Net Threshold Basis',
        description: 'Section 2 does not specify whether $5,000 is gross or net.',
        source_clauses: ['Section 2.1', 'Section 2.2'],
        recommended_resolution: 'Confirm gross or net.',
        options: [
          { value: 'gross', label: 'Gross Revenue', impact_summary: 'Measured before 5% fee.' },
          { value: 'net', label: 'Net Revenue', impact_summary: 'Measured after 5% fee.' },
        ],
      },
    ],
    validation_warnings: [],
    needs_human_review: true,
    summary_explanation: 'Test graph requiring threshold basis confirmation.',
    approved: false,
  });
}

async function runPythonDecimalEdgeTests() {
  console.log('=== 1. PYTHON DECIMAL ENGINE PRECISION & RECONCILIATION TESTS ===');
  // Test odd-cent rounding reconciliation ($100.01 split 50/50 -> 50.01 + 50.00 = 100.01)
  const oddGraph = validateRulesGraph({
    ...makeAmbiguousGraph(),
    threshold_basis: 'gross',
    validation_warnings: [],
    ambiguities: [],
    rules: [
      {
        rule_id: 'RULE-01',
        step: 1,
        type: 'flat_split',
        label: '50/50 Split',
        recipient: 'Studio_A',
        deduction_priority: 1,
        threshold_basis: 'gross',
        rate: null,
        fixed_amount: null,
        deduction_basis: null,
        cap: null,
        lower_bound: null,
        upper_bound: null,
        creator_share: '0.50',
        studio_share: '0.50',
        deduction_condition: null,
        payment_condition: null,
        source_clause: 'Section 1.1',
        clause_excerpt: '50/50 split',
        confidence: 'high',
        requires_human_review: false,
        explanation: {
          meaning: '50/50 split.',
          waterfall_impact: 'Splits pool evenly.',
          supporting_clause: 'Section 1.1',
          uncertainty: null,
        },
      },
    ],
  });
  const approvedOdd: WaterfallRulesGraph = {
    ...oddGraph,
    approved: true,
    rules_hash: computeRulesHash(oddGraph),
  };
  const oddRes = await runPythonWaterfall(approvedOdd, {
    gross_revenue: '100.01',
    prior_cumulative_revenue: '0.00',
    prior_recouped_by_recipient: {},
    rounding_mode: 'ROUND_HALF_EVEN',
  });
  assert.equal(oddRes.reconciliation_check.balanced, true);
  assert.equal(oddRes.reconciliation_check.discrepancy, '0.00');
  assert.deepEqual(oddRes.recipient_totals, { Creator: '50.01', Studio_A: '50.00' });
  console.log('  [PASS] Odd-cent penny reconciliation ($100.01 -> Creator $50.01, Studio_A $50.00, discrepancy $0.00)');

  // Defense-in-depth: Python engine must reject unresolved blocking ambiguities even if approved/needs_human_review were tampered
  const tamperedBlockingGraph: WaterfallRulesGraph = {
    ...approvedOdd,
    needs_human_review: false,
    ambiguities: [
      {
        id: 'AMB-REV-TAMPER',
        field: 'revenue_definition',
        severity: 'blocking',
        title: 'Unresolved Revenue Definition Conflict',
        description: 'Section 1.1 includes sponsorships while Section 4.3 excludes them.',
        source_clauses: ['Section 1.1', 'Section 4.3'],
        recommended_resolution: 'Confirm sponsorship inclusion.',
        options: [
          { value: 'include', label: 'Include', impact_summary: 'Splits sponsorships.' },
          { value: 'exclude', label: 'Exclude', impact_summary: 'Excludes sponsorships.' },
        ],
      },
    ],
  };
  await assert.rejects(
    () =>
      runPythonWaterfall(tamperedBlockingGraph, {
        gross_revenue: '100.01',
        prior_cumulative_revenue: '0.00',
        prior_recouped_by_recipient: {},
        rounding_mode: 'ROUND_HALF_EVEN',
      }),
    /Unresolved blocking ambiguities/i,
    'Python engine must block unresolved blocking ambiguities even when approved=true'
  );
  console.log('  [PASS] Python Decimal engine blocked unresolved blocking ambiguity even with approved=true');
}

async function runLedgerTamperAndDeleteTests() {
  console.log('\n=== 2. SHA-256 AUDIT LEDGER TAMPER & DELETION DETECTION TESTS (ISOLATED FILE) ===');
  const tmpFile = path.join(os.tmpdir(), `streamsplit_tamper_${Date.now()}_${process.pid}.json`);
  try {
    runWithLedgerFile(tmpFile, () => {
      appendLedgerEntry({
        event_type: 'CONTRACT_COMPILED',
        contract_id: 'TAMPER-01',
        actor: 'Test',
        summary: 'Entry 1',
        snapshot: { amount: '100.00' },
      });
      appendLedgerEntry({
        event_type: 'RULES_APPROVED',
        contract_id: 'TAMPER-01',
        actor: 'Test',
        summary: 'Entry 2',
        snapshot: { approved: true },
      });
      appendLedgerEntry({
        event_type: 'PAYOUT_CALCULATED',
        contract_id: 'TAMPER-01',
        actor: 'Test',
        summary: 'Entry 3',
        snapshot: { creator: '60.00', studio: '40.00' },
      });

      const validCheck = verifyLedgerChain();
      assert.equal(validCheck.valid, true);
      assert.equal(validCheck.total_entries, 3);
      console.log('  [PASS] Valid 3-entry SHA-256 chain verified cleanly');

      // Case A: Tamper with snapshot payload
      const original = JSON.parse(fs.readFileSync(tmpFile, 'utf-8'));
      const payloadTampered = structuredClone(original);
      payloadTampered[2].snapshot.creator = '99.00';
      fs.writeFileSync(tmpFile, JSON.stringify(payloadTampered, null, 2));
      const resPayload = verifyLedgerChain();
      assert.equal(resPayload.valid, false);
      assert.equal(resPayload.broken_at_seq, 3);
      assert.match(resPayload.reason, /Payload hash tamper/i);
      console.log(`  [PASS] Snapshot payload tamper detected: "${resPayload.reason}"`);

      // Case B: Tamper with envelope field (actor)
      const entryTampered = structuredClone(original);
      entryTampered[1].actor = 'MaliciousActor';
      fs.writeFileSync(tmpFile, JSON.stringify(entryTampered, null, 2));
      const resEntry = verifyLedgerChain();
      assert.equal(resEntry.valid, false);
      assert.equal(resEntry.broken_at_seq, 2);
      assert.match(resEntry.reason, /Entry hash mismatch/i);
      console.log(`  [PASS] Entry envelope tamper detected: "${resEntry.reason}"`);

      // Case C: Delete middle entry (#2)
      const deletedMiddle = [original[0], original[2]];
      fs.writeFileSync(tmpFile, JSON.stringify(deletedMiddle, null, 2));
      const resDelete = verifyLedgerChain();
      assert.equal(resDelete.valid, false);
      assert.equal(resDelete.broken_at_seq, 3);
      assert.match(resDelete.reason, /Previous hash mismatch/i);
      console.log(`  [PASS] Deleted entry detected: "${resDelete.reason}"`);
    });
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
}

async function runApiSafetyAndRegressionTests() {
  console.log('\n=== 3. APPROVAL GATES, SECURITY & PHASE 1/2 API REGRESSION TESTS ===');
  const baseUrl = process.env.TEST_BASE_URL || 'http://localhost:3000';
  const testLedgerId = `phase3_reg_${Date.now()}_${process.pid}`;
  const isolatedLedgerPath = getIsolatedTestLedgerPath(testLedgerId);
  const isolatedHeaders = {
    'Content-Type': 'application/json',
    'x-streamsplit-test-ledger': testLedgerId,
  };

  const realBeforeRes = await fetch(`${baseUrl}/api/ledger`);
  assert.equal(realBeforeRes.status, 200);
  const realBefore = await realBeforeRes.json();

  try {
    // 1. Health check
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.models.compiler.modelId, 'gemini-4-neon');
    assert.equal(health.models.auditor.modelId, 'gemini-4-hydrogen');
    console.log('  [PASS] GET /api/health verified models (gemini-4-neon, gemini-4-hydrogen)');

    // 2. Example library
    const exRes = await fetch(`${baseUrl}/api/examples`);
    assert.equal(exRes.status, 200);
    const exData = await exRes.json();
    assert.ok(Array.isArray(exData.examples) && exData.examples.length >= 3);
    console.log(`  [PASS] GET /api/examples returned ${exData.examples.length} built-in templates`);

    // 3. PDF extraction endpoint
    const pdfText = 'StreamSplit PDF Extraction Test: Section 1.1 splits 70% Creator and 30% Studio_A.';
    const pdfBuf = buildMinimalPdfBuffer(pdfText);
    const pdfRes = await fetch(`${baseUrl}/api/contracts/extract-pdf`, {
      method: 'POST',
      headers: isolatedHeaders,
      body: JSON.stringify({
        pdfBase64: `data:application/pdf;base64,${pdfBuf.toString('base64')}`,
        fileName: 'regression_test.pdf',
      }),
    });
    assert.equal(pdfRes.status, 200, `PDF extraction failed with ${pdfRes.status}`);
    const pdfOut = await pdfRes.json();
    assert.equal(pdfOut.totalPages, 1);
    assert.ok(pdfOut.text.includes('70% Creator'), `Unexpected PDF text: ${pdfOut.text}`);
    console.log(`  [PASS] POST /api/contracts/extract-pdf extracted real PDF text (${pdfOut.totalPages} page)`);

    // 4. Approval gates: unresolved ambiguity & unresolved conflict blocked
    const ambiguous = makeAmbiguousGraph();
    const denyApproveAmbigRes = await fetch(`${baseUrl}/api/contracts/approve`, {
      method: 'POST',
      headers: isolatedHeaders,
      body: JSON.stringify({ rulesGraph: ambiguous, resolutions: {} }),
    });
    assert.equal(denyApproveAmbigRes.status, 400);
    console.log('  [PASS] POST /api/contracts/approve blocked missing threshold_basis (HTTP 400)');

    const conflicting = validateRulesGraph({
      ...ambiguous,
      threshold_basis: 'gross',
      deduction_order_status: 'requires_confirmation',
      conflicting_clauses: [
        { clause_a: 'Section 1.1', clause_b: 'Section 2.1', conflict_summary: 'Conflicting fee order', severity: 'high' },
      ],
      ambiguities: [],
    });
    const denyApproveConflictRes = await fetch(`${baseUrl}/api/contracts/approve`, {
      method: 'POST',
      headers: isolatedHeaders,
      body: JSON.stringify({ rulesGraph: conflicting, resolutions: {} }),
    });
    assert.equal(denyApproveConflictRes.status, 400);
    console.log('  [PASS] POST /api/contracts/approve blocked unresolved deduction conflict (HTTP 400)');

    // 4b. Unresolved revenue definition conflict & medium-severity conflict with explicit deduction order must NOT clear requires_human_review
    const mediumConflictExplicitOrder = validateRulesGraph({
      ...ambiguous,
      threshold_basis: 'gross',
      deduction_order_status: 'explicit',
      conflicting_clauses: [
        {
          clause_a: 'Section 1.1',
          clause_b: 'Section 4.3',
          conflict_summary: 'Section 1.1 includes sponsorships while Section 4.3 excludes them.',
          severity: 'medium',
        },
      ],
      ambiguities: [],
      rules: ambiguous.rules.map((r) => ({ ...r, threshold_basis: 'gross', requires_human_review: true })),
    });
    const denyMediumConflictRes = await fetch(`${baseUrl}/api/contracts/approve`, {
      method: 'POST',
      headers: isolatedHeaders,
      body: JSON.stringify({ rulesGraph: mediumConflictExplicitOrder, resolutions: {} }),
    });
    assert.equal(denyMediumConflictRes.status, 400);
    const denyMediumBody = await denyMediumConflictRes.json();
    assert.ok(
      denyMediumBody.rulesGraph?.rules?.some((r: { requires_human_review?: boolean }) => r.requires_human_review === true),
      'Approval gate must preserve requires_human_review on rules when unresolved conflicting_clauses remain'
    );
    console.log('  [PASS] POST /api/contracts/approve blocked unresolved conflict with explicit order & preserved rule review flags (HTTP 400)');

    // 5. Explicit human confirmation resolves ambiguity and locks hash
    const approveRes = await fetch(`${baseUrl}/api/contracts/approve`, {
      method: 'POST',
      headers: isolatedHeaders,
      body: JSON.stringify({
        rulesGraph: ambiguous,
        resolutions: {
          threshold_basis: 'net',
          deduction_order_status: 'explicit',
          ambiguity_resolutions: { 'AMB-BASIS-1': 'net' },
        },
      }),
    });
    assert.equal(approveRes.status, 200);
    const { rulesGraph: locked } = await approveRes.json();
    assert.equal(locked.approved, true);
    assert.equal(locked.threshold_basis, 'net');
    assert.ok(locked.rules_hash && locked.rules_hash.length === 64);
    console.log('  [PASS] POST /api/contracts/approve resolved ambiguity to net & generated SHA-256 rules_hash');

    // 6. Tampered rules rejected by stale rules_hash (HTTP 403)
    const tamperedGraph: WaterfallRulesGraph = {
      ...locked,
      rules: locked.rules.map((r: WaterfallRulesGraph['rules'][number]) =>
        r.step === 2 ? { ...r, creator_share: '0.99', studio_share: '0.01' } : r
      ),
    };
    const tamperCalcRes = await fetch(`${baseUrl}/api/engine/calculate`, {
      method: 'POST',
      headers: isolatedHeaders,
      body: JSON.stringify({
        rulesGraph: tamperedGraph,
        inputs: {
          gross_revenue: '6000.00',
          prior_cumulative_revenue: '0.00',
          prior_recouped_by_recipient: {},
          rounding_mode: 'ROUND_HALF_EVEN',
        },
      }),
    });
    assert.equal(tamperCalcRes.status, 403);
    console.log('  [PASS] POST /api/engine/calculate rejected modified rules with stale rules_hash (HTTP 403)');

    // 7. Approved Python Decimal calculation + ledger entry
    const calcRes = await fetch(`${baseUrl}/api/engine/calculate`, {
      method: 'POST',
      headers: isolatedHeaders,
      body: JSON.stringify({
        rulesGraph: locked,
        inputs: {
          gross_revenue: '6000.00',
          prior_cumulative_revenue: '0.00',
          prior_recouped_by_recipient: {},
          rounding_mode: 'ROUND_HALF_EVEN',
        },
      }),
    });
    assert.equal(calcRes.status, 200);
    const calcData = await calcRes.json();
    // 5% of 6000 = 300; net = 5700; 5000 @ 60/40 (3000/2000), 700 @ 80/20 (560/140) -> Creator 3560, Studio_A 2140
    assert.deepEqual(calcData.result.recipient_totals, {
      Payment_Gateway: '300.00',
      Creator: '3560.00',
      Studio_A: '2140.00',
    });
    assert.equal(calcData.ledgerEntry.event_type, 'PAYOUT_CALCULATED');
    console.log('  [PASS] POST /api/engine/calculate computed exact Decimal totals & appended PAYOUT_CALCULATED');

    // 8. What-If Simulator + Commit Simulation
    const simRes = await fetch(`${baseUrl}/api/engine/simulate`, {
      method: 'POST',
      headers: isolatedHeaders,
      body: JSON.stringify({
        rulesGraph: locked,
        inputs: {
          gross_revenue: '6000.00',
          prior_cumulative_revenue: '0.00',
          prior_recouped_by_recipient: {},
          rounding_mode: 'ROUND_HALF_EVEN',
        },
        sensitivityGrossAmounts: ['2000.00', '6000.00', '10000.00'],
      }),
    });
    assert.equal(simRes.status, 200);
    const simData = await simRes.json();
    assert.equal(simData.sensitivity.length, 3);
    assert.deepEqual(simData.sensitivity[0].recipient_totals, {
      Payment_Gateway: '100.00',
      Creator: '1140.00',
      Studio_A: '760.00',
    });

    const commitRes = await fetch(`${baseUrl}/api/engine/commit-simulation`, {
      method: 'POST',
      headers: isolatedHeaders,
      body: JSON.stringify({
        contract_id: locked.contract_id,
        inputs: {
          gross_revenue: '6000.00',
          prior_cumulative_revenue: '0.00',
          prior_recouped_by_recipient: {},
          rounding_mode: 'ROUND_HALF_EVEN',
        },
        result: simData.result,
      }),
    });
    assert.equal(commitRes.status, 200);
    const commitData = await commitRes.json();
    assert.equal(commitData.ledgerEntry.event_type, 'SIMULATION_COMMITTED');
    console.log('  [PASS] POST /api/engine/simulate & /api/engine/commit-simulation verified (3 sensitivity points)');

    // 9. Live Gemini 4 Hydrogen Webhook Auditor
    const webhook: WebhookPayload = {
      webhook_id: 'WH-REG-001',
      provider: 'Stripe Connect',
      event_type: 'payout.settled',
      timestamp: '2026-11-27T00:00:00Z',
      currency: 'USD',
      gross_reported: '6000.00',
      fees_reported: '300.00',
      net_reported: '5700.00',
      prior_cumulative_revenue: '0.00',
      prior_recouped_by_recipient: {},
      payouts_reported: {
        Payment_Gateway: '300.00',
        Creator: '3460.00',
        Studio_A: '2240.00',
      },
      raw_notes: 'Simulated Stripe Connect settlement with $100 Creator underpayment.',
    };
    const auditRes = await fetch(`${baseUrl}/api/webhooks/audit`, {
      method: 'POST',
      headers: isolatedHeaders,
      body: JSON.stringify({ rulesGraph: locked, webhook }),
      signal: AbortSignal.timeout(120000),
    });
    assert.equal(auditRes.status, 200, `Webhook audit failed: ${auditRes.status}`);
    const auditData = await auditRes.json();
    assert.equal(auditData.modelId, 'gemini-4-hydrogen');
    assert.equal(auditData.audit.status, 'DISCREPANCY_DETECTED');
    assert.ok(auditData.audit.discrepancies.length >= 1);
    assert.equal(auditData.ledgerEntry.event_type, 'WEBHOOK_AUDITED');
    console.log(
      `  [PASS] POST /api/webhooks/audit (live gemini-4-hydrogen) detected discrepancy: status=${auditData.audit.status}, variance=${auditData.audit.net_variance}, discrepancies=${auditData.audit.discrepancies.length}`
    );

    // 10. Isolated ledger chain verified & real user ledger untouched
    const verifyIsoRes = await fetch(`${baseUrl}/api/ledger/verify`, {
      headers: { 'x-streamsplit-test-ledger': testLedgerId },
    });
    assert.equal(verifyIsoRes.status, 200);
    const verifyIso = await verifyIsoRes.json();
    assert.equal(verifyIso.verification.valid, true);
    assert.equal(verifyIso.verification.total_entries, 4);

    const realAfterRes = await fetch(`${baseUrl}/api/ledger`);
    assert.equal(realAfterRes.status, 200);
    const realAfter = await realAfterRes.json();
    assert.equal(realAfter.entries.length, realBefore.entries.length);
    assert.equal(realAfter.verification.head_hash, realBefore.verification.head_hash);
    console.log(
      `  [PASS] Isolated ledger verified (4 events, SHA-256 valid) and real ledger preserved untouched (${realAfter.entries.length} entries)`
    );
  } finally {
    fs.rmSync(isolatedLedgerPath, { force: true });
  }
}

await runPythonDecimalEdgeTests();
await runLedgerTamperAndDeleteTests();
await runApiSafetyAndRegressionTests();
