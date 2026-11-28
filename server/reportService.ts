import type {
  FinancialSummaryTotals,
  PersistedCalculationRecord,
} from '../src/types/streamsplit.ts';

function parseCents(raw: string | undefined | null): bigint {
  const cleaned = String(raw ?? '0')
    .trim()
    .replace(/[^0-9.-]/g, '');
  if (!cleaned || cleaned === '-' || cleaned === '.') return 0n;
  const isNeg = cleaned.startsWith('-');
  const unsigned = isNeg ? cleaned.slice(1) : cleaned.replace(/^\+/, '');
  const [wholeStr = '0', fracStr = ''] = unsigned.split('.');
  const whole = BigInt(wholeStr || '0');
  const frac = BigInt(fracStr.padEnd(2, '0').slice(0, 2) || '0');
  const total = whole * 100n + frac;
  return isNeg ? -total : total;
}

function formatCents(cents: bigint): string {
  const sign = cents < 0n ? '-' : '';
  const abs = cents < 0n ? -cents : cents;
  const whole = abs / 100n;
  const frac = (abs % 100n).toString().padStart(2, '0');
  return `${sign}${whole}.${frac}`;
}

export function aggregateFinancialSummaries(
  records: PersistedCalculationRecord[]
): Record<string, FinancialSummaryTotals> {
  const byCurrency = new Map<string, PersistedCalculationRecord[]>();
  for (const r of records) {
    const curr = r.result.currency || 'USD';
    const list = byCurrency.get(curr) || [];
    list.push(r);
    byCurrency.set(curr, list);
  }

  const output: Record<string, FinancialSummaryTotals> = {};

  for (const [currency, list] of byCurrency.entries()) {
    let grossCents = 0n;
    let platformFeeCents = 0n;
    let otherDeductionCents = 0n;
    let recoupedCents = 0n;
    let netCents = 0n;
    let totalCalculatedPayoutsCents = 0n;
    let totalConfirmedPaidCents = 0n;
    let allReconciled = true;

    const recipientAcc = new Map<
      string,
      { calculated: bigint; confirmed: bigint; pending: bigint }
    >();

    for (const rec of list) {
      const res = rec.result;
      if (!res.reconciliation_check.balanced || res.reconciliation_check.discrepancy !== '0.00') {
        allReconciled = false;
      }

      grossCents += parseCents(res.gross_revenue);
      recoupedCents += parseCents(res.total_recouped);
      netCents += parseCents(res.net_distributable_revenue);

      let recPlatform = 0n;
      let recOtherDed = 0n;
      let sawStepBreakdown = false;
      for (const step of res.steps || []) {
        if (step.type === 'platform_fee') {
          recPlatform += parseCents(step.deducted_or_allocated);
          sawStepBreakdown = true;
        } else if (step.type === 'deduction') {
          recOtherDed += parseCents(step.deducted_or_allocated);
          sawStepBreakdown = true;
        }
      }
      if (!sawStepBreakdown) {
        recPlatform = parseCents(res.total_fees_deducted);
      }
      platformFeeCents += recPlatform;
      otherDeductionCents += recOtherDed;

      const isPaid = rec.payout_status === 'PAYMENT_CONFIRMED';

      for (const [party, amtStr] of Object.entries(res.recipient_totals || {})) {
        const amt = parseCents(amtStr);
        totalCalculatedPayoutsCents += amt;
        if (isPaid) {
          totalConfirmedPaidCents += amt;
        }
        const currParty = recipientAcc.get(party) || {
          calculated: 0n,
          confirmed: 0n,
          pending: 0n,
        };
        currParty.calculated += amt;
        if (isPaid) {
          currParty.confirmed += amt;
        } else {
          currParty.pending += amt;
        }
        recipientAcc.set(party, currParty);
      }
    }

    const by_recipient: FinancialSummaryTotals['by_recipient'] = {};
    for (const [party, vals] of recipientAcc.entries()) {
      by_recipient[party] = {
        calculated: formatCents(vals.calculated),
        confirmed_paid: formatCents(vals.confirmed),
        pending_settlement: formatCents(vals.pending),
      };
    }

    output[currency] = {
      currency,
      calculations_count: list.length,
      total_gross_revenue: formatCents(grossCents),
      total_platform_fees: formatCents(platformFeeCents),
      total_other_deductions: formatCents(otherDeductionCents),
      total_recouped: formatCents(recoupedCents),
      total_net_distributable: formatCents(netCents),
      total_calculated_payouts: formatCents(totalCalculatedPayoutsCents),
      total_confirmed_paid: formatCents(totalConfirmedPaidCents),
      all_reconciled: allReconciled,
      by_recipient,
    };
  }

  return output;
}

function escapeCsvCell(value: unknown): string {
  const raw = String(value ?? '');
  // Guard against spreadsheet formula injection (=, +, -, @, tab, CR)
  const neutralized = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  if (/[",\n\r]/.test(neutralized)) {
    return `"${neutralized.replace(/"/g, '""')}"`;
  }
  return neutralized;
}

export function buildFinancialReportCsv(records: PersistedCalculationRecord[]): string {
  const allRecipients = Array.from(
    new Set(records.flatMap((r) => Object.keys(r.result.recipient_totals || {})))
  ).sort();

  const headers = [
    'Calculation ID',
    'Contract Code',
    'Contract Title',
    'Version',
    'Rules Hash',
    'Period Label',
    'Period Start',
    'Period End',
    'Currency',
    'Gross Revenue',
    'Fees Deducted',
    'Recouped',
    'Net Distributable',
    'Reconciliation Balanced',
    'Discrepancy',
    'Payout Status',
    'Payment Reference',
    'Calculated At',
    ...allRecipients.map((p) => `Recipient (${p})`),
  ];

  const lines = [headers.map(escapeCsvCell).join(',')];

  for (const r of records) {
    const row = [
      r.id,
      r.contract_code,
      r.contract_title,
      `v${r.version_number}`,
      r.rules_hash,
      r.period_label,
      r.period_start,
      r.period_end,
      r.result.currency,
      r.result.gross_revenue,
      r.result.total_fees_deducted,
      r.result.total_recouped,
      r.result.net_distributable_revenue,
      r.result.reconciliation_check.balanced ? 'YES' : 'NO',
      r.result.reconciliation_check.discrepancy,
      r.payout_status,
      r.payment_reference || '',
      r.calculated_at,
      ...allRecipients.map((p) => r.result.recipient_totals[p] ?? '0.00'),
    ];
    lines.push(row.map(escapeCsvCell).join(','));
  }

  return `${lines.join('\r\n')}\r\n`;
}

function escapePdfText(line: string): string {
  return line
    .replace(/[^\x20-\x7E]/g, '?')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

/**
 * Generates a valid multi-line PDF 1.4 payout statement with exact Python Decimal
 * calculations, clause citations, cent reconciliation, and explicit payout status.
 */
export function buildPayoutStatementPdfBuffer(
  record: PersistedCalculationRecord,
  orgName: string
): Buffer {
  const res = record.result;
  const currency = res.currency || 'USD';

  const lines: Array<{ text: string; bold?: boolean; size?: number }> = [
    { text: 'STREAMSPLIT AI — DETERMINISTIC PAYOUT STATEMENT', bold: true, size: 13 },
    { text: `Organisation: ${orgName}`, size: 10 },
    {
      text: `Statement ID: ${record.id} | Contract: ${record.contract_code} (v${record.version_number})`,
      size: 9,
    },
    { text: `Title: ${record.contract_title}`, size: 10 },
    {
      text: `Calculation Period: ${record.period_label} (${record.period_start} to ${record.period_end})`,
      size: 9,
    },
    { text: `Rules SHA-256: ${record.rules_hash}`, size: 8 },
    { text: `Calculated At: ${record.calculated_at} | Engine: Python Decimal ${res.engine_metadata.python_version}`, size: 8 },
    { text: '--------------------------------------------------------------------------------', size: 9 },
    {
      text:
        record.payout_status === 'PAYMENT_CONFIRMED'
          ? `PAYOUT STATUS: PAYMENT_CONFIRMED (External Ref: ${record.payment_reference || 'Recorded'})`
          : `PAYOUT STATUS: ${record.payout_status} — CALCULATED STATEMENT ONLY (NO TRANSFER EXECUTED)`,
      bold: true,
      size: 9,
    },
    { text: '--------------------------------------------------------------------------------', size: 9 },
    { text: '1. WATERFALL SUMMARY', bold: true, size: 10 },
    { text: `   Gross Revenue:              ${currency} ${res.gross_revenue}`, size: 9 },
    { text: `   Total Fees & Deductions:    ${currency} ${res.total_fees_deducted}`, size: 9 },
    { text: `   Recoupment Applied:         ${currency} ${res.total_recouped}`, size: 9 },
    { text: `   Net Distributable Revenue:  ${currency} ${res.net_distributable_revenue}`, size: 9 },
    { text: `   Threshold Basis / Rounding: ${res.threshold_basis_applied.toUpperCase()} / ${res.rounding_mode}`, size: 9 },
    { text: '', size: 8 },
    { text: '2. RECIPIENT PAYOUT BREAKDOWN', bold: true, size: 10 },
  ];

  for (const [party, amt] of Object.entries(res.recipient_totals || {})) {
    lines.push({
      text: `   ${party.padEnd(28, ' ')} ${currency} ${amt}`,
      size: 9,
    });
  }

  lines.push({ text: '', size: 8 });
  lines.push({ text: '3. WATERFALL EXECUTION STEPS & CLAUSE CITATIONS', bold: true, size: 10 });
  for (const step of res.steps || []) {
    lines.push({
      text: `   Step ${step.step} [${step.source_clause}] ${step.label}: allocated ${currency} ${step.deducted_or_allocated} | rem ${currency} ${step.remaining_pool}`,
      size: 8,
    });
  }

  lines.push({ text: '', size: 8 });
  lines.push({ text: '4. CENT RECONCILIATION PROOF', bold: true, size: 10 });
  lines.push({
    text: `   Sum of Allocations: ${currency} ${res.reconciliation_check.sum_all_allocations} | Gross: ${currency} ${res.reconciliation_check.gross_revenue}`,
    size: 9,
  });
  lines.push({
    text: `   Discrepancy: ${currency} ${res.reconciliation_check.discrepancy} | Balanced: ${res.reconciliation_check.balanced ? 'TRUE' : 'FALSE'}`,
    bold: true,
    size: 9,
  });

  // Render into PDF page content streams (max ~52 lines per page cleanly)
  const ops: string[] = ['BT'];
  let y = 752;
  for (const line of lines.slice(0, 56)) {
    const font = line.bold ? '/F2' : '/F1';
    const size = line.size || 9;
    ops.push(`${font} ${size} Tf`);
    ops.push(`1 0 0 1 48 ${y} Tm`);
    ops.push(`(${escapePdfText(line.text)}) Tj`);
    y -= size + 4;
    if (y < 48) break;
  }
  ops.push('ET');
  const streamContent = ops.join('\n');

  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>\nendobj\n',
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Courier-Bold >>\nendobj\n',
    `6 0 obj\n<< /Length ${Buffer.byteLength(streamContent, 'utf-8')} >>\nstream\n${streamContent}\nendstream\nendobj\n`,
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
