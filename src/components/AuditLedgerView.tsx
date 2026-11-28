import React, { useState } from 'react';
import {
  Archive,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Download,
  ShieldAlert,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import type {
  AuditLedgerEntry,
  ProductActivityEvent,
  UsageSummaryReport,
} from '../types/streamsplit';

interface AuditLedgerViewProps {
  entries: AuditLedgerEntry[];
  verification: {
    valid: boolean;
    total_entries: number;
    head_hash: string;
    broken_at_seq: number | null;
    reason: string;
  } | null;
  usageSummary: UsageSummaryReport | null;
  backupNotice: string | null;
  orgActivity?: ProductActivityEvent[];
  showUsageSection?: boolean;
  onVerifyChain: () => void;
  onCreateBackup: () => void;
  onClearLedger: () => void;
  onExportBundle: () => void;
}

export const AuditLedgerView: React.FC<AuditLedgerViewProps> = ({
  entries,
  verification,
  usageSummary,
  backupNotice,
  orgActivity,
  showUsageSection = true,
  onVerifyChain,
  onCreateBackup,
  onClearLedger,
  onExportBundle,
}) => {
  const [expandedSeq, setExpandedSeq] = useState<number | null>(null);

  return (
    <div className="space-y-6">
      {/* Ledger Header & Chain Verification */}
      <section className="ss-surface rounded-xl p-5 sm:p-6 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
          <div>
            <h2 className="font-display text-base font-semibold text-white">
              Hash-Stamped Audit Ledger
            </h2>
            <p className="text-xs text-[#9BB7D0] mt-0.5">
              Immutable SHA-256 hash-chained log of every contract compilation, human rule approval, Python Decimal calculation, and webhook audit.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={onVerifyChain}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg ss-btn-secondary whitespace-nowrap shrink-0 cursor-pointer"
            >
              <ShieldCheck className="w-3.5 h-3.5 text-[#00D9E8]" />
              <span>Verify SHA-256 Chain</span>
            </button>
            <button
              type="button"
              onClick={onCreateBackup}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg ss-btn-secondary whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Archive className="w-3.5 h-3.5 text-[#36A8B9]" />
              <span>Create Backup Snapshot</span>
            </button>
            <button
              type="button"
              onClick={onExportBundle}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs rounded-lg ss-btn-primary whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Export Audit Proof (JSON)</span>
            </button>
            {entries.length > 0 && (
              <button
                type="button"
                onClick={onClearLedger}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg ss-btn-danger whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Clear</span>
              </button>
            )}
          </div>
        </div>

        {verification && (
          <div
            className={`px-4 py-3 rounded-lg border text-xs flex flex-wrap items-center justify-between gap-3 ${
              verification.valid
                ? 'bg-emerald-500/10 border-emerald-400/30 text-emerald-200'
                : 'bg-rose-500/12 border-rose-500/30 text-rose-200'
            }`}
          >
            <div className="flex items-center gap-2 font-medium">
              {verification.valid ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
              ) : (
                <ShieldAlert className="w-4 h-4 text-rose-400 shrink-0" />
              )}
              <span>{verification.reason}</span>
            </div>
            <span className="font-mono text-[#9BB7D0]">
              Head Hash: {verification.head_hash.slice(0, 20)}…
            </span>
          </div>
        )}

        {backupNotice && (
          <div
            className={`px-4 py-2.5 rounded-lg border text-xs font-mono ${
              backupNotice.startsWith('Backup error')
                ? 'bg-rose-500/12 border-rose-500/30 text-rose-200'
                : 'bg-[#071426]/65 border-[#36A8B9]/22 text-[#C8DCEF]'
            }`}
          >
            {backupNotice}
          </div>
        )}
      </section>

      {/* Token Usage, Adaptive Thinking & Cost Monitoring (optional when displayed in Settings) */}
      {showUsageSection && usageSummary && (
        <section className="ss-surface rounded-xl p-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-display text-sm font-semibold text-white">
              Token Usage, Adaptive Thinking & Cost Monitoring
            </h3>
            <span
              className={`text-xs font-mono font-medium ${
                usageSummary.alerts.status === 'OK'
                  ? 'text-emerald-400'
                  : usageSummary.alerts.status === 'WARNING'
                    ? 'text-amber-400'
                    : 'text-rose-400'
              }`}
            >
              Budget Status: {usageSummary.alerts.status} · Monthly Cap: $
              {usageSummary.alerts.monthly_budget_usd}
            </span>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 border-t border-[#36A8B9]/15 pt-3 text-xs">
            <div>
              <div className="text-[#7090AD]">Requests (LOW / MEDIUM)</div>
              <div className="font-mono font-semibold text-white mt-0.5 tabular-nums">
                {usageSummary.total_requests} total · {usageSummary.by_thinking_level.LOW} LOW ·{' '}
                {usageSummary.by_thinking_level.MEDIUM} MED
              </div>
            </div>
            <div>
              <div className="text-[#7090AD]">Input / Output Tokens</div>
              <div className="font-mono font-semibold text-white mt-0.5 tabular-nums">
                {usageSummary.total_input_tokens.toLocaleString()} /{' '}
                {usageSummary.total_output_tokens.toLocaleString()}
              </div>
            </div>
            <div>
              <div className="text-[#7090AD]">Thinking Tokens</div>
              <div className="font-mono font-semibold text-white mt-0.5 tabular-nums">
                {usageSummary.total_thinking_tokens.toLocaleString()}
              </div>
            </div>
            <div>
              <div className="text-[#7090AD]">Est. USD Spend (Today / Total)</div>
              <div className="font-mono font-semibold text-[#00D9E8] mt-0.5 tabular-nums">
                ${usageSummary.today_estimated_cost_usd} / ${usageSummary.total_estimated_cost_usd}
              </div>
            </div>
          </div>

          {usageSummary.alerts.messages.length > 0 && (
            <div className="text-xs text-amber-200 bg-amber-500/12 border border-amber-400/30 rounded-lg px-3.5 py-2 space-y-1">
              {usageSummary.alerts.messages.map((msg, i) => (
                <div key={i}>{msg}</div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* Ledger Table */}
      <section className="ss-surface rounded-xl overflow-hidden">
        {entries.length === 0 ? (
          <div className="p-12 text-center space-y-1.5">
            <p className="text-sm font-medium text-white">Audit Ledger is at Genesis State</p>
            <p className="text-xs text-[#9BB7D0]">
              Compile a contract, approve rules, run a Python Decimal payout, or audit a webhook to append cryptographic entries.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-[#36A8B9]/18 bg-[#071426]/65 text-[#9BB7D0] font-medium">
                  <th className="py-3 px-4 w-12">Seq</th>
                  <th className="py-3 px-4">Timestamp</th>
                  <th className="py-3 px-4">Event</th>
                  <th className="py-3 px-4">Contract</th>
                  <th className="py-3 px-4">Summary & Actor</th>
                  <th className="py-3 px-4">SHA-256 Chain Link</th>
                  <th className="py-3 px-4 w-10"></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#36A8B9]/12">
                {[...entries].reverse().map((entry) => {
                  const isOpen = expandedSeq === entry.seq;
                  return (
                    <React.Fragment key={entry.seq}>
                      <tr
                        onClick={() => setExpandedSeq(isOpen ? null : entry.seq)}
                        className="hover:bg-[#143352]/45 cursor-pointer transition-colors"
                      >
                        <td className="py-3 px-4 font-mono text-[#00D9E8] tabular-nums align-top">
                          #{String(entry.seq).padStart(3, '0')}
                        </td>
                        <td className="py-3 px-4 font-mono text-[#9BB7D0] whitespace-nowrap align-top tabular-nums">
                          {new Date(entry.timestamp).toLocaleTimeString()}
                        </td>
                        <td className="py-3 px-4 font-mono font-semibold text-white whitespace-nowrap align-top">
                          {entry.event_type}
                        </td>
                        <td className="py-3 px-4 font-mono text-[#C8DCEF] whitespace-nowrap align-top">
                          {entry.contract_id}
                        </td>
                        <td className="py-3 px-4 space-y-0.5 align-top">
                          <div className="text-white font-medium">{entry.summary}</div>
                          <div className="text-[#7090AD]">{entry.actor}</div>
                        </td>
                        <td className="py-3 px-4 font-mono text-[#9BB7D0] whitespace-nowrap align-top">
                          <div>entry: {entry.entry_hash.slice(0, 14)}…</div>
                          <div className="text-[#7090AD]">prev: {entry.prev_hash.slice(0, 14)}…</div>
                        </td>
                        <td className="py-3 px-4 text-[#7090AD] align-top">
                          {isOpen ? (
                            <ChevronDown className="w-4 h-4 text-[#00D9E8]" />
                          ) : (
                            <ChevronRight className="w-4 h-4" />
                          )}
                        </td>
                      </tr>
                      {isOpen && (
                        <tr className="bg-[#071426]/75">
                          <td colSpan={7} className="px-6 py-4 border-t border-[#36A8B9]/15">
                            <div className="space-y-2.5">
                              <div className="grid grid-cols-1 md:grid-cols-3 gap-2 font-mono text-[11px] text-[#9BB7D0]">
                                <div className="truncate">entry_hash: {entry.entry_hash}</div>
                                <div className="truncate">prev_hash: {entry.prev_hash}</div>
                                <div className="truncate">payload_hash: {entry.payload_hash}</div>
                              </div>
                              <pre className="p-3.5 bg-[#050E1B] border border-[#36A8B9]/18 text-[#E2EEF8] rounded-lg font-mono text-[11px] overflow-x-auto max-h-64">
                                {JSON.stringify(entry.snapshot, null, 2)}
                              </pre>
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {orgActivity && orgActivity.length > 0 && (
        <section className="ss-surface rounded-xl overflow-hidden">
          <div className="px-5 py-4 border-b border-[#36A8B9]/18 flex items-center justify-between">
            <h3 className="font-display text-sm font-semibold text-white">
              Organisation Lifecycle, Approval & Export Activity Log
            </h3>
            <span className="text-xs font-mono text-[#7090AD] tabular-nums">
              {orgActivity.length} event(s)
            </span>
          </div>
          <ul className="divide-y divide-[#36A8B9]/12 text-xs">
            {orgActivity.slice(0, 30).map((evt) => (
              <li key={evt.id} className="px-5 py-3.5 space-y-1">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-mono font-semibold text-white">
                    {evt.event_type}
                    {evt.contract_code ? ` · ${evt.contract_code}` : ''}
                    {evt.version_number ? ` v${evt.version_number}` : ''}
                  </span>
                  <span className="font-mono text-[#7090AD] tabular-nums">
                    {new Date(evt.timestamp).toLocaleString()}
                  </span>
                </div>
                <p className="text-[#C8DCEF]">{evt.summary}</p>
                <div className="font-mono text-[#7090AD]">
                  {evt.actor_email} ({evt.actor_role})
                  {evt.ledger_entry_hash ? ` · Ledger ${evt.ledger_entry_hash.slice(0, 14)}…` : ''}
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
};
