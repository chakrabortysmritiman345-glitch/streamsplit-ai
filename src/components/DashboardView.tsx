import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  BarChart3,
  Calculator,
  CheckCircle2,
  Clock,
  FileSpreadsheet,
  FileText,
  PieChart,
  ShieldAlert,
  ShieldCheck,
  Upload,
} from 'lucide-react';
import type {
  DashboardSummary,
  OrgRole,
  PersistedCalculationRecord,
  UserProfile,
} from '../types/streamsplit';

interface DashboardViewProps {
  summary: DashboardSummary | null;
  calculations: PersistedCalculationRecord[];
  ledgerVerification: {
    valid: boolean;
    total_entries: number;
    head_hash: string;
    broken_at_seq: number | null;
    reason: string;
  } | null;
  currentUser: UserProfile | null;
  loading: boolean;
  error: string | null;
  userRole: OrgRole;
  onOpenContract: (
    contractId: string,
    subTab?: 'compiler' | 'rules' | 'versions' | 'simulator' | 'auditor' | 'activity'
  ) => void;
  onNewContract: () => void;
  onOpenContracts: () => void;
  onOpenSimulation: () => void;
  onOpenAssurance: (tab?: 'approvals' | 'auditor' | 'ledger') => void;
  onOpenReports: () => void;
  onOpenActivity: () => void;
}

type ChartRange = 'ALL' | '30D' | '90D' | '1Y';

function formatCompactCurrency(value: number, currency = 'USD'): string {
  const sym = currency === 'USD' ? '$' : `${currency} `;
  if (Math.abs(value) >= 1_000_000) return `${sym}${(value / 1_000_000).toFixed(1)}M`;
  if (Math.abs(value) >= 1_000) return `${sym}${(value / 1_000).toFixed(value >= 10_000 ? 0 : 1)}k`;
  return `${sym}${value.toFixed(0)}`;
}

function formatEventTime(iso: string): string {
  const diffMs = Date.now() - new Date(iso).getTime();
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return 'Just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(iso).toLocaleDateString();
}

export const DashboardView: React.FC<DashboardViewProps> = ({
  summary,
  calculations,
  ledgerVerification,
  currentUser,
  loading,
  error,
  userRole,
  onOpenContract,
  onNewContract,
  onOpenContracts,
  onOpenSimulation,
  onOpenAssurance,
  onOpenReports,
  onOpenActivity,
}) => {
  const [chartRange, setChartRange] = useState<ChartRange>('ALL');
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);

  const firstName = useMemo(() => {
    const raw = currentUser?.name?.trim() || 'there';
    return raw.split(/\s+/)[0] || raw;
  }, [currentUser?.name]);

  // Build real time-series points strictly from persisted Python Decimal calculations
  const chartPoints = useMemo(() => {
    const now = Date.now();
    const rangeDays =
      chartRange === '30D' ? 30 : chartRange === '90D' ? 90 : chartRange === '1Y' ? 365 : null;

    const filtered = calculations
      .filter((c) => {
        if (!rangeDays) return true;
        const ts = new Date(c.calculated_at).getTime();
        return Number.isNaN(ts) || now - ts <= rangeDays * 86_400_000;
      })
      .sort((a, b) => a.period_label.localeCompare(b.period_label) || a.calculated_at.localeCompare(b.calculated_at));

    return filtered.map((c) => ({
      id: c.id,
      label: c.period_label,
      contractCode: c.contract_code,
      contractTitle: c.contract_title,
      gross: Number.parseFloat(c.result.gross_revenue) || 0,
      net: Number.parseFloat(c.result.net_distributable_revenue) || 0,
      grossStr: c.result.gross_revenue,
      netStr: c.result.net_distributable_revenue,
      payoutStatus: c.payout_status,
      currency: c.result.currency || 'USD',
    }));
  }, [calculations, chartRange]);

  if (loading && !summary) {
    return (
      <div className="space-y-6">
        <div className="h-14 w-72 rounded-xl bg-[#102A43]/70 animate-pulse" />
        <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
          {[1, 2, 3].map((i) => (
            <div key={i} className="ss-surface rounded-xl p-6 h-32 animate-pulse" />
          ))}
        </div>
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-6">
          <div className="xl:col-span-8 ss-surface rounded-xl h-72 animate-pulse" />
          <div className="xl:col-span-4 ss-surface rounded-xl h-72 animate-pulse" />
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="p-4 bg-rose-500/12 border border-rose-500/30 rounded-xl text-xs text-rose-200 flex items-center gap-2.5">
        <ShieldAlert className="w-4 h-4 shrink-0 text-rose-400" />
        <span>Failed to load dashboard summary: {error}</span>
      </div>
    );
  }

  if (!summary) return null;

  const currencies = Object.keys(summary.financial_totals_by_currency);
  const primaryCurrency = currencies[0] || 'USD';
  const primaryTotals = summary.financial_totals_by_currency[primaryCurrency];
  const canCreate = userRole === 'ADMIN' || userRole === 'FINANCE';

  const approvedCount = summary.status_counts.APPROVED + summary.status_counts.PROCESSED;
  const pendingCount = summary.status_counts.NEEDS_REVIEW + summary.status_counts.COMPILING;
  const draftCount = summary.status_counts.DRAFT;
  const issueCount = summary.status_counts.REJECTED + summary.status_counts.FAILED;
  const totalContracts = Math.max(0, summary.contracts_total);
  const healthPct =
    totalContracts > 0 ? Math.round((approvedCount / totalContracts) * 100) : 0;

  const auditHealthy =
    (ledgerVerification ? ledgerVerification.valid : true) &&
    (primaryTotals ? primaryTotals.all_reconciled : true);

  // Donut SVG math
  const donutRadius = 54;
  const donutCirc = 2 * Math.PI * donutRadius;
  const segments =
    totalContracts > 0
      ? [
          { key: 'approved', label: 'Approved & Active', count: approvedCount, color: '#00D9E8' },
          { key: 'pending', label: 'Requires Review', count: pendingCount, color: '#F59E0B' },
          { key: 'draft', label: 'Draft', count: draftCount, color: '#38BDF8' },
          { key: 'issues', label: 'Rejected / Failed', count: issueCount, color: '#F43F5E' },
        ]
      : [];

  let cumulativeOffset = 0;

  // Area Chart SVG math
  const svgW = 640;
  const svgH = 216;
  const padL = 56;
  const padR = 20;
  const padT = 18;
  const padB = 34;
  const plotW = svgW - padL - padR;
  const plotH = svgH - padT - padB;

  const maxYRaw = Math.max(...chartPoints.map((p) => p.gross), 100);
  const maxY = Math.ceil(maxYRaw / 1000) * 1000 || 1000;
  const yTicks = [0, maxY * 0.33, maxY * 0.66, maxY];

  const coords = chartPoints.map((pt, i) => {
    const x =
      chartPoints.length === 1
        ? padL + plotW / 2
        : padL + (i / (chartPoints.length - 1)) * plotW;
    const y = padT + plotH - (pt.gross / maxY) * plotH;
    const yNet = padT + plotH - (pt.net / maxY) * plotH;
    return { ...pt, x, y, yNet };
  });

  const linePath =
    coords.length >= 2
      ? coords
          .map((c, idx) => {
            if (idx === 0) return `M ${c.x} ${c.y}`;
            const prev = coords[idx - 1];
            const midX = (prev.x + c.x) / 2;
            return `C ${midX} ${prev.y}, ${midX} ${c.y}, ${c.x} ${c.y}`;
          })
          .join(' ')
      : '';

  const areaPath =
    coords.length >= 2
      ? `${linePath} L ${coords[coords.length - 1].x} ${padT + plotH} L ${coords[0].x} ${padT + plotH} Z`
      : '';

  const activePoint =
    hoveredIdx !== null && coords[hoveredIdx]
      ? coords[hoveredIdx]
      : coords.length > 0
        ? coords[coords.length - 1]
        : null;

  return (
    <div className="space-y-6">
      {/* 1. Welcome Header & Primary Context */}
      <section className="flex flex-col md:flex-row md:items-end justify-between gap-4 pt-1">
        <div className="space-y-1.5">
          <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-white">
            Welcome back, <span className="text-[#00D9E8]">{firstName}</span>
          </h1>
          <p className="text-sm text-[#9BB7D0]">
            {summary.org.name} · Deterministic Python Decimal revenue operations
            {summary.org.is_sandbox ? ' · Pilot Sandbox' : ''}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {canCreate && (
            <button
              type="button"
              onClick={onNewContract}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs rounded-lg ss-btn-primary whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Upload className="w-3.5 h-3.5" />
              <span>Upload Contract</span>
            </button>
          )}
          <button
            type="button"
            onClick={onOpenReports}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium rounded-lg ss-btn-secondary whitespace-nowrap shrink-0 cursor-pointer"
          >
            <FileSpreadsheet className="w-3.5 h-3.5 text-[#00D9E8]" />
            <span>View Reports</span>
          </button>
        </div>
      </section>

      {summary.org.is_sandbox && (
        <div className="bg-amber-500/10 border border-amber-400/25 rounded-xl px-4 py-3 text-xs text-amber-200 flex flex-wrap items-center justify-between gap-2">
          <span>
            <strong className="text-amber-100">Pilot Sandbox Workspace:</strong> Data in &ldquo;{summary.org.name}&rdquo; is isolated from production organisations. All displayed payouts are computed by Python Decimal.
          </span>
        </div>
      )}

      {/* 2. Essential Financial Summary (3 Focused KPI Cards) */}
      <section className="grid grid-cols-1 md:grid-cols-3 gap-5">
        {/* KPI 1: Total Revenue Processed */}
        <div className="ss-surface-interactive rounded-xl p-5 flex items-center justify-between gap-4">
          <div className="flex items-start gap-3.5 min-w-0">
            <div className="w-11 h-11 rounded-xl bg-[#00D9E8]/12 border border-[#00D9E8]/25 flex items-center justify-center shrink-0 text-[#00D9E8]">
              <BarChart3 className="w-5 h-5" />
            </div>
            <div className="min-w-0 space-y-1">
              <div className="text-xs text-[#9BB7D0]">
                Total Revenue Processed ({primaryCurrency})
              </div>
              <div className="text-2xl font-display font-bold text-white font-mono tabular-nums truncate">
                {primaryTotals ? `$${primaryTotals.total_gross_revenue}` : '$0.00'}
              </div>
              <div className="text-xs text-[#7090AD] font-mono tabular-nums">
                {primaryTotals
                  ? `Net $${primaryTotals.total_net_distributable} · ${primaryTotals.calculations_count} run${primaryTotals.calculations_count === 1 ? '' : 's'}`
                  : 'No settlement runs recorded'}
              </div>
            </div>
          </div>
        </div>

        {/* KPI 2: Contracts Processed */}
        <button
          type="button"
          onClick={onOpenContracts}
          className="text-left ss-surface-interactive rounded-xl p-5 flex items-center justify-between gap-4 cursor-pointer"
        >
          <div className="flex items-start gap-3.5 min-w-0">
            <div className="w-11 h-11 rounded-xl bg-[#36A8B9]/15 border border-[#36A8B9]/30 flex items-center justify-center shrink-0 text-[#36A8B9]">
              <FileText className="w-5 h-5" />
            </div>
            <div className="min-w-0 space-y-1">
              <div className="text-xs text-[#9BB7D0]">Organisation Contracts</div>
              <div className="text-2xl font-display font-bold text-white font-mono tabular-nums">
                {summary.contracts_total}
              </div>
              <div className="text-xs text-[#7090AD] font-mono tabular-nums">
                {approvedCount} approved · {pendingCount} review · {draftCount} draft
              </div>
            </div>
          </div>
          <ArrowRight className="w-4 h-4 text-[#7090AD] shrink-0" />
        </button>

        {/* KPI 3: Audit & Reconciliation Status */}
        <button
          type="button"
          onClick={() => onOpenAssurance('ledger')}
          className="text-left ss-surface-interactive rounded-xl p-5 flex items-center justify-between gap-4 cursor-pointer"
        >
          <div className="flex items-start gap-3.5 min-w-0">
            <div
              className={`w-11 h-11 rounded-xl flex items-center justify-center shrink-0 border ${
                auditHealthy
                  ? 'bg-emerald-500/12 border-emerald-400/25 text-emerald-400'
                  : 'bg-rose-500/12 border-rose-400/30 text-rose-400'
              }`}
            >
              {auditHealthy ? (
                <ShieldCheck className="w-5 h-5" />
              ) : (
                <ShieldAlert className="w-5 h-5" />
              )}
            </div>
            <div className="min-w-0 space-y-1">
              <div className="text-xs text-[#9BB7D0]">Audit & Reconciliation</div>
              <div
                className={`text-2xl font-display font-bold ${
                  auditHealthy ? 'text-[#00D9E8]' : 'text-rose-400'
                }`}
              >
                {auditHealthy ? 'Verified' : 'Attention'}
              </div>
              <div className="text-xs text-[#7090AD] font-mono tabular-nums">
                {ledgerVerification
                  ? `${ledgerVerification.total_entries} SHA-256 ledger entries`
                  : 'Chain ready'}
                {primaryTotals ? ` · Paid $${primaryTotals.total_confirmed_paid}` : ''}
              </div>
            </div>
          </div>
          <div
            className={`w-9 h-9 rounded-full flex items-center justify-center shrink-0 border ${
              auditHealthy
                ? 'border-[#00D9E8]/35 text-[#00D9E8] bg-[#00D9E8]/8'
                : 'border-rose-400/40 text-rose-400 bg-rose-500/10'
            }`}
          >
            {auditHealthy ? (
              <CheckCircle2 className="w-4 h-4" />
            ) : (
              <AlertTriangle className="w-4 h-4" />
            )}
          </div>
        </button>
      </section>

      {/* Pending Approvals Callout (Never Hide Critical Human Governance Gates) */}
      {summary.pending_approvals.length > 0 && (
        <section className="bg-amber-500/10 border border-amber-400/30 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-start gap-3">
            <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
            <div className="space-y-0.5">
              <div className="text-xs font-semibold text-amber-100">
                {summary.pending_approvals.length} compiled contract
                {summary.pending_approvals.length === 1 ? '' : 's'} awaiting human approval
              </div>
              <div className="text-xs text-amber-200/80">
                {summary.pending_approvals
                  .slice(0, 3)
                  .map((c) => `${c.contract_code} (${c.title})`)
                  .join(' · ')}
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => onOpenContract(summary.pending_approvals[0].id, 'rules')}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-lg ss-btn-primary whitespace-nowrap cursor-pointer"
            >
              <span>Review & Approve</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => onOpenAssurance('approvals')}
              className="px-3 py-2 text-xs font-medium rounded-lg ss-btn-secondary whitespace-nowrap cursor-pointer"
            >
              Open Queue
            </button>
          </div>
        </section>
      )}

      {/* 3. Revenue Overview & 4. Contract Health */}
      <section className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-stretch">
        {/* Revenue Overview Chart (8 cols) */}
        <div className="xl:col-span-8 ss-surface rounded-xl p-5 sm:p-6 flex flex-col justify-between gap-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <BarChart3 className="w-4 h-4 text-[#00D9E8]" />
              <div>
                <h2 className="font-display text-sm font-semibold text-white">Revenue Overview</h2>
                <p className="text-xs text-[#7090AD]">
                  Persisted Python Decimal gross & net distributable settlements
                </p>
              </div>
            </div>

            <div className="flex items-center gap-1 p-1 bg-[#071426] border border-[#36A8B9]/20 rounded-lg">
              {(['ALL', '30D', '90D', '1Y'] as const).map((r) => (
                <button
                  key={r}
                  type="button"
                  onClick={() => {
                    setChartRange(r);
                    setHoveredIdx(null);
                  }}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    chartRange === r
                      ? 'bg-[#00D9E8] text-[#051629] font-semibold'
                      : 'text-[#9BB7D0] hover:text-white'
                  }`}
                >
                  {r}
                </button>
              ))}
            </div>
          </div>

          {coords.length === 0 ? (
            <div className="flex-1 min-h-[210px] border border-dashed border-[#36A8B9]/25 rounded-xl flex flex-col items-center justify-center text-center p-6 space-y-3">
              <p className="text-sm font-medium text-white">No persisted settlement periods yet</p>
              <p className="text-xs text-[#9BB7D0] max-w-md">
                Approve a contract rules graph and execute a settlement period in the Simulation workspace to chart verified gross and net revenue here.
              </p>
              <button
                type="button"
                onClick={onOpenSimulation}
                className="px-3.5 py-2 text-xs rounded-lg ss-btn-secondary cursor-pointer"
              >
                Open What-If Simulator
              </button>
            </div>
          ) : (
            <div className="space-y-3">
              {/* Interactive Chart Readout Bar */}
              {activePoint && (
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs px-3.5 py-2 rounded-lg bg-[#071426]/80 border border-[#36A8B9]/18">
                  <div className="flex flex-wrap items-center gap-2 text-[#C8DCEF]">
                    <span className="font-mono font-semibold text-white">{activePoint.label}</span>
                    <span aria-hidden="true" className="text-[#7090AD]">·</span>
                    <span className="font-mono text-[#9BB7D0]">{activePoint.contractCode}</span>
                    <span aria-hidden="true" className="text-[#7090AD]">·</span>
                    <span className="text-[#7090AD]">{activePoint.payoutStatus}</span>
                  </div>
                  <div className="flex items-center gap-4 font-mono tabular-nums">
                    <span className="text-[#00D9E8] font-semibold">
                      Gross ${activePoint.grossStr}
                    </span>
                    <span className="text-emerald-400">
                      Net ${activePoint.netStr}
                    </span>
                  </div>
                </div>
              )}

              <div className="w-full overflow-x-auto">
                <svg
                  viewBox={`0 0 ${svgW} ${svgH}`}
                  className="w-full h-[216px] min-w-[420px]"
                  role="img"
                  aria-label="Revenue overview chart across persisted settlement periods"
                >
                  <defs>
                    <linearGradient id="ssRevenueFill" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#00D9E8" stopOpacity="0.32" />
                      <stop offset="100%" stopColor="#00D9E8" stopOpacity="0.01" />
                    </linearGradient>
                  </defs>

                  {/* Horizontal Gridlines & Y-Axis Labels */}
                  {yTicks.map((val, i) => {
                    const y = padT + plotH - (val / maxY) * plotH;
                    return (
                      <g key={i}>
                        <line
                          x1={padL}
                          x2={svgW - padR}
                          y1={y}
                          y2={y}
                          stroke="rgba(54, 168, 185, 0.14)"
                          strokeWidth="1"
                        />
                        <text
                          x={padL - 10}
                          y={y + 4}
                          textAnchor="end"
                          fill="#7090AD"
                          fontSize="10"
                          fontFamily="JetBrains Mono, monospace"
                        >
                          {formatCompactCurrency(val, primaryCurrency)}
                        </text>
                      </g>
                    );
                  })}

                  {/* Single-period bar vs multi-period smooth area curve */}
                  {coords.length === 1 ? (
                    <g>
                      <rect
                        x={coords[0].x - 36}
                        y={coords[0].y}
                        width={72}
                        height={Math.max(4, padT + plotH - coords[0].y)}
                        rx={6}
                        fill="url(#ssRevenueFill)"
                        stroke="#00D9E8"
                        strokeWidth="1.5"
                      />
                      <rect
                        x={coords[0].x + 44}
                        y={coords[0].yNet}
                        width={72}
                        height={Math.max(4, padT + plotH - coords[0].yNet)}
                        rx={6}
                        fill="rgba(52, 211, 153, 0.22)"
                        stroke="#34D399"
                        strokeWidth="1.5"
                      />
                      <text
                        x={coords[0].x}
                        y={padT + plotH + 18}
                        textAnchor="middle"
                        fill="#9BB7D0"
                        fontSize="10"
                        fontFamily="JetBrains Mono, monospace"
                      >
                        {coords[0].label} (Gross)
                      </text>
                      <text
                        x={coords[0].x + 80}
                        y={padT + plotH + 18}
                        textAnchor="middle"
                        fill="#34D399"
                        fontSize="10"
                        fontFamily="JetBrains Mono, monospace"
                      >
                        Net Pool
                      </text>
                    </g>
                  ) : (
                    <>
                      <path d={areaPath} fill="url(#ssRevenueFill)" />
                      <path
                        d={linePath}
                        fill="none"
                        stroke="#00D9E8"
                        strokeWidth="2.4"
                        strokeLinecap="round"
                      />
                      {coords.map((pt, idx) => {
                        const isActive =
                          hoveredIdx === idx ||
                          (hoveredIdx === null && idx === coords.length - 1);
                        return (
                          <g
                            key={pt.id}
                            className="cursor-pointer"
                            onMouseEnter={() => setHoveredIdx(idx)}
                            onMouseLeave={() => setHoveredIdx(null)}
                          >
                            <circle
                              cx={pt.x}
                              cy={pt.y}
                              r={isActive ? 5.5 : 3.5}
                              fill={isActive ? '#00D9E8' : '#0B2038'}
                              stroke="#00D9E8"
                              strokeWidth="2"
                            />
                            <text
                              x={pt.x}
                              y={padT + plotH + 20}
                              textAnchor="middle"
                              fill={isActive ? '#F8FAFC' : '#7090AD'}
                              fontSize="10"
                              fontFamily="JetBrains Mono, monospace"
                            >
                              {pt.label}
                            </text>
                          </g>
                        );
                      })}
                    </>
                  )}
                </svg>
              </div>
            </div>
          )}
        </div>

        {/* Contract Status Donut Card (4 cols) */}
        <div className="xl:col-span-4 ss-surface rounded-xl p-5 sm:p-6 flex flex-col justify-between gap-4">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <PieChart className="w-4 h-4 text-[#00D9E8]" />
              <h2 className="font-display text-sm font-semibold text-white">Contract Status</h2>
            </div>
            <button
              type="button"
              onClick={onOpenContracts}
              className="text-xs text-[#00D9E8] hover:text-white transition-colors cursor-pointer"
            >
              Directory
            </button>
          </div>

          {totalContracts === 0 ? (
            <div className="flex-1 flex flex-col items-center justify-center text-center py-8 space-y-2">
              <p className="text-sm font-medium text-white">No contracts yet</p>
              <p className="text-xs text-[#9BB7D0]">
                Upload a revenue-sharing contract to track approval health.
              </p>
            </div>
          ) : (
            <div className="flex flex-col sm:flex-row xl:flex-col 2xl:flex-row items-center justify-between gap-5 my-auto">
              <div className="relative w-36 h-36 shrink-0">
                <svg viewBox="0 0 140 140" className="w-full h-full -rotate-90">
                  <circle
                    cx="70"
                    cy="70"
                    r={donutRadius}
                    fill="none"
                    stroke="rgba(54, 168, 185, 0.14)"
                    strokeWidth="14"
                  />
                  {segments.map((seg) => {
                    if (seg.count <= 0) return null;
                    const segLen = (seg.count / totalContracts) * donutCirc;
                    const dashArray = `${Math.max(0, segLen - 2)} ${donutCirc}`;
                    const dashOffset = -cumulativeOffset;
                    cumulativeOffset += segLen;
                    return (
                      <circle
                        key={seg.key}
                        cx="70"
                        cy="70"
                        r={donutRadius}
                        fill="none"
                        stroke={seg.color}
                        strokeWidth="14"
                        strokeDasharray={dashArray}
                        strokeDashoffset={dashOffset}
                        strokeLinecap="butt"
                      />
                    );
                  })}
                </svg>
                <div className="absolute inset-0 flex flex-col items-center justify-center text-center">
                  <span className="font-display text-2xl font-bold text-white tabular-nums">
                    {healthPct}%
                  </span>
                  <span className="text-[11px] text-[#9BB7D0]">Approved</span>
                </div>
              </div>

              <div className="flex-1 w-full space-y-2.5 text-xs">
                {segments.map((seg) => (
                  <div
                    key={seg.key}
                    className="flex items-center justify-between gap-3 py-1 border-b border-[#36A8B9]/12 last:border-b-0"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className="w-2.5 h-2.5 rounded-full shrink-0"
                        style={{ backgroundColor: seg.color }}
                        aria-hidden="true"
                      />
                      <span className="text-[#C8DCEF] truncate">{seg.label}</span>
                    </div>
                    <span className="font-mono font-semibold text-white tabular-nums">
                      {seg.count}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {summary.recent_contracts.length > 0 && (
            <div className="pt-3 border-t border-[#36A8B9]/15 flex items-center justify-between gap-2 text-xs">
              <span className="text-[#7090AD] truncate">
                Latest: <strong className="text-[#C8DCEF] font-mono">{summary.recent_contracts[0].contract_code}</strong>
              </span>
              <button
                type="button"
                onClick={() => onOpenContract(summary.recent_contracts[0].id)}
                className="text-[#00D9E8] hover:text-white font-medium whitespace-nowrap shrink-0 cursor-pointer"
              >
                Open →
              </button>
            </div>
          )}
        </div>
      </section>

      {/* 5. Recent Activity & 6. Quick Actions */}
      <section className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-stretch">
        {/* Recent Activity (7 cols) */}
        <div className="xl:col-span-7 ss-surface rounded-xl overflow-hidden flex flex-col">
          <div className="px-5 py-4 border-b border-[#36A8B9]/15 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Clock className="w-4 h-4 text-[#00D9E8]" />
              <h2 className="font-display text-sm font-semibold text-white">Recent Activity</h2>
            </div>
            <button
              type="button"
              onClick={onOpenActivity}
              className="inline-flex items-center gap-1 text-xs font-medium text-[#00D9E8] hover:text-white transition-colors cursor-pointer"
            >
              <span>View All</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>

          {summary.recent_activity.length === 0 ? (
            <div className="p-8 text-center text-xs text-[#7090AD]">
              No organisation activity recorded yet.
            </div>
          ) : (
            <ul className="divide-y divide-[#36A8B9]/12 text-xs flex-1">
              {summary.recent_activity.slice(0, 5).map((evt) => {
                const isApproval = evt.event_type.includes('APPROVED');
                const isReject =
                  evt.event_type.includes('REJECTED') || evt.event_type.includes('FAILED');
                return (
                  <li
                    key={evt.id}
                    className="px-5 py-3.5 flex items-start justify-between gap-4 hover:bg-[#143352]/45 transition-colors"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`font-mono text-[11px] font-semibold ${
                            isApproval
                              ? 'text-emerald-400'
                              : isReject
                                ? 'text-rose-400'
                                : 'text-[#00D9E8]'
                          }`}
                        >
                          {evt.event_type.replace(/_/g, ' ')}
                        </span>
                        {evt.contract_code && (
                          <>
                            <span className="text-[#7090AD]" aria-hidden="true">·</span>
                            <span className="font-mono text-[#C8DCEF]">{evt.contract_code}</span>
                          </>
                        )}
                      </div>
                      <p className="text-[#E2EEF8] leading-relaxed">{evt.summary}</p>
                      <div className="text-[11px] font-mono text-[#7090AD]">
                        {evt.actor_email} · {evt.actor_role}
                      </div>
                    </div>
                    <span className="font-mono text-[11px] text-[#7090AD] whitespace-nowrap shrink-0 tabular-nums">
                      {formatEventTime(evt.timestamp)}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {/* Quick Actions (5 cols) */}
        <div className="xl:col-span-5 ss-surface rounded-xl p-5 sm:p-6 flex flex-col justify-between gap-4">
          <div className="space-y-1">
            <h2 className="font-display text-sm font-semibold text-white">Quick Actions</h2>
            <p className="text-xs text-[#7090AD]">
              Direct entry into verified StreamSplit workflows
            </p>
          </div>

          <div className="grid grid-cols-2 gap-3.5">
            <button
              type="button"
              onClick={canCreate ? onNewContract : onOpenContracts}
              className="group p-4 rounded-xl bg-[#0B2038]/80 border border-[#36A8B9]/22 hover:border-[#00D9E8]/50 hover:bg-[#13314E]/80 transition-colors flex flex-col items-center justify-center text-center gap-2.5 cursor-pointer"
            >
              <div className="w-10 h-10 rounded-lg bg-[#00D9E8]/12 text-[#00D9E8] flex items-center justify-center">
                {canCreate ? <Upload className="w-4 h-4" /> : <FileText className="w-4 h-4" />}
              </div>
              <span className="text-xs font-semibold text-white">
                {canCreate ? 'Upload Contract' : 'Browse Contracts'}
              </span>
            </button>

            <button
              type="button"
              onClick={onOpenSimulation}
              className="group p-4 rounded-xl bg-[#0B2038]/80 border border-[#36A8B9]/22 hover:border-[#00D9E8]/50 hover:bg-[#13314E]/80 transition-colors flex flex-col items-center justify-center text-center gap-2.5 cursor-pointer"
            >
              <div className="w-10 h-10 rounded-lg bg-[#00D9E8]/12 text-[#00D9E8] flex items-center justify-center">
                <Calculator className="w-4 h-4" />
              </div>
              <span className="text-xs font-semibold text-white">Run Simulation</span>
            </button>

            <button
              type="button"
              onClick={() => onOpenAssurance('ledger')}
              className="group p-4 rounded-xl bg-[#0B2038]/80 border border-[#36A8B9]/22 hover:border-[#00D9E8]/50 hover:bg-[#13314E]/80 transition-colors flex flex-col items-center justify-center text-center gap-2.5 cursor-pointer"
            >
              <div className="w-10 h-10 rounded-lg bg-[#00D9E8]/12 text-[#00D9E8] flex items-center justify-center">
                <ShieldCheck className="w-4 h-4" />
              </div>
              <span className="text-xs font-semibold text-white">Verify Audit</span>
            </button>

            <button
              type="button"
              onClick={onOpenReports}
              className="group p-4 rounded-xl bg-[#0B2038]/80 border border-[#36A8B9]/22 hover:border-[#00D9E8]/50 hover:bg-[#13314E]/80 transition-colors flex flex-col items-center justify-center text-center gap-2.5 cursor-pointer"
            >
              <div className="w-10 h-10 rounded-lg bg-[#00D9E8]/12 text-[#00D9E8] flex items-center justify-center">
                <FileSpreadsheet className="w-4 h-4" />
              </div>
              <span className="text-xs font-semibold text-white">View Reports</span>
            </button>
          </div>

          <div className="pt-3 border-t border-[#36A8B9]/15 flex items-center justify-between text-xs text-[#7090AD]">
            <span>Confirmed Paid ({primaryCurrency})</span>
            <span className="font-mono font-semibold text-emerald-400 tabular-nums">
              {primaryTotals ? `$${primaryTotals.total_confirmed_paid}` : '$0.00'}
            </span>
          </div>
        </div>
      </section>
    </div>
  );
};
