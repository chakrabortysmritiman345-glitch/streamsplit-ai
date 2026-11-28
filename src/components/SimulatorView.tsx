import React, { useEffect, useMemo, useState } from 'react';
import { Calculator, CheckCircle2, Lock, RefreshCw, ShieldAlert } from 'lucide-react';
import type {
  CalculationInput,
  CalculationResult,
  RoundingMode,
  WaterfallRulesGraph,
} from '../types/streamsplit';

interface SimulatorViewProps {
  rulesGraph: WaterfallRulesGraph | null;
  simInput: CalculationInput;
  setSimInput: React.Dispatch<React.SetStateAction<CalculationInput>>;
  simResult: CalculationResult | null;
  sensitivity: Array<{
    gross_revenue: string;
    net_distributable: string;
    recipient_totals: Record<string, string>;
    total_recouped: string;
  }>;
  running: boolean;
  error: string | null;
  onSimulate: (input: CalculationInput, sensitivityPoints: string[]) => void;
  onCommitCalculation: (input: CalculationInput) => void;
  onGoToRules: () => void;
}

const PARTY_COLORS: Record<string, string> = {
  Creator: 'bg-[#00D9E8]',
  Studio_A: 'bg-[#36A8B9]',
  Studio: 'bg-[#36A8B9]',
  Payment_Gateway: 'bg-amber-400',
  Platform_Fee: 'bg-amber-400',
  Platform: 'bg-amber-400',
};

const FALLBACK_PALETTE = ['bg-emerald-400', 'bg-sky-400', 'bg-indigo-400', 'bg-teal-300'];

export const SimulatorView: React.FC<SimulatorViewProps> = ({
  rulesGraph,
  simInput,
  setSimInput,
  simResult,
  sensitivity,
  running,
  error,
  onSimulate,
  onCommitCalculation,
  onGoToRules,
}) => {
  const [sliderGross, setSliderGross] = useState<number>(
    Number.parseFloat(simInput.gross_revenue) || 6000
  );

  useEffect(() => {
    const parsed = Number.parseFloat(simInput.gross_revenue);
    if (!Number.isNaN(parsed)) {
      setSliderGross(parsed);
    }
  }, [simInput.gross_revenue]);

  const recoupmentRecipients = useMemo(() => {
    if (!rulesGraph) return [];
    const seen = new Set<string>();
    for (const r of rulesGraph.rules) {
      if (r.type === 'recoupment' && r.recipient) {
        seen.add(r.recipient);
      }
    }
    return Array.from(seen);
  }, [rulesGraph]);

  const sensitivityPoints = useMemo(() => {
    const base = Math.max(1000, Number.parseFloat(simInput.gross_revenue) || 6000);
    return [
      (base * 0.25).toFixed(2),
      (base * 0.5).toFixed(2),
      base.toFixed(2),
      (base * 1.5).toFixed(2),
      (base * 2.5).toFixed(2),
    ];
  }, [simInput.gross_revenue]);

  if (!rulesGraph || !rulesGraph.approved || rulesGraph.needs_human_review) {
    return (
      <div className="ss-surface rounded-xl p-12 text-center space-y-4">
        <div className="inline-flex items-center justify-center w-11 h-11 rounded-xl bg-amber-500/12 border border-amber-400/25 text-amber-400">
          <Lock className="w-5 h-5" />
        </div>
        <div className="space-y-1">
          <h2 className="font-display text-base font-semibold text-white">
            Python Decimal Engine Locked Until Rules Are Approved
          </h2>
          <p className="text-xs text-[#9BB7D0] max-w-lg mx-auto">
            StreamSplit AI strictly refuses to execute unapproved or ambiguous financial rules. Review and lock the Waterfall Rules Graph first.
          </p>
        </div>
        <button
          type="button"
          onClick={onGoToRules}
          className="px-4 py-2 text-xs rounded-lg ss-btn-primary cursor-pointer"
        >
          Review & Approve Rules Graph
        </button>
      </div>
    );
  }

  const maxSlider = Math.max(50000, Math.ceil((sliderGross * 1.5) / 5000) * 5000);

  const handleRun = (nextInput: CalculationInput) => {
    onSimulate(nextInput, sensitivityPoints);
  };

  const partyEntries = simResult ? Object.entries(simResult.recipient_totals) : [];
  const totalGrossNum = simResult ? Number.parseFloat(simResult.gross_revenue) || 1 : 1;

  return (
    <div className="space-y-6">
      {/* Interactive What-If Controls */}
      <section className="ss-surface rounded-xl p-5 sm:p-6 space-y-5">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4 border-b border-[#36A8B9]/18 pb-4">
          <div>
            <h2 className="font-display text-base font-semibold text-white">
              Python Decimal Engine & What-If Simulator
            </h2>
            <p className="text-xs text-[#9BB7D0] mt-0.5">
              All allocations run through Python 3 <code className="font-mono text-[#00D9E8]">decimal.Decimal</code> with exact cent quantization and reconciliation checks.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              disabled={running}
              onClick={() => handleRun(simInput)}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg ss-btn-secondary whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 text-[#00D9E8] ${running ? 'animate-spin' : ''}`} />
              <span>Recalculate What-If</span>
            </button>
            <button
              type="button"
              disabled={running}
              onClick={() => onCommitCalculation(simInput)}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs rounded-lg ss-btn-primary whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
            >
              <Calculator className="w-3.5 h-3.5" />
              <span>Execute & Stamp to Ledger</span>
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-5">
          {/* Gross Revenue Slider + Input */}
          <div className="space-y-2 md:col-span-2">
            <div className="flex items-center justify-between text-xs">
              <label htmlFor="gross-input" className="font-medium text-[#C8DCEF]">
                Period Gross Revenue ({rulesGraph.currency})
              </label>
              <span className="font-mono text-[#7090AD] tabular-nums">
                Range: $0 – ${maxSlider.toLocaleString()}
              </span>
            </div>
            <div className="flex items-center gap-3">
              <input
                type="range"
                aria-label="Period Gross Revenue Slider"
                min={0}
                max={maxSlider}
                step={100}
                value={Math.min(sliderGross, maxSlider)}
                onChange={(e) => {
                  const val = Number(e.target.value).toFixed(2);
                  setSliderGross(Number(e.target.value));
                  const next = { ...simInput, gross_revenue: val };
                  setSimInput(next);
                }}
                onMouseUp={() => handleRun(simInput)}
                onTouchEnd={() => handleRun(simInput)}
                className="w-full accent-[#00D9E8] cursor-pointer"
              />
              <input
                id="gross-input"
                type="text"
                value={simInput.gross_revenue}
                onChange={(e) =>
                  setSimInput((prev) => ({ ...prev, gross_revenue: e.target.value }))
                }
                onBlur={() => handleRun(simInput)}
                className="w-32 px-3 py-1.5 font-mono text-xs text-right rounded-lg ss-input tabular-nums"
              />
            </div>
          </div>

          {/* Prior Cumulative Revenue */}
          <div className="space-y-2">
            <label htmlFor="prior-cum" className="block text-xs font-medium text-[#C8DCEF]">
              Prior Cumulative Basis ({rulesGraph.threshold_basis})
            </label>
            <input
              id="prior-cum"
              type="text"
              value={simInput.prior_cumulative_revenue}
              onChange={(e) =>
                setSimInput((prev) => ({ ...prev, prior_cumulative_revenue: e.target.value }))
              }
              onBlur={() => handleRun(simInput)}
              className="w-full px-3 py-1.5 font-mono text-xs text-right rounded-lg ss-input tabular-nums"
            />
          </div>

          {/* Rounding Mode */}
          <div className="space-y-2">
            <label htmlFor="rounding-mode" className="block text-xs font-medium text-[#C8DCEF]">
              Decimal Rounding Mode
            </label>
            <select
              id="rounding-mode"
              value={simInput.rounding_mode}
              onChange={(e) => {
                const next = {
                  ...simInput,
                  rounding_mode: e.target.value as RoundingMode,
                };
                setSimInput(next);
                handleRun(next);
              }}
              className="w-full px-3 py-1.5 font-mono text-xs rounded-lg ss-input"
            >
              <option value="ROUND_HALF_EVEN">ROUND_HALF_EVEN (Banker&apos;s)</option>
              <option value="ROUND_HALF_UP">ROUND_HALF_UP (Standard)</option>
            </select>
          </div>
        </div>

        {/* Prior Recouped Inputs */}
        {recoupmentRecipients.length > 0 && (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 pt-3 border-t border-[#36A8B9]/15">
            {recoupmentRecipients.map((rec) => (
              <div key={rec} className="flex items-center justify-between gap-3 text-xs">
                <label className="text-[#9BB7D0] font-medium">Prior Recouped ({rec})</label>
                <input
                  type="text"
                  value={simInput.prior_recouped_by_recipient[rec] ?? '0.00'}
                  onChange={(e) =>
                    setSimInput((prev) => ({
                      ...prev,
                      prior_recouped_by_recipient: {
                        ...prev.prior_recouped_by_recipient,
                        [rec]: e.target.value,
                      },
                    }))
                  }
                  onBlur={() => handleRun(simInput)}
                  className="w-28 px-2.5 py-1.5 font-mono text-right rounded-lg ss-input tabular-nums"
                />
              </div>
            ))}
          </div>
        )}
      </section>

      {error && (
        <div className="p-4 bg-rose-500/12 border border-rose-500/30 rounded-xl text-xs text-rose-200 flex items-center gap-2">
          <ShieldAlert className="w-4 h-4 shrink-0 text-rose-400" />
          <span>{error}</span>
        </div>
      )}

      {simResult && (
        <>
          {/* Summary Totals & Allocation Bar */}
          <section className="ss-surface rounded-xl p-5 sm:p-6 space-y-5">
            <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
              <div>
                <div className="text-xs text-[#7090AD]">Gross Revenue</div>
                <div className="text-xl font-mono font-semibold text-white mt-1 tabular-nums">
                  ${simResult.gross_revenue}
                </div>
              </div>
              <div>
                <div className="text-xs text-[#7090AD]">Platform Fees Deducted</div>
                <div className="text-xl font-mono font-semibold text-amber-400 mt-1 tabular-nums">
                  -${simResult.total_fees_deducted}
                </div>
              </div>
              <div>
                <div className="text-xs text-[#7090AD]">Recouped This Period</div>
                <div className="text-xl font-mono font-semibold text-[#C8DCEF] mt-1 tabular-nums">
                  ${simResult.total_recouped}
                </div>
              </div>
              {partyEntries.map(([party, amount]) => (
                <div key={party}>
                  <div className="text-xs text-[#7090AD]">{party} Total</div>
                  <div className="text-xl font-mono font-semibold text-[#00D9E8] mt-1 tabular-nums">
                    ${amount}
                  </div>
                </div>
              ))}
            </div>

            {/* Stacked Horizontal Allocation Bar */}
            <div className="space-y-2.5">
              <div className="h-3.5 w-full rounded-full overflow-hidden flex bg-[#071426]">
                {partyEntries.map(([party, amount], i) => {
                  const pct = Math.max(
                    0,
                    (Number.parseFloat(amount) / Math.max(0.01, totalGrossNum)) * 100
                  );
                  const color =
                    PARTY_COLORS[party] || FALLBACK_PALETTE[i % FALLBACK_PALETTE.length];
                  return (
                    <div
                      key={party}
                      style={{ width: `${pct}%` }}
                      className={`${color} h-full transition-all duration-200`}
                      title={`${party}: $${amount} (${pct.toFixed(1)}%)`}
                    />
                  );
                })}
              </div>
              <div className="flex flex-wrap items-center gap-5 text-xs text-[#9BB7D0]">
                {partyEntries.map(([party, amount], i) => {
                  const pct = (Number.parseFloat(amount) / Math.max(0.01, totalGrossNum)) * 100;
                  const color =
                    PARTY_COLORS[party] || FALLBACK_PALETTE[i % FALLBACK_PALETTE.length];
                  return (
                    <div key={party} className="flex items-center gap-2">
                      <span className={`w-2.5 h-2.5 rounded-xs ${color}`} />
                      <span className="font-medium text-white">{party}</span>
                      <span className="font-mono tabular-nums text-[#9BB7D0]">
                        ${amount} ({pct.toFixed(1)}%)
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Exact Reconciliation Strip */}
            <div className="pt-3 border-t border-[#36A8B9]/15 flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="flex items-center gap-2 text-emerald-300 font-medium">
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                <span>
                  Cent Reconciliation Balanced · Sum ${simResult.reconciliation_check.sum_all_allocations} = Gross ${simResult.reconciliation_check.gross_revenue} (Discrepancy ${simResult.reconciliation_check.discrepancy})
                </span>
              </div>
              <span className="font-mono text-[#7090AD]">
                Python {simResult.engine_metadata.python_version} · prec={simResult.engine_metadata.decimal_precision} · {simResult.threshold_basis_applied} basis
              </span>
            </div>
          </section>

          {/* Step-by-Step Waterfall Math Audit Table */}
          <section className="ss-surface rounded-xl overflow-hidden">
            <div className="px-5 py-4 border-b border-[#36A8B9]/18 flex items-center justify-between">
              <h3 className="font-display text-sm font-semibold text-white">
                Deterministic Waterfall Execution Trace
              </h3>
              <span className="text-xs font-mono text-[#7090AD] tabular-nums">
                {simResult.steps.length} sequential steps
              </span>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-[#36A8B9]/18 bg-[#071426]/65 text-[#9BB7D0] font-medium">
                    <th className="py-3 px-4">Step</th>
                    <th className="py-3 px-4">Rule & Formula</th>
                    <th className="py-3 px-4">Clause</th>
                    <th className="py-3 px-4 text-right">Input Pool</th>
                    <th className="py-3 px-4 text-right">Allocated</th>
                    <th className="py-3 px-4 text-right">Remaining</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#36A8B9]/12">
                  {simResult.steps.map((s) => (
                    <tr key={s.step} className="hover:bg-[#143352]/40 transition-colors">
                      <td className="py-3 px-4 font-mono text-[#00D9E8] tabular-nums align-top">
                        {String(s.step).padStart(2, '0')}
                      </td>
                      <td className="py-3 px-4 space-y-1 align-top">
                        <div className="font-semibold text-white">{s.label}</div>
                        <div className="font-mono text-[#C8DCEF]">{s.formula_expression}</div>
                        <div className="text-[#7090AD]">{s.notes}</div>
                      </td>
                      <td className="py-3 px-4 font-mono text-[#9BB7D0] whitespace-nowrap align-top">
                        {s.source_clause}
                      </td>
                      <td className="py-3 px-4 font-mono text-right text-[#C8DCEF] tabular-nums align-top">
                        ${s.input_pool}
                      </td>
                      <td className="py-3 px-4 font-mono text-right font-semibold text-[#00D9E8] tabular-nums align-top">
                        ${s.deducted_or_allocated}
                      </td>
                      <td className="py-3 px-4 font-mono text-right text-[#C8DCEF] tabular-nums align-top">
                        ${s.remaining_pool}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {/* What-If Sensitivity Matrix */}
          {sensitivity.length > 0 && (
            <section className="ss-surface rounded-xl overflow-hidden">
              <div className="px-5 py-4 border-b border-[#36A8B9]/18">
                <h3 className="font-display text-sm font-semibold text-white">
                  What-If Revenue Sensitivity Matrix (Python Decimal Batch)
                </h3>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-[#36A8B9]/18 bg-[#071426]/65 text-[#9BB7D0] font-medium">
                      <th className="py-3 px-4 text-right">Gross Revenue</th>
                      <th className="py-3 px-4 text-right">Net Distributable</th>
                      <th className="py-3 px-4 text-right">Recouped</th>
                      {partyEntries.map(([party]) => (
                        <th key={party} className="py-3 px-4 text-right">
                          {party}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#36A8B9]/12">
                    {sensitivity.map((row, idx) => (
                      <tr
                        key={idx}
                        className={`hover:bg-[#143352]/40 transition-colors ${
                          row.gross_revenue === simResult.gross_revenue
                            ? 'bg-[#00D9E8]/10 font-semibold'
                            : ''
                        }`}
                      >
                        <td className="py-2.5 px-4 font-mono text-right tabular-nums text-white">
                          ${row.gross_revenue}
                        </td>
                        <td className="py-2.5 px-4 font-mono text-right tabular-nums text-[#C8DCEF]">
                          ${row.net_distributable}
                        </td>
                        <td className="py-2.5 px-4 font-mono text-right tabular-nums text-[#9BB7D0]">
                          ${row.total_recouped}
                        </td>
                        {partyEntries.map(([party]) => (
                          <td
                            key={party}
                            className="py-2.5 px-4 font-mono text-right tabular-nums text-[#00D9E8]"
                          >
                            ${row.recipient_totals[party] ?? '0.00'}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
};
