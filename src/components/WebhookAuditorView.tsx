import React, { useEffect, useState } from 'react';
import { AlertOctagon, CheckCircle2, Loader2, Lock, SearchCheck } from 'lucide-react';
import type {
  ExampleContract,
  WaterfallRulesGraph,
  WebhookAuditResult,
  WebhookPayload,
} from '../types/streamsplit';

interface WebhookAuditorViewProps {
  rulesGraph: WaterfallRulesGraph | null;
  activeExample: ExampleContract | null;
  allExamples: ExampleContract[];
  auditResult: WebhookAuditResult | null;
  auditing: boolean;
  auditError: string | null;
  onRunAudit: (webhook: WebhookPayload) => void;
  onGoToRules: () => void;
}

const DEFAULT_FALLBACK_WEBHOOK: WebhookPayload = {
  webhook_id: 'evt_CustomSettlement_001',
  provider: 'Stripe Connect',
  event_type: 'payout.settled',
  timestamp: '2026-11-26T18:00:00Z',
  currency: 'USD',
  gross_reported: '6000.00',
  fees_reported: '300.00',
  net_reported: '5700.00',
  prior_cumulative_revenue: '0.00',
  prior_recouped_by_recipient: { Studio_A: '0.00' },
  payouts_reported: {
    Payment_Gateway: '300.00',
    Studio_A: '2760.00',
    Creator: '2940.00',
  },
  raw_notes: 'Simulated payment webhook with fee and tier variance.',
};

export const WebhookAuditorView: React.FC<WebhookAuditorViewProps> = ({
  rulesGraph,
  activeExample,
  allExamples,
  auditResult,
  auditing,
  auditError,
  onRunAudit,
  onGoToRules,
}) => {
  const presets = activeExample?.sample_webhooks.length
    ? activeExample.sample_webhooks
    : allExamples.flatMap((ex) => ex.sample_webhooks);

  const [payloadText, setPayloadText] = useState<string>(() =>
    JSON.stringify(presets[0]?.payload || DEFAULT_FALLBACK_WEBHOOK, null, 2)
  );
  const [jsonError, setJsonError] = useState<string | null>(null);

  useEffect(() => {
    if (activeExample?.sample_webhooks?.[0]) {
      setPayloadText(JSON.stringify(activeExample.sample_webhooks[0].payload, null, 2));
      setJsonError(null);
    }
  }, [activeExample]);

  if (!rulesGraph || !rulesGraph.approved || rulesGraph.needs_human_review) {
    return (
      <div className="ss-surface rounded-xl p-12 text-center space-y-4">
        <div className="inline-flex items-center justify-center w-11 h-11 rounded-xl bg-amber-500/12 border border-amber-400/25 text-amber-400">
          <Lock className="w-5 h-5" />
        </div>
        <div className="space-y-1">
          <h2 className="font-display text-base font-semibold text-white">
            Webhook Auditor Requires an Approved Rules Graph
          </h2>
          <p className="text-xs text-[#9BB7D0] max-w-lg mx-auto">
            Approve and lock the Waterfall Rules Graph before auditing payment webhooks against deterministic Python Decimal payouts.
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

  const handleSubmitAudit = () => {
    setJsonError(null);
    try {
      const parsed = JSON.parse(payloadText) as WebhookPayload;
      if (!parsed.gross_reported || !parsed.payouts_reported) {
        setJsonError('Webhook JSON must include gross_reported and payouts_reported.');
        return;
      }
      onRunAudit(parsed);
    } catch (e) {
      setJsonError(`Invalid JSON syntax: ${(e as Error).message}`);
    }
  };

  return (
    <div className="space-y-6">
      {/* Preset Webhook Selector */}
      <section className="ss-surface rounded-xl p-5 sm:p-6 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
          <div>
            <h2 className="font-display text-base font-semibold text-white">
              Gemini 4 Hydrogen Webhook Auditor
            </h2>
            <p className="text-xs text-[#9BB7D0] mt-0.5">
              Compare incoming payment gateway webhooks against Python Decimal expected payouts and diagnose discrepancies with contract clause citations.
            </p>
          </div>
          <span className="text-xs font-mono text-[#7090AD]">
            Auditor: Gemini 4 Hydrogen · Math Truth: Python Decimal
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          {presets.slice(0, 3).map((preset) => (
            <button
              key={preset.id}
              type="button"
              onClick={() => {
                setPayloadText(JSON.stringify(preset.payload, null, 2));
                setJsonError(null);
              }}
              className="text-left p-3.5 bg-[#071426]/65 border border-[#36A8B9]/22 rounded-xl hover:border-[#00D9E8]/45 hover:bg-[#143352]/55 transition-colors cursor-pointer"
            >
              <div className="text-xs font-semibold text-white">{preset.label}</div>
              <p className="text-xs text-[#9BB7D0] mt-1 leading-relaxed">{preset.description}</p>
            </button>
          ))}
        </div>
      </section>

      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        {/* Left: Editable Webhook JSON */}
        <section className="xl:col-span-5 ss-surface rounded-xl overflow-hidden">
          <div className="px-5 py-3.5 border-b border-[#36A8B9]/18 bg-[#071426]/65 flex items-center justify-between">
            <h3 className="font-display text-sm font-semibold text-white">
              Webhook Payload (JSON)
            </h3>
            <span className="text-xs font-mono text-[#7090AD]">Editable</span>
          </div>

          <textarea
            value={payloadText}
            onChange={(e) => setPayloadText(e.target.value)}
            rows={18}
            aria-label="Webhook JSON Payload"
            className="w-full p-4 font-mono text-xs leading-relaxed text-[#E2EEF8] bg-[#071426]/55 focus:outline-none resize-y min-h-[380px]"
          />

          {jsonError && (
            <div className="px-4 py-2.5 bg-rose-500/12 border-t border-rose-500/30 text-xs text-rose-200">
              {jsonError}
            </div>
          )}

          <div className="px-5 py-3.5 border-t border-[#36A8B9]/18 bg-[#071426]/65 flex items-center justify-between gap-4">
            <span className="text-xs font-mono text-[#7090AD]">Contract {rulesGraph.contract_id}</span>
            <button
              type="button"
              disabled={auditing}
              onClick={handleSubmitAudit}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs rounded-lg ss-btn-primary whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
            >
              {auditing ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>Auditing Webhook...</span>
                </>
              ) : (
                <>
                  <SearchCheck className="w-3.5 h-3.5" />
                  <span>Audit Webhook</span>
                </>
              )}
            </button>
          </div>
        </section>

        {/* Right: Audit Report */}
        <div className="xl:col-span-7 space-y-5">
          {auditError && (
            <div className="p-4 bg-rose-500/12 border border-rose-500/30 rounded-xl text-xs text-rose-200">
              {auditError}
            </div>
          )}

          {!auditResult && !auditing && !auditError && (
            <div className="ss-surface rounded-xl p-12 text-center space-y-2">
              <p className="text-sm font-medium text-white">Ready to Audit Payment Webhook</p>
              <p className="text-xs text-[#9BB7D0]">
                Select a preset webhook or edit the JSON payload, then click Audit Webhook to compare against Python Decimal math.
              </p>
            </div>
          )}

          {auditing && (
            <div className="ss-surface rounded-xl p-6 space-y-3">
              <div className="h-4 bg-[#143352] rounded animate-pulse w-1/2" />
              <div className="h-4 bg-[#143352] rounded animate-pulse w-full" />
              <div className="h-4 bg-[#143352] rounded animate-pulse w-4/5" />
              <p className="text-xs text-[#9BB7D0] pt-2">
                Running Python Decimal expected payout and Gemini 4 Hydrogen discrepancy diagnostics...
              </p>
            </div>
          )}

          {auditResult && !auditing && (
            <>
              {/* Audit Verdict Banner */}
              <section
                className={`border rounded-xl p-5 space-y-3 ${
                  auditResult.status === 'MATCHED'
                    ? 'bg-emerald-500/10 border-emerald-400/30'
                    : 'bg-rose-500/10 border-rose-500/30'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5">
                    {auditResult.status === 'MATCHED' ? (
                      <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0" />
                    ) : (
                      <AlertOctagon className="w-5 h-5 text-rose-400 shrink-0" />
                    )}
                    <div>
                      <div className="text-sm font-semibold text-white">
                        {auditResult.status === 'MATCHED'
                          ? 'Webhook Verified — Exact Match'
                          : 'Discrepancy Detected'}
                      </div>
                      <div className="text-xs font-mono text-[#9BB7D0]">
                        {auditResult.audit_id} · {auditResult.provider} · {auditResult.webhook_id}
                      </div>
                    </div>
                  </div>
                  <div className="text-right font-mono text-xs">
                    <div className="text-[#9BB7D0]">Pool Variance</div>
                    <div
                      className={`text-sm font-semibold tabular-nums ${
                        auditResult.net_variance === '0.00' ? 'text-emerald-400' : 'text-rose-400'
                      }`}
                    >
                      ${auditResult.net_variance}
                    </div>
                  </div>
                </div>
                <p className="text-xs leading-relaxed text-[#E2EEF8]">
                  {auditResult.executive_summary}
                </p>
                {auditResult.audit_telemetry && (
                  <div className="text-xs font-mono text-[#9BB7D0] border-t border-[#36A8B9]/20 pt-2.5 flex flex-wrap items-center gap-x-2 gap-y-1 tabular-nums">
                    <span className="font-semibold text-[#00D9E8]">
                      Thinking: {auditResult.audit_telemetry.thinking_level}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>Tier: {auditResult.audit_telemetry.complexity_tier}</span>
                    <span aria-hidden="true">·</span>
                    <span>
                      Tokens: {auditResult.audit_telemetry.input_tokens.toLocaleString()} in /{' '}
                      {auditResult.audit_telemetry.output_tokens.toLocaleString()} out /{' '}
                      {auditResult.audit_telemetry.thinking_tokens.toLocaleString()} think
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>Est: ${auditResult.audit_telemetry.estimated_cost_usd}</span>
                  </div>
                )}
              </section>

              {/* Party-by-Party Comparison Table */}
              <section className="ss-surface rounded-xl overflow-hidden">
                <div className="px-5 py-3.5 border-b border-[#36A8B9]/18 flex items-center justify-between">
                  <h3 className="font-display text-sm font-semibold text-white">
                    Python Expected vs. Webhook Reported
                  </h3>
                  <span className="text-xs font-mono text-[#7090AD]">Exact Cent Reconciliation</span>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="border-b border-[#36A8B9]/18 bg-[#071426]/65 text-[#9BB7D0] font-medium">
                        <th className="py-3 px-4">Party</th>
                        <th className="py-3 px-4 text-right">Python Expected</th>
                        <th className="py-3 px-4 text-right">Webhook Reported</th>
                        <th className="py-3 px-4 text-right">Delta</th>
                        <th className="py-3 px-4 text-right">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#36A8B9]/12">
                      {auditResult.party_comparison.map((row) => (
                        <tr key={row.party} className="hover:bg-[#143352]/40 transition-colors">
                          <td className="py-2.5 px-4 font-mono font-medium text-white">{row.party}</td>
                          <td className="py-2.5 px-4 font-mono text-right tabular-nums text-[#C8DCEF]">
                            ${row.expected}
                          </td>
                          <td className="py-2.5 px-4 font-mono text-right tabular-nums text-[#C8DCEF]">
                            ${row.reported}
                          </td>
                          <td
                            className={`py-2.5 px-4 font-mono text-right font-semibold tabular-nums ${
                              row.matched ? 'text-emerald-400' : 'text-rose-400'
                            }`}
                          >
                            {row.delta !== '0.00' && !row.delta.startsWith('-')
                              ? `+$${row.delta}`
                              : row.delta.startsWith('-')
                                ? `-$${row.delta.slice(1)}`
                                : `$${row.delta}`}
                          </td>
                          <td
                            className={`py-2.5 px-4 text-right font-medium ${
                              row.matched ? 'text-emerald-400' : 'text-rose-400'
                            }`}
                          >
                            {row.matched ? 'Match' : 'Variance'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>

              {/* Discrepancy Diagnostics */}
              <section className="ss-surface rounded-xl p-5 space-y-3">
                <h3 className="font-display text-sm font-semibold text-white">
                  Clause-Referenced Discrepancy Findings
                </h3>
                <div className="divide-y divide-[#36A8B9]/12">
                  {auditResult.discrepancies.map((d, idx) => (
                    <div key={idx} className="py-3 first:pt-1 last:pb-1 space-y-1.5 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-semibold text-white">
                          {d.category} · {d.affected_party}
                        </span>
                        <div className="flex items-center gap-3 font-mono text-[#7090AD]">
                          <span>Clause: {d.source_clause}</span>
                          <span
                            className={
                              d.severity === 'critical' || d.severity === 'high'
                                ? 'text-rose-400 font-semibold'
                                : d.severity === 'none'
                                  ? 'text-emerald-400'
                                  : 'text-amber-400'
                            }
                          >
                            {d.severity.toUpperCase()}
                          </span>
                        </div>
                      </div>
                      <p className="text-[#C8DCEF] leading-relaxed">{d.explanation}</p>
                      <div className="text-[#9BB7D0]">
                        <span className="font-medium text-white">Action:</span> {d.recommended_action}
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
