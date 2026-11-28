import React, { useState } from 'react';
import { AlertTriangle, ArrowDown, CheckCircle2, Code2, Lock, ShieldCheck } from 'lucide-react';
import type { WaterfallRulesGraph } from '../types/streamsplit';

interface RulesGraphViewProps {
  rulesGraph: WaterfallRulesGraph | null;
  approving: boolean;
  approveError: string | null;
  onApprove: (resolutions: {
    threshold_basis?: 'gross' | 'net';
    deduction_order_status?: 'explicit';
    ambiguity_resolutions?: Record<string, string>;
  }) => void;
  onGoToSimulator: () => void;
  onGoToCompiler: () => void;
}

export const RulesGraphView: React.FC<RulesGraphViewProps> = ({
  rulesGraph,
  approving,
  approveError,
  onApprove,
  onGoToSimulator,
  onGoToCompiler,
}) => {
  const [selectedThresholdBasis, setSelectedThresholdBasis] = useState<'gross' | 'net' | null>(null);
  const [confirmedDeductionOrder, setConfirmedDeductionOrder] = useState(false);
  const [ambiguityChoices, setAmbiguityChoices] = useState<Record<string, string>>({});
  const [showRawJson, setShowRawJson] = useState(false);

  if (!rulesGraph) {
    return (
      <div className="ss-surface rounded-xl p-12 text-center space-y-3">
        <h2 className="font-display text-base font-semibold text-white">
          No Waterfall Rules Graph Compiled
        </h2>
        <p className="text-xs text-[#9BB7D0] max-w-md mx-auto">
          Compile a revenue-sharing contract first to inspect the structured Waterfall Rules Graph and resolve ambiguities.
        </p>
        <button
          type="button"
          onClick={onGoToCompiler}
          className="px-4 py-2 text-xs rounded-lg ss-btn-primary cursor-pointer"
        >
          Open Document Compiler
        </button>
      </div>
    );
  }

  const effectiveThresholdBasis =
    rulesGraph.threshold_basis !== 'requires_confirmation'
      ? rulesGraph.threshold_basis
      : selectedThresholdBasis;

  const needsThresholdChoice = rulesGraph.threshold_basis === 'requires_confirmation';
  const needsDeductionConfirm = rulesGraph.deduction_order_status === 'requires_confirmation';

  const otherBlockingAmbiguities = (rulesGraph.ambiguities || []).filter(
    (a) =>
      a.field !== 'threshold_basis' &&
      a.field !== 'deduction_order' &&
      a.severity === 'blocking' &&
      !a.resolved_value
  );
  const allOtherBlockingResolved = otherBlockingAmbiguities.every((a) =>
    Boolean(ambiguityChoices[a.id])
  );

  const canApprove =
    !rulesGraph.approved &&
    (!needsThresholdChoice || selectedThresholdBasis !== null) &&
    (!needsDeductionConfirm || confirmedDeductionOrder) &&
    allOtherBlockingResolved;

  return (
    <div className="space-y-6">
      {/* Header & Status Summary */}
      <section className="ss-surface rounded-xl p-5">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2 text-xs text-[#7090AD]">
              <span className="font-mono font-semibold text-white">{rulesGraph.contract_id}</span>
              <span aria-hidden="true">·</span>
              <span>{rulesGraph.currency}</span>
              {rulesGraph.effective_date && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>Effective {rulesGraph.effective_date}</span>
                </>
              )}
              <span aria-hidden="true">·</span>
              <span>Threshold basis: {rulesGraph.threshold_basis}</span>
              <span aria-hidden="true">·</span>
              <span className={rulesGraph.approved ? 'text-emerald-400 font-semibold' : 'text-amber-400 font-semibold'}>
                {rulesGraph.approved ? 'Approved & Locked' : 'Pending Human Approval'}
              </span>
            </div>
            <h2 className="font-display text-lg font-semibold text-white">
              {rulesGraph.contract_title}
            </h2>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={() => setShowRawJson((v) => !v)}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg ss-btn-secondary whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Code2 className="w-3.5 h-3.5 text-[#00D9E8]" />
              <span>{showRawJson ? 'View Visual Graph' : 'Inspect JSON Graph'}</span>
            </button>

            {rulesGraph.approved && (
              <button
                type="button"
                onClick={onGoToSimulator}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs rounded-lg ss-btn-primary whitespace-nowrap shrink-0 cursor-pointer"
              >
                <span>Open Python Decimal Simulator</span>
              </button>
            )}
          </div>
        </div>
      </section>

      {/* Human Confirmation & Ambiguity Resolution Gate */}
      {!rulesGraph.approved && (
        <section className="ss-surface rounded-xl p-5 space-y-5 border-amber-400/35">
          <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-3 border-b border-[#36A8B9]/18 pb-4">
            <div className="flex items-start gap-2.5">
              <AlertTriangle className="w-5 h-5 text-amber-400 shrink-0 mt-0.5" />
              <div>
                <h3 className="font-display text-sm font-semibold text-white">
                  Human Validation & Approval Gate Required
                </h3>
                <p className="text-xs text-[#9BB7D0] mt-0.5">
                  Unapproved or ambiguous rules cannot execute in the Python Decimal engine. Review and confirm all items below to lock the rules hash.
                </p>
              </div>
            </div>
          </div>

          {/* Threshold Basis Confirmation */}
          {needsThresholdChoice && (
            <div className="space-y-2.5">
              <div className="text-xs font-semibold text-white">
                1. Confirm Tier Threshold Basis (Ambiguous in contract)
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <button
                  type="button"
                  onClick={() => setSelectedThresholdBasis('gross')}
                  className={`text-left p-3.5 rounded-lg border transition-colors cursor-pointer ${
                    selectedThresholdBasis === 'gross'
                      ? 'border-[#00D9E8] bg-[#00D9E8]/10'
                      : 'border-[#36A8B9]/22 bg-[#071426]/65 hover:border-[#00D9E8]/40'
                  }`}
                >
                  <div className="text-xs font-semibold text-white">Gross Revenue Thresholds</div>
                  <p className="text-xs text-[#9BB7D0] mt-1">
                    Evaluate tier bounds against cumulative Gross Receipts prior to platform fee deductions.
                  </p>
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedThresholdBasis('net')}
                  className={`text-left p-3.5 rounded-lg border transition-colors cursor-pointer ${
                    selectedThresholdBasis === 'net'
                      ? 'border-[#00D9E8] bg-[#00D9E8]/10'
                      : 'border-[#36A8B9]/22 bg-[#071426]/65 hover:border-[#00D9E8]/40'
                  }`}
                >
                  <div className="text-xs font-semibold text-white">Net Revenue Thresholds</div>
                  <p className="text-xs text-[#9BB7D0] mt-1">
                    Evaluate tier bounds against cumulative Net Revenue after deducting platform & gateway fees.
                  </p>
                </button>
              </div>
            </div>
          )}

          {/* Deduction Order / Conflict Confirmation */}
          {(needsDeductionConfirm || rulesGraph.conflicting_clauses.length > 0) && (
            <div className="space-y-3">
              <div className="text-xs font-semibold text-white">
                Conflicting Clauses & Deduction Order Confirmation
              </div>
              {rulesGraph.conflicting_clauses.map((c, idx) => (
                <div
                  key={idx}
                  className="p-3 bg-rose-500/12 border border-rose-500/30 rounded-lg text-xs text-rose-100 space-y-1"
                >
                  <div className="font-semibold text-rose-300">
                    Conflict: {c.clause_a} vs. {c.clause_b}
                  </div>
                  <p>{c.conflict_summary}</p>
                </div>
              ))}
              {needsDeductionConfirm && (
                <label className="flex items-start gap-2.5 p-3 border border-[#36A8B9]/25 bg-[#071426]/60 rounded-lg cursor-pointer hover:border-[#00D9E8]/40">
                  <input
                    type="checkbox"
                    checked={confirmedDeductionOrder}
                    onChange={(e) => setConfirmedDeductionOrder(e.target.checked)}
                    className="mt-0.5 accent-[#00D9E8]"
                  />
                  <span className="text-xs text-[#C8DCEF]">
                    I confirm the sequential execution priority order shown in Steps 1–{rulesGraph.rules.length} below overrides conflicting wording for deterministic settlement.
                  </span>
                </label>
              )}
            </div>
          )}

          {/* Additional Ambiguities */}
          {rulesGraph.ambiguities
            .filter((a) => a.field !== 'threshold_basis' && a.field !== 'deduction_order')
            .map((amb) => (
              <div key={amb.id} className="space-y-2 border-t border-[#36A8B9]/15 pt-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-white">
                    {amb.title} ({amb.field}) ·{' '}
                    <span className={amb.severity === 'blocking' ? 'text-rose-400' : 'text-amber-400'}>
                      {amb.severity === 'blocking' ? 'Blocking' : 'Warning'}
                    </span>
                  </span>
                  <span className="text-xs font-mono text-[#7090AD]">{amb.source_clauses.join(', ')}</span>
                </div>
                <p className="text-xs text-[#9BB7D0]">{amb.description}</p>
                {amb.options.length > 0 ? (
                  <div className="flex flex-wrap gap-2">
                    {amb.options.map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() =>
                          setAmbiguityChoices((prev) => ({ ...prev, [amb.id]: opt.value }))
                        }
                        className={`px-3 py-2 text-xs rounded-lg border transition-colors cursor-pointer text-left ${
                          ambiguityChoices[amb.id] === opt.value
                            ? 'border-[#00D9E8] bg-[#00D9E8]/12 text-white font-medium'
                            : 'border-[#36A8B9]/22 bg-[#071426]/65 text-[#C8DCEF] hover:border-[#00D9E8]/40'
                        }`}
                      >
                        <div>{opt.label}</div>
                        {opt.impact_summary && (
                          <div className="text-[11px] text-[#9BB7D0] mt-0.5">{opt.impact_summary}</div>
                        )}
                      </button>
                    ))}
                  </div>
                ) : (
                  <p className="text-xs text-amber-300 font-medium">
                    Recommended resolution: {amb.recommended_resolution}
                  </p>
                )}
              </div>
            ))}

          {approveError && (
            <div className="p-3 border border-rose-500/30 bg-rose-500/12 rounded-lg text-xs text-rose-200">
              {approveError}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-4 pt-3 border-t border-[#36A8B9]/15">
            <span className="text-xs text-[#7090AD]">
              Locking generates a cryptographic SHA-256 rules hash and records an approval entry in the audit ledger.
            </span>
            <button
              type="button"
              disabled={!canApprove || approving}
              onClick={() =>
                onApprove({
                  threshold_basis: effectiveThresholdBasis || undefined,
                  deduction_order_status: needsDeductionConfirm ? 'explicit' : undefined,
                  ambiguity_resolutions: ambiguityChoices,
                })
              }
              className="inline-flex items-center gap-2 px-4 py-2 text-xs rounded-lg ss-btn-primary whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Lock className="w-3.5 h-3.5" />
              <span>{approving ? 'Locking Rules...' : 'Approve & Lock Rules Graph'}</span>
            </button>
          </div>
        </section>
      )}

      {rulesGraph.approved && (
        <div className="bg-emerald-500/10 border border-emerald-400/30 rounded-xl px-5 py-3.5 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-2.5 text-xs text-emerald-200">
            <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0" />
            <span>
              Rules Graph locked for Python Decimal execution · SHA-256:{' '}
              <span className="font-mono font-medium text-white">
                {rulesGraph.rules_hash?.slice(0, 16)}…
              </span>
            </span>
          </div>
          <span className="text-xs text-emerald-300/80 font-mono">
            {rulesGraph.approved_at ? new Date(rulesGraph.approved_at).toLocaleString() : ''}
          </span>
        </div>
      )}

      {/* Visual Graph vs Raw JSON */}
      {showRawJson ? (
        <section className="bg-[#071426] border border-[#36A8B9]/22 text-[#E2EEF8] rounded-xl p-5 overflow-x-auto">
          <pre className="font-mono text-xs leading-relaxed">
            {JSON.stringify(rulesGraph, null, 2)}
          </pre>
        </section>
      ) : (
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
          {/* Left: Waterfall Graph Nodes */}
          <div className="xl:col-span-8 space-y-3">
            {rulesGraph.rules.map((rule, idx) => (
              <React.Fragment key={`${rule.rule_id || rule.step}-${rule.type}`}>
                <div className="ss-surface rounded-xl p-5 space-y-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5">
                      <span className="font-mono text-xs font-semibold text-[#00D9E8] tabular-nums">
                        {rule.rule_id || `RULE-${String(rule.step).padStart(2, '0')}`} · STEP{' '}
                        {String(rule.step).padStart(2, '0')}
                      </span>
                      <h4 className="font-display text-sm font-semibold text-white">{rule.label}</h4>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-xs font-mono text-[#7090AD]">
                      <span>{rule.type}</span>
                      <span aria-hidden="true">·</span>
                      <span>Priority {rule.deduction_priority}</span>
                      <span aria-hidden="true">·</span>
                      <span>Confidence: {rule.confidence}</span>
                      <span aria-hidden="true">·</span>
                      <span className="text-[#C8DCEF] font-medium">{rule.source_clause}</span>
                    </div>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 py-3 border-y border-[#36A8B9]/15 text-xs">
                    <div>
                      <div className="text-[#7090AD]">Recipient / Party</div>
                      <div className="font-mono font-medium text-white mt-0.5">{rule.recipient}</div>
                    </div>
                    {rule.rate !== null && (
                      <div>
                        <div className="text-[#7090AD]">Rate / Basis</div>
                        <div className="font-mono font-medium text-white mt-0.5 tabular-nums">
                          {(Number(rule.rate) * 100).toFixed(2)}% ({rule.deduction_basis || 'gross'})
                        </div>
                      </div>
                    )}
                    {rule.cap !== null && (
                      <div>
                        <div className="text-[#7090AD]">Recoupment Cap</div>
                        <div className="font-mono font-medium text-white mt-0.5 tabular-nums">
                          ${rule.cap}
                        </div>
                      </div>
                    )}
                    {(rule.lower_bound !== null || rule.upper_bound !== null) && (
                      <div>
                        <div className="text-[#7090AD]">Threshold ({rule.threshold_basis})</div>
                        <div className="font-mono font-medium text-white mt-0.5 tabular-nums">
                          ${rule.lower_bound ?? '0.00'} – {rule.upper_bound ? `$${rule.upper_bound}` : '∞'}
                        </div>
                      </div>
                    )}
                    {rule.creator_share !== null && rule.studio_share !== null && (
                      <div>
                        <div className="text-[#7090AD]">Split Ratio</div>
                        <div className="font-mono font-medium text-[#00D9E8] mt-0.5 tabular-nums">
                          {(Number(rule.creator_share) * 100).toFixed(0)}% Creator /{' '}
                          {(Number(rule.studio_share) * 100).toFixed(0)}% Partner
                        </div>
                      </div>
                    )}
                    <div>
                      <div className="text-[#7090AD]">Review Flag</div>
                      <div
                        className={`font-medium mt-0.5 ${
                          rule.requires_human_review ? 'text-amber-400' : 'text-emerald-400'
                        }`}
                      >
                        {rule.requires_human_review ? 'Needs Review' : 'Verified'}
                      </div>
                    </div>
                  </div>

                  {/* Supporting Clause Excerpt */}
                  <div className="text-xs text-[#9BB7D0] italic leading-relaxed">
                    &ldquo;{rule.clause_excerpt}&rdquo;
                  </div>

                  {/* Structured Rule Explanation */}
                  {rule.explanation && (
                    <div className="bg-[#071426]/65 border border-[#36A8B9]/15 rounded-lg p-3.5 grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                      <div>
                        <div className="font-semibold text-[#E2EEF8]">Clause Meaning</div>
                        <p className="text-[#9BB7D0] mt-0.5 leading-relaxed">{rule.explanation.meaning}</p>
                      </div>
                      <div>
                        <div className="font-semibold text-[#E2EEF8]">Waterfall Impact</div>
                        <p className="text-[#9BB7D0] mt-0.5 leading-relaxed">{rule.explanation.waterfall_impact}</p>
                      </div>
                      <div>
                        <div className="font-semibold text-[#E2EEF8]">Supporting Clause</div>
                        <p className="text-[#00D9E8] font-mono mt-0.5">{rule.explanation.supporting_clause}</p>
                      </div>
                      <div>
                        <div className="font-semibold text-[#E2EEF8]">Uncertainty</div>
                        <p
                          className={`mt-0.5 leading-relaxed ${
                            rule.explanation.uncertainty ? 'text-amber-300 font-medium' : 'text-[#7090AD]'
                          }`}
                        >
                          {rule.explanation.uncertainty || 'None identified'}
                        </p>
                      </div>
                    </div>
                  )}
                </div>
                {idx < rulesGraph.rules.length - 1 && (
                  <div className="flex justify-center text-[#36A8B9]">
                    <ArrowDown className="w-4 h-4" />
                  </div>
                )}
              </React.Fragment>
            ))}
          </div>

          {/* Right: Definitions, Relationships, Guarantees, Readiness */}
          <div className="xl:col-span-4 space-y-5">
            <section className="ss-surface rounded-xl p-5 space-y-3">
              <h3 className="font-display text-sm font-semibold text-white">
                Revenue Definitions & Scope
              </h3>
              <div className="space-y-2.5 text-xs">
                <div>
                  <div className="font-medium text-[#C8DCEF]">Gross Revenue</div>
                  <p className="text-[#9BB7D0] mt-0.5 leading-relaxed">
                    {rulesGraph.revenue_definition.gross_definition}
                  </p>
                </div>
                <div className="border-t border-[#36A8B9]/12 pt-2.5">
                  <div className="font-medium text-[#C8DCEF]">Net Revenue</div>
                  <p className="text-[#9BB7D0] mt-0.5 leading-relaxed">
                    {rulesGraph.revenue_definition.net_definition}
                  </p>
                </div>
                {rulesGraph.revenue_definition.exclusions?.length > 0 && (
                  <div className="border-t border-[#36A8B9]/12 pt-2.5">
                    <div className="font-medium text-[#C8DCEF]">Revenue Exclusions</div>
                    <p className="text-[#9BB7D0] mt-0.5 leading-relaxed">
                      {rulesGraph.revenue_definition.exclusions.join(' · ')}
                    </p>
                  </div>
                )}
                <div className="border-t border-[#36A8B9]/12 pt-2.5">
                  <div className="font-medium text-[#C8DCEF]">Refunds & Chargebacks</div>
                  <p className="text-[#9BB7D0] mt-0.5 leading-relaxed">
                    {rulesGraph.revenue_definition.refunds_chargebacks_policy}
                  </p>
                </div>
                <div className="text-[#7090AD] font-mono pt-1">
                  Source: {rulesGraph.revenue_definition.source_clause}
                </div>
              </div>
            </section>

            {(rulesGraph.clause_relationships?.length > 0 ||
              rulesGraph.amendments_and_overrides?.length > 0) && (
              <section className="ss-surface rounded-xl p-5 space-y-3">
                <h3 className="font-display text-sm font-semibold text-white">
                  Clause Relationships & Overrides
                </h3>

                {rulesGraph.amendments_and_overrides?.length > 0 && (
                  <div className="space-y-2">
                    {rulesGraph.amendments_and_overrides.map((am, i) => (
                      <div
                        key={i}
                        className="p-3 bg-[#071426]/65 border border-[#36A8B9]/18 rounded-lg text-xs space-y-1"
                      >
                        <div className="flex items-center justify-between gap-2 font-mono">
                          <span className="font-semibold text-white">
                            {am.amendment_clause} → {am.overrides_clause}
                          </span>
                          <span
                            className={
                              am.resolution_status === 'applied'
                                ? 'text-emerald-400 font-semibold'
                                : 'text-rose-400 font-semibold'
                            }
                          >
                            {am.resolution_status}
                          </span>
                        </div>
                        <p className="text-[#9BB7D0]">{am.effect_summary}</p>
                      </div>
                    ))}
                  </div>
                )}

                {rulesGraph.clause_relationships?.length > 0 && (
                  <ul className="divide-y divide-[#36A8B9]/12 text-xs">
                    {rulesGraph.clause_relationships.map((rel) => (
                      <li key={rel.id} className="py-2 space-y-1">
                        <div className="font-mono text-[#00D9E8] font-medium">
                          {rel.source_clause} · {rel.relationship_type} · {rel.target_clause}
                        </div>
                        <p className="text-[#9BB7D0]">{rel.explanation}</p>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            )}

            <section className="ss-surface rounded-xl p-5 space-y-3">
              <h3 className="font-display text-sm font-semibold text-white">
                Payment Conditions & Guarantees
              </h3>

              {rulesGraph.minimum_guarantees?.length > 0 && (
                <div className="space-y-2 border-b border-[#36A8B9]/12 pb-2.5 text-xs">
                  <div className="font-medium text-[#C8DCEF]">Minimum Guarantees</div>
                  {rulesGraph.minimum_guarantees.map((mg, i) => (
                    <div key={i} className="flex items-center justify-between font-mono text-white">
                      <span>
                        {mg.recipient} ({mg.period})
                      </span>
                      <span>
                        ${mg.amount} · {mg.source_clause}
                      </span>
                    </div>
                  ))}
                </div>
              )}

              {rulesGraph.payment_conditions.length === 0 ? (
                <p className="text-xs text-[#7090AD]">
                  No minimum payout thresholds or holdbacks extracted.
                </p>
              ) : (
                <ul className="divide-y divide-[#36A8B9]/12 text-xs">
                  {rulesGraph.payment_conditions.map((pc, i) => (
                    <li key={i} className="py-2 space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-white">{pc.schedule || 'Settlement Rule'}</span>
                        <span className="font-mono text-[#7090AD]">{pc.source_clause}</span>
                      </div>
                      <p className="text-[#9BB7D0]">{pc.condition}</p>
                      {pc.minimum_payout && (
                        <div className="font-mono text-[#00D9E8]">Min payout: ${pc.minimum_payout}</div>
                      )}
                    </li>
                  ))}
                </ul>
              )}

              {rulesGraph.termination_conditions?.length > 0 && (
                <div className="border-t border-[#36A8B9]/12 pt-2.5 text-xs space-y-1">
                  <div className="font-medium text-[#C8DCEF]">Termination Conditions</div>
                  {rulesGraph.termination_conditions.map((tc, i) => (
                    <p key={i} className="text-[#9BB7D0]">
                      {tc}
                    </p>
                  ))}
                </div>
              )}
            </section>

            <section className="ss-surface rounded-xl p-5 space-y-2 text-xs">
              <div className="flex items-center gap-2 font-semibold text-white">
                <CheckCircle2 className="w-4 h-4 text-[#00D9E8]" />
                <span>Deterministic Engine Readiness</span>
              </div>
              <p className="text-[#9BB7D0] leading-relaxed">
                {rulesGraph.approved
                  ? 'Rules are locked and verified. Python Decimal calculations will cite these exact steps and clause references.'
                  : 'Complete the Human Validation Gate above to unlock the Python Decimal Calculation Engine and Webhook Auditor.'}
              </p>
            </section>
          </div>
        </div>
      )}
    </div>
  );
};
