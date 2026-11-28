import React, { useMemo, useState } from 'react';
import { CheckCircle2, Download, FileSpreadsheet, FileText, ShieldAlert } from 'lucide-react';
import type {
  ContractRecord,
  FinancialSummaryTotals,
  OrgRole,
  PayoutStatus,
  PersistedCalculationRecord,
} from '../types/streamsplit';
import { ConfirmDialog } from './ConfirmDialog';

interface FinancialReportsViewProps {
  contracts: ContractRecord[];
  calculations: PersistedCalculationRecord[];
  summariesByCurrency: Record<string, FinancialSummaryTotals>;
  loading: boolean;
  error: string | null;
  userRole: OrgRole;
  onDownloadCsv: (contractIdFilter: string) => Promise<void>;
  onDownloadPdfStatement: (calc: PersistedCalculationRecord) => Promise<void>;
  onUpdatePayoutStatus: (
    calcId: string,
    payout_status: PayoutStatus,
    payment_reference?: string
  ) => Promise<void>;
}

export const FinancialReportsView: React.FC<FinancialReportsViewProps> = ({
  contracts,
  calculations,
  summariesByCurrency,
  loading,
  error,
  userRole,
  onDownloadCsv,
  onDownloadPdfStatement,
  onUpdatePayoutStatus,
}) => {
  const [contractFilter, setContractFilter] = useState('ALL');
  const [periodFilter, setPeriodFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState<'ALL' | PayoutStatus>('ALL');
  const [exportingCsv, setExportingCsv] = useState(false);
  const [exportingPdfId, setExportingPdfId] = useState<string | null>(null);

  const [pendingAction, setPendingAction] = useState<{
    calc: PersistedCalculationRecord;
    targetStatus: PayoutStatus;
  } | null>(null);
  const [statusBusy, setStatusBusy] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);

  const canManagePayouts = userRole === 'ADMIN' || userRole === 'FINANCE';

  const filteredCalcs = useMemo(() => {
    const p = periodFilter.trim().toLowerCase();
    return calculations.filter((c) => {
      if (contractFilter !== 'ALL' && c.contract_record_id !== contractFilter) return false;
      if (statusFilter !== 'ALL' && c.payout_status !== statusFilter) return false;
      if (p && !c.period_label.toLowerCase().includes(p)) return false;
      return true;
    });
  }, [calculations, contractFilter, statusFilter, periodFilter]);

  const currencies = Object.keys(summariesByCurrency);
  const primaryCurrency = currencies[0] || 'USD';
  const summary = summariesByCurrency[primaryCurrency];

  return (
    <div className="space-y-6">
      {/* Header & Filters */}
      <section className="ss-surface rounded-xl p-5 sm:p-6 space-y-5">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
          <div className="space-y-1">
            <h1 className="font-display text-xl font-bold text-white">
              Financial Reports & Payout Statements
            </h1>
            <p className="text-xs text-[#9BB7D0]">
              Deterministic Python Decimal summaries. Calculated payouts are strictly distinguished from confirmed external transfers.
            </p>
          </div>
          <button
            type="button"
            disabled={exportingCsv || calculations.length === 0}
            onClick={async () => {
              setExportingCsv(true);
              try {
                await onDownloadCsv(contractFilter);
              } finally {
                setExportingCsv(false);
              }
            }}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs rounded-lg ss-btn-primary whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
          >
            <FileSpreadsheet className="w-3.5 h-3.5" />
            <span>{exportingCsv ? 'Exporting CSV...' : 'Download CSV Report'}</span>
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 pt-4 border-t border-[#36A8B9]/15">
          <select
            value={contractFilter}
            onChange={(e) => setContractFilter(e.target.value)}
            aria-label="Filter reports by contract"
            className="px-3 py-2 text-xs rounded-lg ss-input"
          >
            <option value="ALL">All Contracts</option>
            {contracts.map((c) => (
              <option key={c.id} value={c.id}>
                {c.contract_code} — {c.title}
              </option>
            ))}
          </select>

          <input
            type="text"
            value={periodFilter}
            onChange={(e) => setPeriodFilter(e.target.value)}
            aria-label="Filter by period"
            placeholder="Filter period (e.g. 2026-11)..."
            className="px-3 py-2 text-xs rounded-lg ss-input"
          />

          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as 'ALL' | PayoutStatus)}
            aria-label="Filter reports by payout status"
            className="px-3 py-2 text-xs rounded-lg ss-input"
          >
            <option value="ALL">All Payout Statuses</option>
            <option value="CALCULATED">CALCULATED (Unpaid)</option>
            <option value="PENDING_SETTLEMENT">PENDING_SETTLEMENT</option>
            <option value="PAYMENT_CONFIRMED">PAYMENT_CONFIRMED</option>
          </select>
        </div>
      </section>

      {error && (
        <div className="p-4 bg-rose-500/12 border border-rose-500/30 rounded-xl text-xs text-rose-200">
          {error}
        </div>
      )}

      {/* Aggregated Deterministic Summary */}
      {summary && (
        <section className="ss-surface rounded-xl p-5 sm:p-6 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="font-display text-sm font-semibold text-white">
              Aggregated Period Summary ({summary.currency})
            </h2>
            <span
              className={`inline-flex items-center gap-1.5 text-xs font-mono ${
                summary.all_reconciled ? 'text-emerald-400' : 'text-rose-400'
              }`}
            >
              {summary.all_reconciled ? (
                <CheckCircle2 className="w-3.5 h-3.5" />
              ) : (
                <ShieldAlert className="w-3.5 h-3.5" />
              )}
              <span>
                {summary.all_reconciled
                  ? '100% Python Decimal Cent Reconciled ($0.00 discrepancy)'
                  : 'Reconciliation variance detected'}
              </span>
            </span>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-4 border-t border-[#36A8B9]/15 pt-4 text-xs">
            <div>
              <div className="text-[#7090AD]">Gross Revenue</div>
              <div className="font-mono font-semibold text-white mt-1 text-sm tabular-nums">
                ${summary.total_gross_revenue}
              </div>
            </div>
            <div>
              <div className="text-[#7090AD]">Platform Fees</div>
              <div className="font-mono font-semibold text-white mt-1 text-sm tabular-nums">
                ${summary.total_platform_fees}
              </div>
            </div>
            <div>
              <div className="text-[#7090AD]">Other Deductions</div>
              <div className="font-mono font-semibold text-white mt-1 text-sm tabular-nums">
                ${summary.total_other_deductions}
              </div>
            </div>
            <div>
              <div className="text-[#7090AD]">Recoupment</div>
              <div className="font-mono font-semibold text-white mt-1 text-sm tabular-nums">
                ${summary.total_recouped}
              </div>
            </div>
            <div>
              <div className="text-[#7090AD]">Net Distributable</div>
              <div className="font-mono font-semibold text-[#00D9E8] mt-1 text-sm tabular-nums">
                ${summary.total_net_distributable}
              </div>
            </div>
            <div>
              <div className="text-[#7090AD]">Confirmed Paid</div>
              <div className="font-mono font-semibold text-emerald-400 mt-1 text-sm tabular-nums">
                ${summary.total_confirmed_paid} / ${summary.total_calculated_payouts}
              </div>
            </div>
          </div>

          {/* Recipient-Level Breakdown */}
          {Object.keys(summary.by_recipient).length > 0 && (
            <div className="border-t border-[#36A8B9]/15 pt-4 overflow-x-auto">
              <div className="text-xs font-medium text-[#C8DCEF] mb-2.5">
                Recipient-Level Payout Breakdown
              </div>
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-[#36A8B9]/18 bg-[#071426]/65 text-[#9BB7D0] font-medium">
                    <th className="py-2.5 px-3.5">Recipient / Fee Pool</th>
                    <th className="py-2.5 px-3.5 text-right">Python Calculated</th>
                    <th className="py-2.5 px-3.5 text-right">Pending Settlement</th>
                    <th className="py-2.5 px-3.5 text-right">Confirmed Paid</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#36A8B9]/12">
                  {Object.entries(summary.by_recipient).map(([party, vals]) => (
                    <tr key={party} className="hover:bg-[#143352]/40 transition-colors">
                      <td className="py-2.5 px-3.5 font-mono font-medium text-white">{party}</td>
                      <td className="py-2.5 px-3.5 font-mono text-right tabular-nums text-white">
                        ${vals.calculated}
                      </td>
                      <td className="py-2.5 px-3.5 font-mono text-right tabular-nums text-amber-400">
                        ${vals.pending_settlement}
                      </td>
                      <td className="py-2.5 px-3.5 font-mono text-right tabular-nums text-emerald-400">
                        ${vals.confirmed_paid}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {/* Calculation History Table */}
      <section className="ss-surface rounded-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-[#36A8B9]/18 flex items-center justify-between">
          <h2 className="font-display text-sm font-semibold text-white">
            Persisted Python Decimal Settlement History
          </h2>
          <span className="text-xs font-mono text-[#7090AD] tabular-nums">
            {filteredCalcs.length} record(s)
          </span>
        </div>

        {loading ? (
          <div className="p-8 space-y-3 animate-pulse">
            <div className="h-4 bg-[#143352] rounded w-1/3" />
            <div className="h-4 bg-[#143352] rounded w-full" />
          </div>
        ) : filteredCalcs.length === 0 ? (
          <div className="p-12 text-center space-y-2">
            <FileText className="w-6 h-6 text-[#7090AD] mx-auto" />
            <p className="text-sm font-medium text-white">No persisted settlement calculations yet</p>
            <p className="text-xs text-[#9BB7D0] max-w-md mx-auto">
              Approve a compiled contract and run a Python Decimal settlement period inside Simulation or the contract workspace to generate auditable statements.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-[#36A8B9]/18 bg-[#071426]/65 text-[#9BB7D0] font-medium">
                  <th className="py-3 px-4">Contract & Period</th>
                  <th className="py-3 px-4 text-right">Gross</th>
                  <th className="py-3 px-4 text-right">Fees</th>
                  <th className="py-3 px-4 text-right">Recouped</th>
                  <th className="py-3 px-4 text-right">Net Pool</th>
                  <th className="py-3 px-4">Payout Status</th>
                  <th className="py-3 px-4 text-right">Statements & Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#36A8B9]/12">
                {filteredCalcs.map((c) => (
                  <tr key={c.id} className="hover:bg-[#143352]/40 transition-colors">
                    <td className="py-3.5 px-4">
                      <div className="font-semibold text-white">
                        {c.contract_code} · v{c.version_number}
                      </div>
                      <div className="font-mono text-[#7090AD] mt-0.5">
                        Period {c.period_label} ({c.period_start} to {c.period_end})
                      </div>
                    </td>
                    <td className="py-3.5 px-4 font-mono text-right tabular-nums text-white">
                      ${c.result.gross_revenue}
                    </td>
                    <td className="py-3.5 px-4 font-mono text-right tabular-nums text-[#C8DCEF]">
                      ${c.result.total_fees_deducted}
                    </td>
                    <td className="py-3.5 px-4 font-mono text-right tabular-nums text-[#C8DCEF]">
                      ${c.result.total_recouped}
                    </td>
                    <td className="py-3.5 px-4 font-mono text-right tabular-nums font-semibold text-[#00D9E8]">
                      ${c.result.net_distributable_revenue}
                    </td>
                    <td className="py-3.5 px-4">
                      <div
                        className={`font-mono font-semibold ${
                          c.payout_status === 'PAYMENT_CONFIRMED'
                            ? 'text-emerald-400'
                            : c.payout_status === 'PENDING_SETTLEMENT'
                              ? 'text-amber-400'
                              : 'text-[#C8DCEF]'
                        }`}
                      >
                        {c.payout_status}
                      </div>
                      <div className="font-mono text-[#7090AD] mt-0.5">
                        {c.payment_reference
                          ? `Ref: ${c.payment_reference}`
                          : 'Calculated only — not transferred'}
                      </div>
                    </td>
                    <td className="py-3.5 px-4 text-right space-x-2 whitespace-nowrap">
                      <button
                        type="button"
                        disabled={exportingPdfId === c.id}
                        onClick={async () => {
                          setExportingPdfId(c.id);
                          try {
                            await onDownloadPdfStatement(c);
                          } finally {
                            setExportingPdfId(null);
                          }
                        }}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-lg ss-btn-secondary cursor-pointer"
                      >
                        <Download className="w-3.5 h-3.5 text-[#00D9E8]" />
                        <span>{exportingPdfId === c.id ? 'PDF...' : 'PDF Statement'}</span>
                      </button>

                      {canManagePayouts && c.payout_status !== 'PAYMENT_CONFIRMED' && (
                        <>
                          {c.payout_status === 'CALCULATED' && (
                            <button
                              type="button"
                              onClick={() => {
                                setStatusError(null);
                                setPendingAction({ calc: c, targetStatus: 'PENDING_SETTLEMENT' });
                              }}
                              className="px-2.5 py-1.5 text-xs font-medium text-amber-200 bg-amber-500/15 border border-amber-400/30 hover:bg-amber-500/25 rounded-lg cursor-pointer"
                            >
                              Queue Settlement
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => {
                              setStatusError(null);
                              setPendingAction({ calc: c, targetStatus: 'PAYMENT_CONFIRMED' });
                            }}
                            className="px-2.5 py-1.5 text-xs rounded-lg ss-btn-primary cursor-pointer"
                          >
                            Confirm Paid
                          </button>
                        </>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <ConfirmDialog
        open={Boolean(pendingAction)}
        title={
          pendingAction?.targetStatus === 'PAYMENT_CONFIRMED'
            ? 'Confirm External Settlement Payment'
            : 'Queue Payout for Settlement'
        }
        description={
          pendingAction?.targetStatus === 'PAYMENT_CONFIRMED'
            ? `StreamSplit AI does not execute bank transfers directly. Only mark ${pendingAction?.calc.contract_code} (${pendingAction?.calc.period_label}) as PAYMENT_CONFIRMED after verifying an external ACH/wire/Stripe payout reference.`
            : `Mark ${pendingAction?.calc.contract_code} (${pendingAction?.calc.period_label}) as PENDING_SETTLEMENT for Finance disbursement.`
        }
        confirmLabel={
          pendingAction?.targetStatus === 'PAYMENT_CONFIRMED'
            ? 'Record Payment Confirmation'
            : 'Queue Settlement'
        }
        requireTextInput={
          pendingAction?.targetStatus === 'PAYMENT_CONFIRMED'
            ? {
                label: 'External Payment / Wire Reference ID (Required)',
                placeholder: 'e.g. STRIPE-PO-2026-11-0091',
                minLength: 3,
              }
            : undefined
        }
        busy={statusBusy}
        error={statusError}
        onCancel={() => setPendingAction(null)}
        onConfirm={async (refText) => {
          if (!pendingAction) return;
          setStatusBusy(true);
          setStatusError(null);
          try {
            await onUpdatePayoutStatus(
              pendingAction.calc.id,
              pendingAction.targetStatus,
              refText
            );
            setPendingAction(null);
          } catch (err) {
            setStatusError((err as Error).message);
          } finally {
            setStatusBusy(false);
          }
        }}
      />
    </div>
  );
};
