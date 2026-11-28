import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  FileDiff,
  History,
  Loader2,
  Play,
  Send,
  Upload,
  XCircle,
} from 'lucide-react';
import type {
  CalculationInput,
  CalculationResult,
  ContractLifecycleStatus,
  ContractRecord,
  ExampleContract,
  OrgRole,
  PersistedCalculationRecord,
  ProductActivityEvent,
  VersionDiffResult,
  WebhookAuditResult,
  WebhookPayload,
} from '../types/streamsplit';
import { ConfirmDialog } from './ConfirmDialog';
import { RulesGraphView } from './RulesGraphView';
import { SimulatorView } from './SimulatorView';
import { WebhookAuditorView } from './WebhookAuditorView';

export type ContractSubTab =
  | 'compiler'
  | 'rules'
  | 'versions'
  | 'simulator'
  | 'auditor'
  | 'activity';

interface ContractDetailViewProps {
  contract: ContractRecord;
  calculations: PersistedCalculationRecord[];
  activity: ProductActivityEvent[];
  examples: ExampleContract[];
  userRole: OrgRole;
  initialSubTab?: ContractSubTab;
  onBack: () => void;
  onCompileVersion: (
    contractId: string,
    contractTextOverride?: string,
    pdfBase64?: string
  ) => Promise<void>;
  onSubmitForReview: (contractId: string) => Promise<void>;
  onApproveContract: (
    contractId: string,
    resolutions: {
      threshold_basis?: 'gross' | 'net';
      deduction_order_status?: 'explicit';
      ambiguity_resolutions?: Record<string, string>;
    }
  ) => Promise<void>;
  onRejectContract: (contractId: string, reason: string) => Promise<void>;
  onAddVersion: (
    contractId: string,
    payload: {
      original_text: string;
      original_file_name: string;
      change_summary: string;
      is_amendment: boolean;
      pdfBase64?: string;
    }
  ) => Promise<void>;
  onExtractPdf: (pdfBase64: string, fileName: string) => Promise<{ text: string; totalPages: number }>;
  onFetchDiff: (contractId: string, fromVer: number, toVer: number) => Promise<VersionDiffResult>;
  onSimulate: (
    contractId: string,
    inputs: CalculationInput,
    sensitivityPoints: string[]
  ) => Promise<{
    result: CalculationResult;
    sensitivity: Array<{
      gross_revenue: string;
      net_distributable: string;
      recipient_totals: Record<string, string>;
      total_recouped: string;
    }>;
  }>;
  onCalculateAndPersist: (
    contractId: string,
    payload: {
      inputs: CalculationInput;
      period_label: string;
      period_start: string;
      period_end: string;
    }
  ) => Promise<CalculationResult>;
  onAuditWebhook: (contractId: string, webhook: WebhookPayload) => Promise<WebhookAuditResult>;
}

const LIFECYCLE_STEPS: ContractLifecycleStatus[] = [
  'DRAFT',
  'COMPILING',
  'NEEDS_REVIEW',
  'APPROVED',
  'PROCESSED',
];

export const ContractDetailView: React.FC<ContractDetailViewProps> = ({
  contract,
  calculations,
  activity,
  examples,
  userRole,
  initialSubTab = 'compiler',
  onBack,
  onCompileVersion,
  onSubmitForReview,
  onApproveContract,
  onRejectContract,
  onAddVersion,
  onExtractPdf,
  onFetchDiff,
  onSimulate,
  onCalculateAndPersist,
  onAuditWebhook,
}) => {
  const [subTab, setSubTab] = useState<ContractSubTab>(initialSubTab);

  useEffect(() => {
    setSubTab(initialSubTab);
  }, [initialSubTab, contract.id]);

  const latestVersion =
    contract.versions.find((v) => v.version_number === contract.current_version_number) ||
    contract.versions[contract.versions.length - 1];

  const [editableText, setEditableText] = useState(latestVersion?.original_text || '');
  const [compiling, setCompiling] = useState(false);
  const [compileErr, setCompileErr] = useState<string | null>(null);

  const [approving, setApproving] = useState(false);
  const [approveErr, setApproveErr] = useState<string | null>(null);
  const [pendingResolutions, setPendingResolutions] = useState<{
    threshold_basis?: 'gross' | 'net';
    deduction_order_status?: 'explicit';
    ambiguity_resolutions?: Record<string, string>;
  } | null>(null);
  const [showRejectDialog, setShowRejectDialog] = useState(false);
  const [rejectBusy, setRejectBusy] = useState(false);
  const [rejectErr, setRejectErr] = useState<string | null>(null);

  // Versions & Diff state
  const [selectedViewVersion, setSelectedViewVersion] = useState<number>(
    contract.current_version_number
  );
  const [fromVer, setFromVer] = useState<number>(Math.max(1, contract.current_version_number - 1));
  const [toVer, setToVer] = useState<number>(contract.current_version_number);
  const [diffResult, setDiffResult] = useState<VersionDiffResult | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);

  const [showAddVersion, setShowAddVersion] = useState(false);
  const [newVerText, setNewVerText] = useState(latestVersion?.original_text || '');
  const [newVerFile, setNewVerFile] = useState(
    `${contract.contract_code}-v${contract.versions.length + 1}.txt`
  );
  const [newVerSummary, setNewVerSummary] = useState('');
  const [newVerPdf, setNewVerPdf] = useState<string | undefined>(undefined);
  const [extractingVersionPdf, setExtractingVersionPdf] = useState(false);
  const [newVerError, setNewVerError] = useState<string | null>(null);
  const [addingVersion, setAddingVersion] = useState(false);
  const verFileInputRef = useRef<HTMLInputElement | null>(null);

  // Simulator & Persisted Period Calculation state
  const [simInput, setSimInput] = useState<CalculationInput>({
    gross_revenue: '6000.00',
    prior_cumulative_revenue: '0.00',
    prior_recouped_by_recipient: {},
    rounding_mode: 'ROUND_HALF_EVEN',
  });
  const [simResult, setSimResult] = useState<CalculationResult | null>(null);
  const [sensitivity, setSensitivity] = useState<
    Array<{
      gross_revenue: string;
      net_distributable: string;
      recipient_totals: Record<string, string>;
      total_recouped: string;
    }>
  >([]);
  const [simRunning, setSimRunning] = useState(false);
  const [simError, setSimError] = useState<string | null>(null);

  const todayMonth = new Date().toISOString().slice(0, 7);
  const [periodLabel, setPeriodLabel] = useState(todayMonth);
  const [periodStart, setPeriodStart] = useState(`${todayMonth}-01`);
  const [periodEnd, setPeriodEnd] = useState(new Date().toISOString().slice(0, 10));
  const [pendingCommitInput, setPendingCommitInput] = useState<CalculationInput | null>(null);

  // Webhook Auditor state
  const [auditResult, setAuditResult] = useState<WebhookAuditResult | null>(null);
  const [auditing, setAuditing] = useState(false);
  const [auditError, setAuditError] = useState<string | null>(null);

  useEffect(() => {
    setEditableText(latestVersion?.original_text || '');
    setNewVerText(latestVersion?.original_text || '');
    setSelectedViewVersion(contract.current_version_number);
    setFromVer(Math.max(1, contract.current_version_number - 1));
    setToVer(contract.current_version_number);
  }, [contract.id, contract.current_version_number, latestVersion?.original_text]);

  const canCompileOrEdit = userRole === 'ADMIN' || userRole === 'FINANCE';
  const canReviewOrApprove = userRole === 'ADMIN' || userRole === 'REVIEWER';

  const viewedVersion =
    contract.versions.find((v) => v.version_number === selectedViewVersion) || latestVersion;

  const handleLoadDiff = async (f: number, t: number) => {
    setLoadingDiff(true);
    try {
      const diff = await onFetchDiff(contract.id, f, t);
      setDiffResult(diff);
    } finally {
      setLoadingDiff(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Contract Header & Backend Lifecycle Progress */}
      <section className="ss-surface rounded-xl p-5 sm:p-6 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
          <div className="space-y-1.5">
            <button
              type="button"
              onClick={onBack}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-[#00D9E8] hover:text-white cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Back to Contracts</span>
            </button>
            <h1 className="text-xl font-display font-bold text-white">{contract.title}</h1>
            <div className="flex flex-wrap items-center gap-2 text-xs font-mono text-[#7090AD]">
              <span className="text-white font-semibold">{contract.contract_code}</span>
              <span aria-hidden="true">·</span>
              <span className="text-[#C8DCEF]">{contract.counterparty}</span>
              <span aria-hidden="true">·</span>
              <span>Version v{contract.current_version_number}</span>
              <span aria-hidden="true">·</span>
              <span>{contract.currency}</span>
              {latestVersion?.rules_hash && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>hash {latestVersion.rules_hash.slice(0, 12)}…</span>
                </>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {canReviewOrApprove &&
              (contract.status === 'NEEDS_REVIEW' || contract.status === 'APPROVED') && (
                <button
                  type="button"
                  onClick={() => {
                    setRejectErr(null);
                    setShowRejectDialog(true);
                  }}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg ss-btn-danger whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <XCircle className="w-3.5 h-3.5" />
                  <span>Reject Contract</span>
                </button>
              )}

            {canCompileOrEdit && (
              <button
                type="button"
                onClick={() => {
                  setSubTab('versions');
                  setShowAddVersion(true);
                }}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg ss-btn-secondary whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Upload className="w-3.5 h-3.5 text-[#00D9E8]" />
                <span>New Version / Amendment</span>
              </button>
            )}
          </div>
        </div>

        {/* Lifecycle State Rail */}
        <div className="border-t border-[#36A8B9]/15 pt-3.5 flex flex-wrap items-center gap-3 text-xs font-mono">
          {LIFECYCLE_STEPS.map((step, idx) => {
            const active = contract.status === step;
            const passed =
              contract.status === 'PROCESSED'
                ? true
                : contract.status === 'APPROVED' && idx <= 3
                  ? true
                  : contract.status === 'NEEDS_REVIEW' && idx <= 2
                    ? true
                    : false;
            return (
              <React.Fragment key={step}>
                <span
                  className={
                    active
                      ? 'font-bold text-[#00D9E8] underline underline-offset-4'
                      : passed
                        ? 'text-emerald-400 font-medium'
                        : 'text-[#7090AD]'
                  }
                >
                  {step}
                </span>
                {idx < LIFECYCLE_STEPS.length - 1 && (
                  <span className="text-[#36A8B9]/40" aria-hidden="true">
                    →
                  </span>
                )}
              </React.Fragment>
            );
          })}
          {(contract.status === 'REJECTED' || contract.status === 'FAILED') && (
            <>
              <span className="text-[#36A8B9]/40">|</span>
              <span className="font-bold text-rose-400">{contract.status}</span>
            </>
          )}
        </div>

        {contract.status === 'REJECTED' && contract.rejection_reason && (
          <div className="p-3.5 bg-rose-500/12 border border-rose-500/30 rounded-lg text-xs text-rose-200">
            <strong className="text-rose-100">Rejected by {contract.rejected_by}:</strong>{' '}
            {contract.rejection_reason}. Upload a new version or amendment to restart review.
          </div>
        )}
        {contract.status === 'FAILED' && contract.last_error && (
          <div className="p-3.5 bg-rose-500/12 border border-rose-500/30 rounded-lg text-xs text-rose-200">
            <strong className="text-rose-100">Compilation Failed:</strong> {contract.last_error}
          </div>
        )}

        {/* Sub-Navigation */}
        <div className="flex flex-wrap items-center gap-1 p-1 bg-[#071426] border border-[#36A8B9]/20 rounded-lg w-fit max-w-full overflow-x-auto">
          {(
            [
              { id: 'compiler', label: 'Document & Compiler' },
              { id: 'rules', label: 'Rules Graph & Review' },
              { id: 'versions', label: `Versions & Diff (${contract.versions.length})` },
              { id: 'simulator', label: 'Simulator & Calculate' },
              { id: 'auditor', label: 'Webhook Auditor' },
              { id: 'activity', label: `Audit Activity (${activity.length})` },
            ] as const
          ).map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setSubTab(t.id)}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                subTab === t.id
                  ? 'bg-[#143352] text-white border border-[#00D9E8]/30'
                  : 'text-[#9BB7D0] hover:text-white'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
      </section>

      {/* Sub-Tab 1: Document & Compiler */}
      {subTab === 'compiler' && (
        <section className="ss-surface rounded-xl overflow-hidden">
          <div className="px-5 py-3.5 border-b border-[#36A8B9]/18 bg-[#071426]/65 flex flex-wrap items-center justify-between gap-3">
            <div className="text-xs font-mono text-[#9BB7D0]">
              {latestVersion?.original_file_name} · Version v{contract.current_version_number} · Status:{' '}
              <strong className="text-white">{contract.status}</strong>
            </div>
            {canCompileOrEdit && (
              <button
                type="button"
                disabled={compiling || !editableText.trim()}
                onClick={async () => {
                  setCompiling(true);
                  setCompileErr(null);
                  try {
                    await onCompileVersion(contract.id, editableText);
                    setSubTab('rules');
                  } catch (err) {
                    setCompileErr((err as Error).message);
                  } finally {
                    setCompiling(false);
                  }
                }}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs rounded-lg ss-btn-primary whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
              >
                {compiling ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Play className="w-3.5 h-3.5" />
                )}
                <span>{compiling ? 'Compiling with Gemini 4 Neon...' : 'Compile Rules (Gemini 4 Neon)'}</span>
              </button>
            )}
          </div>

          {compileErr && (
            <div className="p-3.5 bg-rose-500/12 border-b border-rose-500/30 text-xs text-rose-200">
              {compileErr}
            </div>
          )}

          <textarea
            value={editableText}
            onChange={(e) => setEditableText(e.target.value)}
            readOnly={!canCompileOrEdit}
            aria-label="Contract source text"
            rows={18}
            className="w-full p-5 font-mono text-xs leading-relaxed text-[#E2EEF8] bg-[#071426]/55 focus:outline-none"
          />

          {latestVersion?.telemetry && (
            <div className="px-5 py-3 border-t border-[#36A8B9]/18 bg-[#071426]/65 text-xs font-mono text-[#9BB7D0] flex flex-wrap gap-x-3 gap-y-1 tabular-nums">
              <span>Model: {latestVersion.telemetry.model_id}</span>
              <span aria-hidden="true">·</span>
              <span className="text-[#00D9E8]">Thinking: {latestVersion.telemetry.thinking_level}</span>
              <span aria-hidden="true">·</span>
              <span>
                Tokens: {latestVersion.telemetry.input_tokens} in /{' '}
                {latestVersion.telemetry.output_tokens} out /{' '}
                {latestVersion.telemetry.thinking_tokens} think
              </span>
              <span aria-hidden="true">·</span>
              <span>Est Cost: ${latestVersion.telemetry.estimated_cost_usd}</span>
            </div>
          )}
        </section>
      )}

      {/* Sub-Tab 2: Rules Graph & Human Approval Gate */}
      {subTab === 'rules' && (
        <div className="space-y-4">
          {latestVersion?.rules_graph && !latestVersion.rules_graph.approved && (
            <div className="ss-surface rounded-xl px-5 py-3.5 flex flex-wrap items-center justify-between gap-3 text-xs">
              <span className="text-[#C8DCEF]">
                {canReviewOrApprove
                  ? 'You hold Review/Approval permission. Resolve any ambiguities below and click Approve & Lock.'
                  : `Current role (${userRole}) cannot approve contracts. Submit or notify an Administrator/Reviewer.`}
              </span>
              {(userRole === 'ADMIN' || userRole === 'FINANCE' || userRole === 'REVIEWER') && (
                <button
                  type="button"
                  onClick={() => void onSubmitForReview(contract.id)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg ss-btn-secondary cursor-pointer"
                >
                  <Send className="w-3.5 h-3.5 text-[#00D9E8]" />
                  <span>Mark Submitted for Review</span>
                </button>
              )}
            </div>
          )}

          <RulesGraphView
            rulesGraph={latestVersion?.rules_graph || null}
            approving={approving}
            approveError={
              !canReviewOrApprove && latestVersion?.rules_graph && !latestVersion.rules_graph.approved
                ? `Role "${userRole}" is read-only for rule approval. Only ADMIN or REVIEWER can lock rules.`
                : approveErr
            }
            onApprove={(resolutions) => {
              if (!canReviewOrApprove) {
                setApproveErr('Permission denied: only ADMIN or REVIEWER can approve contracts.');
                return;
              }
              setApproveErr(null);
              setPendingResolutions(resolutions);
            }}
            onGoToSimulator={() => setSubTab('simulator')}
            onGoToCompiler={() => setSubTab('compiler')}
          />
        </div>
      )}

      {/* Sub-Tab 3: Versions & Amendment Diff Comparator */}
      {subTab === 'versions' && (
        <div className="space-y-6">
          {showAddVersion && canCompileOrEdit && (
            <section className="ss-surface rounded-xl p-5 space-y-4 border-[#00D9E8]/35">
              <div className="flex items-center justify-between border-b border-[#36A8B9]/18 pb-3">
                <h3 className="font-display text-sm font-semibold text-white">
                  Upload New Version / Amendment (v{contract.versions.length + 1})
                </h3>
                <button
                  type="button"
                  onClick={() => setShowAddVersion(false)}
                  className="text-xs text-[#9BB7D0] hover:text-white cursor-pointer"
                >
                  Cancel
                </button>
              </div>
              <p className="text-xs text-[#9BB7D0]">
                Prior versions remain permanently preserved. Adding a new version resets lifecycle status to DRAFT so revised rules require fresh compilation and human approval.
              </p>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-[#C8DCEF]">
                    Change / Amendment Summary
                  </label>
                  <input
                    type="text"
                    required
                    value={newVerSummary}
                    onChange={(e) => setNewVerSummary(e.target.value)}
                    placeholder="Amendment 1.1: Reduced platform fee from 5% to 4%"
                    className="w-full px-3 py-2 text-xs rounded-lg ss-input"
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-[#C8DCEF]">Source File</label>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={newVerFile}
                      onChange={(e) => setNewVerFile(e.target.value)}
                      className="flex-1 px-3 py-2 text-xs font-mono rounded-lg ss-input"
                    />
                    <input
                      ref={verFileInputRef}
                      type="file"
                      accept=".pdf,.txt,.md"
                      className="hidden"
                      onChange={async (e) => {
                        const f = e.target.files?.[0];
                        if (!f) return;
                        setNewVerError(null);
                        setNewVerFile(f.name);
                        const isPdf =
                          f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf');
                        if (isPdf) {
                          setExtractingVersionPdf(true);
                          try {
                            const buf = await f.arrayBuffer();
                            const bytes = new Uint8Array(buf);
                            let bin = '';
                            for (let i = 0; i < bytes.byteLength; i++)
                              bin += String.fromCharCode(bytes[i]);
                            const b64 = btoa(bin);
                            setNewVerPdf(b64);
                            const data = await onExtractPdf(b64, f.name);
                            setNewVerText(data.text || '');
                          } catch (err) {
                            setNewVerPdf(undefined);
                            setNewVerError((err as Error).message || 'PDF extraction failed');
                          } finally {
                            setExtractingVersionPdf(false);
                          }
                        } else {
                          setNewVerPdf(undefined);
                          setNewVerText(await f.text());
                        }
                        e.target.value = '';
                      }}
                    />
                    <button
                      type="button"
                      disabled={extractingVersionPdf}
                      onClick={() => verFileInputRef.current?.click()}
                      className="px-3 py-2 text-xs font-medium rounded-lg ss-btn-secondary cursor-pointer disabled:opacity-50"
                    >
                      {extractingVersionPdf ? 'Extracting...' : 'Attach File'}
                    </button>
                  </div>
                </div>
              </div>

              {newVerError && (
                <div className="p-2.5 text-xs text-rose-200 bg-rose-500/12 border border-rose-500/30 rounded-lg">
                  {newVerError}
                </div>
              )}

              <textarea
                rows={10}
                value={newVerText}
                onChange={(e) => setNewVerText(e.target.value)}
                className="w-full p-3.5 font-mono text-xs rounded-lg ss-input"
              />

              <button
                type="button"
                disabled={addingVersion || extractingVersionPdf || !newVerText.trim()}
                onClick={async () => {
                  setAddingVersion(true);
                  setNewVerError(null);
                  try {
                    await onAddVersion(contract.id, {
                      original_text: newVerText,
                      original_file_name: newVerFile,
                      change_summary: newVerSummary || `Version ${contract.versions.length + 1} update`,
                      is_amendment: true,
                      pdfBase64: newVerPdf,
                    });
                    setShowAddVersion(false);
                    setNewVerSummary('');
                    setSubTab('compiler');
                  } catch (err) {
                    setNewVerError((err as Error).message || 'Failed to save contract version');
                  } finally {
                    setAddingVersion(false);
                  }
                }}
                className="px-4 py-2 text-xs rounded-lg ss-btn-primary cursor-pointer disabled:opacity-50"
              >
                {addingVersion ? 'Saving Version...' : 'Save New Version'}
              </button>
            </section>
          )}

          <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
            <section className="xl:col-span-5 ss-surface rounded-xl overflow-hidden">
              <div className="px-5 py-4 border-b border-[#36A8B9]/18 flex items-center justify-between">
                <h3 className="font-display text-sm font-semibold text-white">
                  Preserved Version History
                </h3>
                <History className="w-4 h-4 text-[#00D9E8]" />
              </div>
              <div className="divide-y divide-[#36A8B9]/12">
                {[...contract.versions].reverse().map((v) => (
                  <button
                    key={v.version_number}
                    type="button"
                    onClick={() => setSelectedViewVersion(v.version_number)}
                    className={`w-full text-left px-5 py-3.5 hover:bg-[#143352]/45 cursor-pointer space-y-1 transition-colors ${
                      selectedViewVersion === v.version_number ? 'bg-[#143352]/65' : ''
                    }`}
                  >
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-mono font-semibold text-white">
                        v{v.version_number} {v.is_amendment ? '(Amendment)' : '(Initial)'}
                      </span>
                      <span className="font-mono text-[#00D9E8]">{v.status}</span>
                    </div>
                    <p className="text-xs text-[#C8DCEF]">{v.change_summary}</p>
                    <div className="text-xs font-mono text-[#7090AD]">
                      {v.created_by_email} · {new Date(v.created_at).toLocaleString()}
                    </div>
                  </button>
                ))}
              </div>
            </section>

            <section className="xl:col-span-7 ss-surface rounded-xl p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#36A8B9]/15 pb-3.5">
                <div className="flex items-center gap-2">
                  <FileDiff className="w-4 h-4 text-[#00D9E8]" />
                  <h3 className="font-display text-sm font-semibold text-white">
                    Amendment & Rule Comparison
                  </h3>
                </div>

                {contract.versions.length >= 2 && (
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <select
                      value={fromVer}
                      onChange={(e) => setFromVer(Number(e.target.value))}
                      aria-label="Compare from version"
                      className="px-2.5 py-1 rounded-md ss-input font-mono"
                    >
                      {contract.versions.map((v) => (
                        <option key={v.version_number} value={v.version_number}>
                          v{v.version_number}
                        </option>
                      ))}
                    </select>
                    <span className="text-[#7090AD]">→</span>
                    <select
                      value={toVer}
                      onChange={(e) => setToVer(Number(e.target.value))}
                      aria-label="Compare to version"
                      className="px-2.5 py-1 rounded-md ss-input font-mono"
                    >
                      {contract.versions.map((v) => (
                        <option key={v.version_number} value={v.version_number}>
                          v{v.version_number}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      disabled={loadingDiff}
                      onClick={() => void handleLoadDiff(fromVer, toVer)}
                      className="px-3 py-1.5 text-xs rounded-lg ss-btn-primary cursor-pointer"
                    >
                      {loadingDiff ? 'Comparing...' : 'Compare Rules'}
                    </button>
                  </div>
                )}
              </div>

              {diffResult && (
                <div className="space-y-3 border-b border-[#36A8B9]/18 pb-4 text-xs">
                  <div className="font-mono font-semibold text-white">
                    Rule Diff: v{diffResult.from_version} → v{diffResult.to_version}
                  </div>
                  {diffResult.metadata_changes.length > 0 && (
                    <div className="space-y-1">
                      {diffResult.metadata_changes.map((m, i) => (
                        <div key={i} className="font-mono text-amber-300">
                          Metadata {m.field}: {m.before ?? 'null'} → {m.after ?? 'null'}
                        </div>
                      ))}
                    </div>
                  )}
                  <div className="divide-y divide-[#36A8B9]/12">
                    {diffResult.rule_diffs.map((rd, idx) => (
                      <div key={idx} className="py-2 space-y-1">
                        <div className="flex items-center justify-between gap-2 font-mono">
                          <span
                            className={
                              rd.change_type === 'modified'
                                ? 'text-amber-400 font-semibold'
                                : rd.change_type === 'added'
                                  ? 'text-emerald-400 font-semibold'
                                  : rd.change_type === 'removed'
                                    ? 'text-rose-400 font-semibold'
                                    : 'text-[#7090AD]'
                            }
                          >
                            [{rd.change_type.toUpperCase()}] {rd.rule_key}
                          </span>
                          <span className="text-[#7090AD]">
                            {rd.source_clause_before || '-'} → {rd.source_clause_after || '-'}
                          </span>
                        </div>
                        <p className="text-[#C8DCEF]">{rd.summary}</p>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {viewedVersion && (
                <div className="space-y-2">
                  <div className="text-xs font-mono text-[#9BB7D0]">
                    Viewing preserved source document for v{viewedVersion.version_number} (
                    {viewedVersion.original_file_name})
                  </div>
                  <pre className="p-3.5 bg-[#071426]/80 border border-[#36A8B9]/18 rounded-lg font-mono text-[11px] text-[#E2EEF8] whitespace-pre-wrap max-h-72 overflow-y-auto">
                    {viewedVersion.original_text}
                  </pre>
                </div>
              )}
            </section>
          </div>
        </div>
      )}

      {/* Sub-Tab 4: Simulator & Persisted Period Calculation */}
      {subTab === 'simulator' && (
        <div className="space-y-5">
          {latestVersion?.rules_graph?.approved && (
            <section className="ss-surface rounded-xl p-4 grid grid-cols-1 sm:grid-cols-4 gap-3 items-end text-xs">
              <div className="space-y-1.5">
                <label className="block font-medium text-[#C8DCEF]">Settlement Period Label</label>
                <input
                  type="text"
                  value={periodLabel}
                  onChange={(e) => setPeriodLabel(e.target.value)}
                  placeholder="2026-11"
                  className="w-full px-3 py-1.5 font-mono rounded-lg ss-input"
                />
              </div>
              <div className="space-y-1.5">
                <label className="block font-medium text-[#C8DCEF]">Period Start</label>
                <input
                  type="date"
                  value={periodStart}
                  onChange={(e) => setPeriodStart(e.target.value)}
                  className="w-full px-3 py-1.5 font-mono rounded-lg ss-input"
                />
              </div>
              <div className="space-y-1.5">
                <label className="block font-medium text-[#C8DCEF]">Period End</label>
                <input
                  type="date"
                  value={periodEnd}
                  onChange={(e) => setPeriodEnd(e.target.value)}
                  className="w-full px-3 py-1.5 font-mono rounded-lg ss-input"
                />
              </div>
              <div className="text-[#9BB7D0] font-mono tabular-nums">
                {calculations.length} persisted run(s) recorded
              </div>
            </section>
          )}

          <SimulatorView
            rulesGraph={latestVersion?.rules_graph || null}
            simInput={simInput}
            setSimInput={setSimInput}
            simResult={simResult}
            sensitivity={sensitivity}
            running={simRunning}
            error={simError}
            onSimulate={async (input, pts) => {
              setSimRunning(true);
              setSimError(null);
              try {
                const res = await onSimulate(contract.id, input, pts);
                setSimResult(res.result);
                setSensitivity(res.sensitivity);
              } catch (err) {
                setSimError((err as Error).message);
              } finally {
                setSimRunning(false);
              }
            }}
            onCommitCalculation={(input) => {
              if (!canCompileOrEdit) {
                setSimError(
                  `Permission denied: role "${userRole}" cannot record official settlement calculations.`
                );
                return;
              }
              setPendingCommitInput(input);
            }}
            onGoToRules={() => setSubTab('rules')}
          />
        </div>
      )}

      {/* Sub-Tab 5: Webhook Auditor */}
      {subTab === 'auditor' && (
        <WebhookAuditorView
          rulesGraph={latestVersion?.rules_graph || null}
          activeExample={
            examples.find((ex) => ex.id === contract.contract_code) || examples[0] || null
          }
          allExamples={examples}
          auditResult={auditResult}
          auditing={auditing}
          auditError={
            !canCompileOrEdit
              ? `Role "${userRole}" is read-only for running webhook audits. Contact ADMIN or FINANCE.`
              : auditError
          }
          onRunAudit={async (wh) => {
            if (!canCompileOrEdit) {
              setAuditError('Permission denied: only ADMIN or FINANCE can run webhook audits.');
              return;
            }
            setAuditing(true);
            setAuditError(null);
            try {
              const res = await onAuditWebhook(contract.id, wh);
              setAuditResult(res);
            } catch (err) {
              setAuditError((err as Error).message);
            } finally {
              setAuditing(false);
            }
          }}
          onGoToRules={() => setSubTab('rules')}
        />
      )}

      {/* Sub-Tab 6: Contract Audit Activity */}
      {subTab === 'activity' && (
        <section className="ss-surface rounded-xl overflow-hidden">
          <div className="px-5 py-4 border-b border-[#36A8B9]/18 flex items-center justify-between">
            <h3 className="font-display text-sm font-semibold text-white">
              Contract Audit Trail & Clause Provenance
            </h3>
            <span className="text-xs font-mono text-[#7090AD] tabular-nums">
              {activity.length} event(s)
            </span>
          </div>
          {activity.length === 0 ? (
            <div className="p-8 text-center text-xs text-[#7090AD]">No events recorded yet.</div>
          ) : (
            <ul className="divide-y divide-[#36A8B9]/12 text-xs">
              {activity.map((evt) => (
                <li key={evt.id} className="px-5 py-3.5 space-y-1">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono font-semibold text-white">
                      {evt.event_type}
                      {evt.version_number ? ` · v${evt.version_number}` : ''}
                    </span>
                    <span className="font-mono text-[#7090AD] tabular-nums">
                      {new Date(evt.timestamp).toLocaleString()}
                    </span>
                  </div>
                  <p className="text-[#C8DCEF]">{evt.summary}</p>
                  <div className="flex flex-wrap items-center gap-2 font-mono text-[#7090AD]">
                    <span>
                      {evt.actor_email} ({evt.actor_role})
                    </span>
                    {evt.source_clauses.length > 0 && (
                      <span>· Clauses: {evt.source_clauses.join(', ')}</span>
                    )}
                    {evt.ledger_entry_hash && (
                      <span>· Ledger SHA-256: {evt.ledger_entry_hash.slice(0, 14)}…</span>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {/* Confirmation Dialog: Approve & Lock Rules */}
      <ConfirmDialog
        open={Boolean(pendingResolutions)}
        title="Approve & Lock Waterfall Rules Graph"
        description={`Approving ${contract.contract_code} (v${contract.current_version_number}) generates an immutable SHA-256 rules_hash, logs RULES_APPROVED to the Audit Ledger, and authorizes Python Decimal payout execution.`}
        confirmLabel="Approve & Lock Rules"
        busy={approving}
        error={approveErr}
        onCancel={() => setPendingResolutions(null)}
        onConfirm={async () => {
          if (!pendingResolutions) return;
          setApproving(true);
          setApproveErr(null);
          try {
            await onApproveContract(contract.id, pendingResolutions);
            setPendingResolutions(null);
          } catch (err) {
            setApproveErr((err as Error).message);
          } finally {
            setApproving(false);
          }
        }}
      />

      {/* Confirmation Dialog: Reject Contract */}
      <ConfirmDialog
        open={showRejectDialog}
        title="Reject Compiled Contract Rules"
        description={`Rejecting ${contract.contract_code} (v${contract.current_version_number}) blocks payout calculation until a revised contract version or amendment is uploaded and re-approved.`}
        confirmLabel="Reject Contract"
        confirmTone="danger"
        requireTextInput={{
          label: 'Rejection Reason (Recorded in Audit Trail)',
          placeholder: 'e.g. Recoupment cap in Section 2.1 conflicts with signed addendum',
          minLength: 3,
        }}
        busy={rejectBusy}
        error={rejectErr}
        onCancel={() => setShowRejectDialog(false)}
        onConfirm={async (reason) => {
          if (!reason) return;
          setRejectBusy(true);
          setRejectErr(null);
          try {
            await onRejectContract(contract.id, reason);
            setShowRejectDialog(false);
          } catch (err) {
            setRejectErr((err as Error).message);
          } finally {
            setRejectBusy(false);
          }
        }}
      />

      {/* Confirmation Dialog: Commit Official Settlement Calculation */}
      <ConfirmDialog
        open={Boolean(pendingCommitInput)}
        title="Record Official Python Decimal Settlement"
        description={`Execute ${contract.contract_code} for period ${periodLabel} (${periodStart} to ${periodEnd}) at ${contract.currency} ${pendingCommitInput?.gross_revenue || '0.00'} gross, persist the report record, transition contract to PROCESSED, and seal PAYOUT_CALCULATED to the SHA-256 ledger?`}
        confirmLabel="Execute & Persist Settlement"
        busy={simRunning}
        error={simError}
        onCancel={() => setPendingCommitInput(null)}
        onConfirm={async () => {
          if (!pendingCommitInput) return;
          setSimRunning(true);
          setSimError(null);
          try {
            const res = await onCalculateAndPersist(contract.id, {
              inputs: pendingCommitInput,
              period_label: periodLabel,
              period_start: periodStart,
              period_end: periodEnd,
            });
            setSimResult(res);
            setPendingCommitInput(null);
          } catch (err) {
            setSimError((err as Error).message);
          } finally {
            setSimRunning(false);
          }
        }}
      />
    </div>
  );
};
