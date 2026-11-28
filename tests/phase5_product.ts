import assert from 'node:assert/strict';
import fs from 'node:fs';
import { extractText, getDocumentProxy } from 'unpdf';
import { getIsolatedTestLedgerPath } from '../server/ledgerStore.ts';
import { getIsolatedTestProductDbPath } from '../server/productStore.ts';
import { getIsolatedTestUsagePath } from '../server/tokenTracker.ts';
import type { ContractRecord, DashboardSummary, VersionDiffResult } from '../src/types/streamsplit.ts';

const baseUrl = process.env.TEST_BASE_URL || 'http://localhost:3000';
const testId = `phase5_prod_${Date.now()}_${process.pid}`;
const isolatedLedgerPath = getIsolatedTestLedgerPath(testId);
const isolatedUsagePath = getIsolatedTestUsagePath(testId);
const isolatedProductDbPath = getIsolatedTestProductDbPath(testId);

function isoHeaders(token?: string, orgId?: string): Record<string, string> {
  const h: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-streamsplit-test-ledger': testId,
  };
  if (token) h.Authorization = `Bearer ${token}`;
  if (orgId) h['x-streamsplit-org-id'] = orgId;
  return h;
}

async function runPhase5ProductTests() {
  console.log('=== PHASE 5 MULTI-ORG PRODUCT, RBAC, LIFECYCLE, REPORTING & EXPORT TESTS ===');
  const realLedgerBefore = await (await fetch(`${baseUrl}/api/ledger`)).json();

  try {
    // 1. Unauthenticated access rejection
    for (const ep of ['/api/v1/dashboard', '/api/v1/contracts', '/api/v1/reports', '/api/orgs']) {
      const r = await fetch(`${baseUrl}${ep}`, { headers: isoHeaders() });
      assert.equal(r.status, 401, `${ep} must deny unauthenticated requests with 401`);
    }
    console.log('  [PASS] Unauthenticated requests to /api/orgs and /api/v1/* rejected with HTTP 401');

    // 2. Register Org A (Pilot Sandbox + Seeded) & validation checks
    const badPwRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: isoHeaders(),
      body: JSON.stringify({ email: 'bad@test.local', name: 'Bad', password: '123' }),
    });
    assert.equal(badPwRes.status, 400);

    const regARes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: isoHeaders(),
      body: JSON.stringify({
        email: 'admin.a@northstar.test',
        name: 'Admin Alpha',
        password: 'StrongPassword!2026',
        orgName: 'Northstar Studio Sandbox',
        orgType: 'studio',
        isSandbox: true,
        seedSandbox: true,
      }),
    });
    assert.equal(regARes.status, 201);
    const regA = await regARes.json();
    const tokenAdminA: string = regA.token;
    const orgAId: string = regA.activeOrgId;
    assert.ok(tokenAdminA && orgAId);
    assert.equal(regA.memberships[0].role, 'ADMIN');

    // Duplicate email rejected (409) & bad password login rejected (401)
    const dupRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: isoHeaders(),
      body: JSON.stringify({
        email: 'admin.a@northstar.test',
        name: 'Dup',
        password: 'StrongPassword!2026',
      }),
    });
    assert.equal(dupRes.status, 409);

    const badLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: isoHeaders(),
      body: JSON.stringify({ email: 'admin.a@northstar.test', password: 'wrong' }),
    });
    assert.equal(badLoginRes.status, 401);

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: isoHeaders(),
      body: JSON.stringify({ email: 'admin.a@northstar.test', password: 'StrongPassword!2026' }),
    });
    assert.equal(loginRes.status, 200);
    console.log('  [PASS] scrypt registration, duplicate prevention (409), and login verification passed');

    // 3. Multi-org isolation: Register Org B (Production, non-sandbox)
    const regBRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: isoHeaders(),
      body: JSON.stringify({
        email: 'admin.b@solstice.test',
        name: 'Admin Beta',
        password: 'StrongPassword!2026',
        orgName: 'Solstice Production Co',
        orgType: 'production',
        isSandbox: false,
      }),
    });
    assert.equal(regBRes.status, 201);
    const regB = await regBRes.json();
    const tokenAdminB: string = regB.token;
    const orgBId: string = regB.activeOrgId;

    // Cross-org access denied (403)
    for (const path of ['/api/v1/dashboard', '/api/v1/contracts', '/api/v1/reports']) {
      const r = await fetch(`${baseUrl}${path}`, { headers: isoHeaders(tokenAdminB, orgAId) });
      assert.equal(r.status, 403, `Cross-org ${path} must return 403`);
    }
    const crossMem = await fetch(`${baseUrl}/api/orgs/${orgAId}/members`, {
      headers: isoHeaders(tokenAdminB),
    });
    assert.equal(crossMem.status, 403);

    // Non-sandbox org refuses seed-sandbox (400)
    const nonSandboxSeed = await fetch(`${baseUrl}/api/orgs/${orgBId}/seed-sandbox`, {
      method: 'POST',
      headers: isoHeaders(tokenAdminB),
    });
    assert.equal(nonSandboxSeed.status, 400);
    console.log('  [PASS] Multi-organisation tenant isolation (403) and sandbox guard (400) verified');

    // 4. Register Finance, Reviewer, ReadOnly users & test invite auto-attachment + RBAC
    const createTeamUser = async (email: string, name: string, role: 'FINANCE' | 'REVIEWER' | 'READ_ONLY') => {
      // Invite first as pending invite, then register user to verify invite auto-attachment
      const invRes = await fetch(`${baseUrl}/api/orgs/${orgAId}/members`, {
        method: 'POST',
        headers: isoHeaders(tokenAdminA),
        body: JSON.stringify({ email, name, role }),
      });
      assert.equal(invRes.status, 201);
      const invData = await invRes.json();
      assert.equal(invData.status, 'invited');

      const uRes = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: isoHeaders(),
        body: JSON.stringify({ email, name, password: 'TeamPassword!2026' }),
      });
      assert.equal(uRes.status, 201);
      const uData = await uRes.json();
      assert.equal(uData.activeOrgId, orgAId);
      assert.equal(uData.memberships[0].role, role);
      return uData.token as string;
    };

    const tokenFinance = await createTeamUser('finance@northstar.test', 'Fin User', 'FINANCE');
    const tokenReviewer = await createTeamUser('reviewer@northstar.test', 'Rev User', 'REVIEWER');
    const tokenReadOnly = await createTeamUser('viewer@northstar.test', 'View User', 'READ_ONLY');
    console.log('  [PASS] Pending invite auto-activation & multi-role memberships (FINANCE, REVIEWER, READ_ONLY) verified');

    // 5. Inspect Seeded Dashboard & Contracts
    const dashRes = await fetch(`${baseUrl}/api/v1/dashboard`, {
      headers: isoHeaders(tokenReadOnly, orgAId),
    });
    assert.equal(dashRes.status, 200);
    const dash: DashboardSummary = await dashRes.json();
    assert.equal(dash.contracts_total, 2);
    assert.equal(dash.status_counts.NEEDS_REVIEW, 1);
    assert.equal(dash.status_counts.PROCESSED, 1);
    assert.equal(dash.financial_totals_by_currency.USD.all_reconciled, true);

    const listRes = await fetch(`${baseUrl}/api/v1/contracts`, {
      headers: isoHeaders(tokenAdminA, orgAId),
    });
    const listData = await listRes.json();
    const contracts = listData.contracts as ContractRecord[];
    const saasContract = contracts.find((c) => c.contract_code === 'SS-SAAS-002')!;
    const creatorContract = contracts.find((c) => c.contract_code === 'SS-CREATOR-001')!;
    assert.ok(saasContract && creatorContract);

    // Diff between v1 (5% fee) and v2 (4% fee) on SS-SAAS-002
    const diffRes = await fetch(`${baseUrl}/api/v1/contracts/${saasContract.id}/diff?from=1&to=2`, {
      headers: isoHeaders(tokenReadOnly, orgAId),
    });
    assert.equal(diffRes.status, 200);
    const diff = (await diffRes.json()).diff as VersionDiffResult;
    const rule1Diff = diff.rule_diffs.find((d) => d.rule_key === 'platform_fee:RULE-01');
    assert.ok(rule1Diff && rule1Diff.change_type === 'modified');
    assert.match(rule1Diff.summary, /0\.05.*0\.04/);
    console.log('  [PASS] Amendment version diff accurately detected 5% -> 4% platform fee modification');

    // 6. Enforce RBAC & Approval Gate
    // READ_ONLY blocked from write endpoints
    assert.equal(
      (
        await fetch(`${baseUrl}/api/v1/contracts`, {
          method: 'POST',
          headers: isoHeaders(tokenReadOnly, orgAId),
          body: JSON.stringify({ title: 'Blocked', original_text: 'test' }),
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/v1/contracts/${creatorContract.id}/approve`, {
          method: 'POST',
          headers: isoHeaders(tokenReadOnly, orgAId),
          body: JSON.stringify({ resolutions: { threshold_basis: 'net' } }),
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/v1/contracts/${saasContract.id}/calculate`, {
          method: 'POST',
          headers: isoHeaders(tokenReadOnly, orgAId),
          body: JSON.stringify({ inputs: { gross_revenue: '1000.00' } }),
        })
      ).status,
      403
    );

    // FINANCE blocked from approving/rejecting contracts and adding members
    assert.equal(
      (
        await fetch(`${baseUrl}/api/v1/contracts/${creatorContract.id}/approve`, {
          method: 'POST',
          headers: isoHeaders(tokenFinance, orgAId),
          body: JSON.stringify({ resolutions: { threshold_basis: 'net' } }),
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/orgs/${orgAId}/members`, {
          method: 'POST',
          headers: isoHeaders(tokenFinance),
          body: JSON.stringify({ email: 'x@y.com', role: 'READ_ONLY' }),
        })
      ).status,
      403
    );

    // REVIEWER blocked from creating drafts or executing calculations
    assert.equal(
      (
        await fetch(`${baseUrl}/api/v1/contracts`, {
          method: 'POST',
          headers: isoHeaders(tokenReviewer, orgAId),
          body: JSON.stringify({ title: 'Blocked', original_text: 'test' }),
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/v1/contracts/${saasContract.id}/calculate`, {
          method: 'POST',
          headers: isoHeaders(tokenReviewer, orgAId),
          body: JSON.stringify({ inputs: { gross_revenue: '1000.00' } }),
        })
      ).status,
      403
    );

    // Cannot calculate NEEDS_REVIEW contract
    assert.equal(
      (
        await fetch(`${baseUrl}/api/v1/contracts/${creatorContract.id}/calculate`, {
          method: 'POST',
          headers: isoHeaders(tokenFinance, orgAId),
          body: JSON.stringify({ inputs: { gross_revenue: '6000.00' } }),
        })
      ).status,
      403
    );

    // Cannot approve NEEDS_REVIEW without resolving ambiguity
    assert.equal(
      (
        await fetch(`${baseUrl}/api/v1/contracts/${creatorContract.id}/approve`, {
          method: 'POST',
          headers: isoHeaders(tokenReviewer, orgAId),
          body: JSON.stringify({ resolutions: {} }),
        })
      ).status,
      400
    );
    console.log('  [PASS] RBAC matrix & unapproved/unresolved execution gates verified across all 4 roles');

    // 7. Reject workflow + Version upload resets to DRAFT preserving v1
    const rejRes = await fetch(`${baseUrl}/api/v1/contracts/${creatorContract.id}/reject`, {
      method: 'POST',
      headers: isoHeaders(tokenReviewer, orgAId),
      body: JSON.stringify({ reason: 'Threshold basis needs explicit addendum in Section 2.2' }),
    });
    assert.equal(rejRes.status, 200);
    const rejData = await rejRes.json();
    assert.equal(rejData.contract.status, 'REJECTED');

    const addVerRes = await fetch(`${baseUrl}/api/v1/contracts/${creatorContract.id}/versions`, {
      method: 'POST',
      headers: isoHeaders(tokenFinance, orgAId),
      body: JSON.stringify({
        original_text: `${creatorContract.versions[0].original_text}\nAddendum 1: Thresholds apply to Net Revenue.`,
        original_file_name: 'SS-CREATOR-001-v2.txt',
        change_summary: 'Added Addendum 1 clarifying Net Revenue threshold basis',
        is_amendment: true,
      }),
    });
    assert.equal(addVerRes.status, 201);
    const addVerData = await addVerRes.json();
    assert.equal(addVerData.contract.status, 'DRAFT');
    assert.equal(addVerData.contract.current_version_number, 2);
    assert.equal(addVerData.contract.versions.length, 2);
    assert.ok(addVerData.contract.versions[0].original_text.length > 50);
    console.log('  [PASS] Contract rejection & new version upload preserved v1 and reset status to DRAFT');

    // 8. Execute Python Decimal settlement calculation on approved SS-SAAS-002 (with CSV-injection test label)
    const calcRes = await fetch(`${baseUrl}/api/v1/contracts/${saasContract.id}/calculate`, {
      method: 'POST',
      headers: isoHeaders(tokenFinance, orgAId),
      body: JSON.stringify({
        inputs: {
          gross_revenue: '12000.00',
          prior_cumulative_revenue: '0.00',
          prior_recouped_by_recipient: { Studio_A: '4000.00' },
          rounding_mode: 'ROUND_HALF_EVEN',
        },
        period_label: '=SUM(2026,12)',
        period_start: '2026-12-01',
        period_end: '2026-12-31',
      }),
    });
    assert.equal(calcRes.status, 201);
    const calcData = await calcRes.json();
    // 4% of 12000 = 480; net = 11520; Studio_A already recouped $4,000;
    // Tier 1 (0-10000 net): 10000 @ 65/35 -> 6500 / 3500
    // Tier 2 (>10000 net): 1520 @ 75/25 -> 1140 / 380
    // Totals: Platform_Fee 480.00, Creator 7640.00, Studio_A 3880.00
    assert.deepEqual(calcData.result.recipient_totals, {
      Platform_Fee: '480.00',
      Creator: '7640.00',
      Studio_A: '3880.00',
    });
    assert.equal(calcData.result.reconciliation_check.balanced, true);
    const newCalcId: string = calcData.calculation.id;
    console.log('  [PASS] FINANCE user executed Python Decimal calculation ($12,000 -> Creator $7,640, Studio_A $3,880)');

    // 9. Payout Status Gate & Reporting Summaries
    const badPaidRes = await fetch(`${baseUrl}/api/v1/reports/${newCalcId}/payout-status`, {
      method: 'PATCH',
      headers: isoHeaders(tokenFinance, orgAId),
      body: JSON.stringify({ payout_status: 'PAYMENT_CONFIRMED', payment_reference: '' }),
    });
    assert.equal(badPaidRes.status, 400);

    const paidRes = await fetch(`${baseUrl}/api/v1/reports/${newCalcId}/payout-status`, {
      method: 'PATCH',
      headers: isoHeaders(tokenFinance, orgAId),
      body: JSON.stringify({
        payout_status: 'PAYMENT_CONFIRMED',
        payment_reference: 'STRIPE-PO-2026-12-9001',
      }),
    });
    assert.equal(paidRes.status, 200);

    const repRes = await fetch(`${baseUrl}/api/v1/reports`, {
      headers: isoHeaders(tokenReadOnly, orgAId),
    });
    assert.equal(repRes.status, 200);
    const repData = await repRes.json();
    assert.equal(repData.calculations.length, 2);
    assert.equal(repData.summaries_by_currency.USD.total_confirmed_paid, '12000.00');
    assert.equal(repData.summaries_by_currency.USD.all_reconciled, true);
    console.log('  [PASS] Payout confirmation gated on external payment_reference & org financial summary reconciled');

    // 10. CSV Export (with formula-injection check) & PDF Payout Statement Export (parsed with unpdf)
    const csvRes = await fetch(`${baseUrl}/api/v1/reports/export.csv`, {
      headers: isoHeaders(tokenReadOnly, orgAId),
    });
    assert.equal(csvRes.status, 200);
    const csvText = await csvRes.text();
    assert.ok(csvText.includes('Calculation ID,Contract Code'));
    assert.ok(csvText.includes("'=SUM(2026,12)"), 'CSV formula injection must be neutralized with leading apostrophe');
    assert.ok(csvText.includes('STRIPE-PO-2026-12-9001'));

    const pdfRes = await fetch(`${baseUrl}/api/v1/reports/${newCalcId}/statement.pdf`, {
      headers: isoHeaders(tokenReadOnly, orgAId),
    });
    assert.equal(pdfRes.status, 200);
    const pdfBuf = new Uint8Array(await pdfRes.arrayBuffer());
    assert.ok(Buffer.from(pdfBuf.slice(0, 8)).toString('utf-8').startsWith('%PDF-1.4'));

    const doc = await getDocumentProxy(pdfBuf);
    const parsedPdf = await extractText(doc, { mergePages: true });
    assert.ok(parsedPdf.text.includes('SS-SAAS-002'));
    assert.ok(parsedPdf.text.includes('PAYMENT_CONFIRMED'));
    assert.ok(parsedPdf.text.includes('STRIPE-PO-2026-12-9001'));
    assert.ok(parsedPdf.text.includes('7640.00'));
    assert.ok(parsedPdf.text.includes('Balanced: TRUE'));
    console.log('  [PASS] CSV formula-injection guard and PDF payout statement parsing verified');

    // 11. Isolated Ledger Integrity, Activity Log & Real Storage Untouched
    const verifyIso = await (
      await fetch(`${baseUrl}/api/ledger/verify`, { headers: isoHeaders() })
    ).json();
    assert.equal(verifyIso.verification.valid, true);

    const actRes = await fetch(`${baseUrl}/api/v1/activity`, {
      headers: isoHeaders(tokenAdminA, orgAId),
    });
    assert.equal(actRes.status, 200);
    const actTypes = new Set((await actRes.json()).events.map((e: { event_type: string }) => e.event_type));
    for (const expected of [
      'SANDBOX_SEEDED',
      'CONTRACT_REJECTED',
      'VERSION_ADDED',
      'CALCULATION_RECORDED',
      'PAYOUT_STATUS_UPDATED',
      'REPORT_EXPORTED',
    ]) {
      assert.ok(actTypes.has(expected), `Missing org activity event: ${expected}`);
    }

    const realLedgerAfter = await (await fetch(`${baseUrl}/api/ledger`)).json();
    assert.equal(realLedgerAfter.entries.length, realLedgerBefore.entries.length);
    assert.equal(realLedgerAfter.verification.head_hash, realLedgerBefore.verification.head_hash);
    console.log('  [PASS] Isolated SHA-256 ledger valid, activity audit trail complete, real user data untouched');
  } finally {
    fs.rmSync(isolatedLedgerPath, { force: true });
    fs.rmSync(isolatedUsagePath, { force: true });
    fs.rmSync(isolatedProductDbPath, { force: true });
  }
}

await runPhase5ProductTests();
