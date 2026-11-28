import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Calculator,
  CheckCircle2,
  Cpu,
  FileText,
  GitBranch,
  KeyRound,
  Lock,
  LogOut,
  SearchCheck,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import { isFirebaseClientConfigured, signInWithFirebaseGoogle } from '../lib/firebaseClient';
import type {
  AuditLedgerEntry,
  AuthSecurityStatus,
  CalculationInput,
  CalculationResult,
  ContractRecord,
  ExampleContract,
  OrgRole,
  PersistedCalculationRecord,
  ProductActivityEvent,
  UsageSummaryReport,
  UserProfile,
  WebhookAuditResult,
  WebhookPayload,
} from '../types/streamsplit';
import { AuditLedgerView } from './AuditLedgerView';
import { ConfirmDialog } from './ConfirmDialog';
import { RulesGraphView } from './RulesGraphView';
import { SimulatorView } from './SimulatorView';
import { WebhookAuditorView } from './WebhookAuditorView';

function getCurrentVersion(contract: ContractRecord | null) {
  if (!contract) return null;
  return (
    contract.versions.find((v) => v.version_number === contract.current_version_number) ||
    contract.versions[contract.versions.length - 1] ||
    null
  );
}

/* ============================================================================
 * 1. REVENUE ENGINE HUB (Waterfall Rules Graph & Approval Workspace)
 * ========================================================================== */

interface RevenueEngineHubProps {
  contracts: ContractRecord[];
  calculations: PersistedCalculationRecord[];
  userRole: OrgRole;
  onApproveContract: (
    contractId: string,
    resolutions: {
      threshold_basis?: 'gross' | 'net';
      deduction_order_status?: 'explicit';
      ambiguity_resolutions?: Record<string, string>;
    }
  ) => Promise<void>;
  onOpenContract: (
    contractId: string,
    subTab?: 'compiler' | 'rules' | 'versions' | 'simulator' | 'auditor' | 'activity'
  ) => void;
  onOpenSimulation: (contractId?: string) => void;
  onOpenContracts: () => void;
}

export const RevenueEngineHub: React.FC<RevenueEngineHubProps> = ({
  contracts,
  calculations,
  userRole,
  onApproveContract,
  onOpenContract,
  onOpenSimulation,
  onOpenContracts,
}) => {
  const defaultContractId = useMemo(() => {
    const withGraph = contracts.find((c) => Boolean(getCurrentVersion(c)?.rules_graph));
    return withGraph?.id || contracts[0]?.id || '';
  }, [contracts]);

  const [selectedId, setSelectedId] = useState<string>(defaultContractId);
  const [approving, setApproving] = useState(false);
  const [approveError, setApproveError] = useState<string | null>(null);
  const [pendingResolutions, setPendingResolutions] = useState<{
    threshold_basis?: 'gross' | 'net';
    deduction_order_status?: 'explicit';
    ambiguity_resolutions?: Record<string, string>;
  } | null>(null);

  useEffect(() => {
    if (!selectedId || !contracts.some((c) => c.id === selectedId)) {
      setSelectedId(defaultContractId);
    }
  }, [contracts, defaultContractId, selectedId]);

  const selectedContract = useMemo(
    () => contracts.find((c) => c.id === selectedId) || null,
    [contracts, selectedId]
  );
  const currentVersion = getCurrentVersion(selectedContract);
  const contractCalcs = useMemo(
    () => calculations.filter((c) => c.contract_record_id === selectedContract?.id),
    [calculations, selectedContract?.id]
  );

  const canApprove = userRole === 'ADMIN' || userRole === 'REVIEWER';

  return (
    <div className="space-y-6">
      <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
        <div className="space-y-1">
          <h1 className="font-display text-2xl font-bold tracking-tight text-white">
            Revenue Engine & Waterfall Logic
          </h1>
          <p className="text-xs text-[#9BB7D0]">
            Inspect compiled deduction tiers, recoupment priority, ambiguity gates, and cryptographic rules_hash locks.
          </p>
        </div>

        {contracts.length > 0 && (
          <div className="flex flex-wrap items-center gap-2.5">
            <select
              aria-label="Select contract for revenue engine"
              value={selectedId}
              onChange={(e) => {
                setSelectedId(e.target.value);
                setApproveError(null);
              }}
              className="px-3 py-2 text-xs rounded-lg ss-input min-w-[240px]"
            >
              {contracts.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.contract_code} · {c.title} ({c.status})
                </option>
              ))}
            </select>
            {selectedContract && (
              <button
                type="button"
                onClick={() => onOpenContract(selectedContract.id, 'compiler')}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg ss-btn-secondary whitespace-nowrap cursor-pointer"
              >
                <FileText className="w-3.5 h-3.5 text-[#00D9E8]" />
                <span>Open Full Contract</span>
              </button>
            )}
          </div>
        )}
      </div>

      {contracts.length === 0 ? (
        <div className="ss-surface rounded-xl p-12 text-center space-y-3">
          <GitBranch className="w-8 h-8 text-[#00D9E8] mx-auto" />
          <h2 className="font-display text-base font-semibold text-white">
            No Contracts in Workspace
          </h2>
          <p className="text-xs text-[#9BB7D0] max-w-md mx-auto">
            Upload and compile a revenue-sharing contract to inspect its deterministic Waterfall Rules Graph here.
          </p>
          <button
            type="button"
            onClick={onOpenContracts}
            className="px-4 py-2 text-xs font-semibold rounded-lg ss-btn-primary cursor-pointer"
          >
            Go to Contracts
          </button>
        </div>
      ) : (
        <>
          {selectedContract && (
            <div className="ss-surface rounded-xl px-5 py-3.5 flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="flex flex-wrap items-center gap-2.5 text-[#C8DCEF]">
                <span className="font-mono font-semibold text-[#00D9E8]">
                  {selectedContract.contract_code}
                </span>
                <span className="text-[#7090AD]" aria-hidden="true">·</span>
                <span className="font-medium text-white">{selectedContract.title}</span>
                <span className="text-[#7090AD]" aria-hidden="true">·</span>
                <span className="font-mono text-[#9BB7D0]">
                  v{selectedContract.current_version_number}
                </span>
                <span className="text-[#7090AD]" aria-hidden="true">·</span>
                <span className="font-mono text-[#9BB7D0]">
                  {selectedContract.status}
                </span>
              </div>
              <div className="flex items-center gap-4 font-mono text-[#9BB7D0] tabular-nums">
                <span>
                  {contractCalcs.length} settlement run{contractCalcs.length === 1 ? '' : 's'}
                </span>
                {selectedContract.status === 'APPROVED' || selectedContract.status === 'PROCESSED' ? (
                  <button
                    type="button"
                    onClick={() => onOpenSimulation(selectedContract.id)}
                    className="inline-flex items-center gap-1 text-[#00D9E8] hover:text-white font-sans font-medium cursor-pointer"
                  >
                    <span>Run Simulation</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                ) : null}
              </div>
            </div>
          )}

          {!canApprove && currentVersion?.rules_graph && !currentVersion.rules_graph.approved && (
            <div className="p-3.5 bg-[#0F2740] border border-[#36A8B9]/25 rounded-xl text-xs text-[#9BB7D0]">
              Your role (<span className="font-mono text-white">{userRole}</span>) has read-only access to the approval gate. An{' '}
              <span className="font-mono text-[#00D9E8]">ADMIN</span> or{' '}
              <span className="font-mono text-[#00D9E8]">REVIEWER</span> must approve and lock the rules hash.
            </div>
          )}

          <RulesGraphView
            rulesGraph={currentVersion?.rules_graph || null}
            approving={approving}
            approveError={approveError}
            onApprove={(resolutions) => {
              if (!canApprove) {
                setApproveError('Only ADMIN or REVIEWER roles can approve and lock rules graphs.');
                return;
              }
              setPendingResolutions(resolutions);
            }}
            onGoToSimulator={() => onOpenSimulation(selectedContract?.id)}
            onGoToCompiler={() =>
              selectedContract
                ? onOpenContract(selectedContract.id, 'compiler')
                : onOpenContracts()
            }
          />
        </>
      )}

      <ConfirmDialog
        open={Boolean(pendingResolutions && selectedContract)}
        title="Approve & Cryptographically Lock Waterfall Rules"
        description={
          selectedContract
            ? `Locking ${selectedContract.contract_code} v${selectedContract.current_version_number} computes an immutable SHA-256 rules_hash and unlocks Python Decimal payout execution.`
            : ''
        }
        confirmLabel="Approve & Lock Rules"
        busy={approving}
        error={approveError}
        onCancel={() => {
          setPendingResolutions(null);
          setApproveError(null);
        }}
        onConfirm={async () => {
          if (!selectedContract || !pendingResolutions) return;
          setApproving(true);
          setApproveError(null);
          try {
            await onApproveContract(selectedContract.id, pendingResolutions);
            setPendingResolutions(null);
          } catch (err) {
            setApproveError((err as Error).message);
          } finally {
            setApproving(false);
          }
        }}
      />
    </div>
  );
};

/* ============================================================================
 * 2. SIMULATION HUB (What-If Simulator & Official Settlement Commit)
 * ========================================================================== */

interface SimulationHubProps {
  contracts: ContractRecord[];
  calculations: PersistedCalculationRecord[];
  initialContractId?: string | null;
  userRole: OrgRole;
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
  onOpenContract: (
    contractId: string,
    subTab?: 'compiler' | 'rules' | 'versions' | 'simulator' | 'auditor' | 'activity'
  ) => void;
  onOpenRevenueEngine: () => void;
}

export const SimulationHub: React.FC<SimulationHubProps> = ({
  contracts,
  calculations,
  initialContractId,
  userRole,
  onSimulate,
  onCalculateAndPersist,
  onOpenContract,
  onOpenRevenueEngine,
}) => {
  const defaultContractId = useMemo(() => {
    if (initialContractId && contracts.some((c) => c.id === initialContractId)) {
      return initialContractId;
    }
    const approved = contracts.find((c) => getCurrentVersion(c)?.rules_graph?.approved);
    return approved?.id || contracts[0]?.id || '';
  }, [contracts, initialContractId]);

  const [selectedId, setSelectedId] = useState<string>(defaultContractId);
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
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [periodLabel, setPeriodLabel] = useState(() => {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  });
  const [periodStart, setPeriodStart] = useState(() => {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`;
  });
  const [periodEnd, setPeriodEnd] = useState(() => {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-28`;
  });
  const [confirmCommitInput, setConfirmCommitInput] = useState<CalculationInput | null>(null);
  const [committing, setCommitting] = useState(false);

  useEffect(() => {
    if (!selectedId || !contracts.some((c) => c.id === selectedId)) {
      setSelectedId(defaultContractId);
    }
  }, [contracts, defaultContractId, selectedId]);

  const selectedContract = useMemo(
    () => contracts.find((c) => c.id === selectedId) || null,
    [contracts, selectedId]
  );
  const currentVersion = getCurrentVersion(selectedContract);
  const rulesGraph = currentVersion?.rules_graph || null;

  useEffect(() => {
    setSimResult(null);
    setSensitivity([]);
    setError(null);
    const recoupRules = (rulesGraph?.rules || []).filter((r) => r.type === 'recoupment');
    if (recoupRules.length > 0) {
      const prior: Record<string, string> = {};
      for (const r of recoupRules) {
        prior[r.recipient] = '0.00';
      }
      setSimInput((prev) => ({ ...prev, prior_recouped_by_recipient: prior }));
    }
  }, [selectedId, rulesGraph]);

  const contractCalcs = useMemo(
    () => calculations.filter((c) => c.contract_record_id === selectedContract?.id),
    [calculations, selectedContract?.id]
  );

  const canCommit = userRole === 'ADMIN' || userRole === 'FINANCE';

  return (
    <div className="space-y-6">
      <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
        <div className="space-y-1">
          <h1 className="font-display text-2xl font-bold tracking-tight text-white">
            What-If Simulation & Settlement Engine
          </h1>
          <p className="text-xs text-[#9BB7D0]">
            Model revenue scenarios, inspect step-by-step Python Decimal traces, and commit official period settlements.
          </p>
        </div>

        {contracts.length > 0 && (
          <div className="flex flex-wrap items-center gap-2.5">
            <select
              aria-label="Select contract for simulation"
              value={selectedId}
              onChange={(e) => setSelectedId(e.target.value)}
              className="px-3 py-2 text-xs rounded-lg ss-input min-w-[240px]"
            >
              {contracts.map((c) => {
                const approved = Boolean(getCurrentVersion(c)?.rules_graph?.approved);
                return (
                  <option key={c.id} value={c.id}>
                    {c.contract_code} · {c.title} {approved ? '✓ Locked' : `(${c.status})`}
                  </option>
                );
              })}
            </select>
            {selectedContract && (
              <button
                type="button"
                onClick={() => onOpenContract(selectedContract.id, 'rules')}
                className="px-3.5 py-2 text-xs font-medium rounded-lg ss-btn-secondary whitespace-nowrap cursor-pointer"
              >
                View Rules Graph
              </button>
            )}
          </div>
        )}
      </div>

      {contracts.length === 0 ? (
        <div className="ss-surface rounded-xl p-12 text-center space-y-3">
          <Calculator className="w-8 h-8 text-[#00D9E8] mx-auto" />
          <h2 className="font-display text-base font-semibold text-white">
            No Approved Contracts Available
          </h2>
          <p className="text-xs text-[#9BB7D0] max-w-md mx-auto">
            Compile and approve a contract rules graph to execute deterministic revenue simulations.
          </p>
        </div>
      ) : (
        <>
          {rulesGraph?.approved && canCommit && (
            <div className="ss-surface rounded-xl p-4 grid grid-cols-1 sm:grid-cols-3 gap-3.5 text-xs">
              <div className="space-y-1">
                <label className="block text-[#9BB7D0] font-medium">
                  Settlement Period Label
                </label>
                <input
                  type="text"
                  value={periodLabel}
                  onChange={(e) => setPeriodLabel(e.target.value)}
                  className="w-full px-3 py-2 text-xs font-mono rounded-lg ss-input"
                />
              </div>
              <div className="space-y-1">
                <label className="block text-[#9BB7D0] font-medium">Period Start</label>
                <input
                  type="date"
                  value={periodStart}
                  onChange={(e) => setPeriodStart(e.target.value)}
                  className="w-full px-3 py-2 text-xs font-mono rounded-lg ss-input"
                />
              </div>
              <div className="space-y-1">
                <label className="block text-[#9BB7D0] font-medium">Period End</label>
                <input
                  type="date"
                  value={periodEnd}
                  onChange={(e) => setPeriodEnd(e.target.value)}
                  className="w-full px-3 py-2 text-xs font-mono rounded-lg ss-input"
                />
              </div>
            </div>
          )}

          <SimulatorView
            rulesGraph={rulesGraph}
            simInput={simInput}
            setSimInput={setSimInput}
            simResult={simResult}
            sensitivity={sensitivity}
            running={running}
            error={error}
            onSimulate={async (input, pts) => {
              if (!selectedContract) return;
              setRunning(true);
              setError(null);
              try {
                const res = await onSimulate(selectedContract.id, input, pts);
                setSimResult(res.result);
                setSensitivity(res.sensitivity);
              } catch (err) {
                setError((err as Error).message);
              } finally {
                setRunning(false);
              }
            }}
            onCommitCalculation={(input) => {
              if (!canCommit) {
                setError('Only ADMIN or FINANCE roles can commit official settlement payouts.');
                return;
              }
              setConfirmCommitInput(input);
            }}
            onGoToRules={onOpenRevenueEngine}
          />

          {contractCalcs.length > 0 && (
            <section className="ss-surface rounded-xl overflow-hidden">
              <div className="px-5 py-3.5 border-b border-[#36A8B9]/15 flex items-center justify-between">
                <h3 className="font-display text-sm font-semibold text-white">
                  Persisted Settlement Runs — {selectedContract?.contract_code}
                </h3>
                <span className="font-mono text-xs text-[#7090AD] tabular-nums">
                  {contractCalcs.length} record{contractCalcs.length === 1 ? '' : 's'}
                </span>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-[#36A8B9]/18 bg-[#071426]/65 text-[#7090AD] font-medium">
                      <th className="py-2.5 px-4">Period</th>
                      <th className="py-2.5 px-4 text-right">Gross</th>
                      <th className="py-2.5 px-4 text-right">Net Pool</th>
                      <th className="py-2.5 px-4">Status</th>
                      <th className="py-2.5 px-4">Reconciliation</th>
                      <th className="py-2.5 px-4">Calculated</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#36A8B9]/12 font-mono">
                    {contractCalcs.map((calc) => (
                      <tr key={calc.id} className="hover:bg-[#143352]/40 transition-colors">
                        <td className="py-2.5 px-4 text-white font-semibold">{calc.period_label}</td>
                        <td className="py-2.5 px-4 text-right text-[#C8DCEF] tabular-nums">
                          ${calc.result.gross_revenue}
                        </td>
                        <td className="py-2.5 px-4 text-right text-[#00D9E8] tabular-nums">
                          ${calc.result.net_distributable_revenue}
                        </td>
                        <td className="py-2.5 px-4 text-[#9BB7D0]">{calc.payout_status}</td>
                        <td className="py-2.5 px-4">
                          <span
                            className={
                              calc.result.reconciliation_check.balanced
                                ? 'text-emerald-400'
                                : 'text-rose-400'
                            }
                          >
                            {calc.result.reconciliation_check.balanced ? 'EXACT' : 'VARIANCE'}
                          </span>
                        </td>
                        <td className="py-2.5 px-4 text-[#7090AD] tabular-nums">
                          {new Date(calc.calculated_at).toLocaleDateString()}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}
        </>
      )}

      <ConfirmDialog
        open={Boolean(confirmCommitInput && selectedContract)}
        title="Commit Official Settlement Period"
        description={
          selectedContract && confirmCommitInput
            ? `Persist Python Decimal settlement for ${selectedContract.contract_code} (${periodLabel}) on gross revenue $${confirmCommitInput.gross_revenue} and append a SHA-256 entry to the Audit Ledger.`
            : ''
        }
        confirmLabel="Commit & Persist Settlement"
        busy={committing}
        error={error}
        onCancel={() => setConfirmCommitInput(null)}
        onConfirm={async () => {
          if (!selectedContract || !confirmCommitInput) return;
          setCommitting(true);
          setError(null);
          try {
            const result = await onCalculateAndPersist(selectedContract.id, {
              inputs: confirmCommitInput,
              period_label: periodLabel,
              period_start: periodStart,
              period_end: periodEnd,
            });
            setSimResult(result);
            setConfirmCommitInput(null);
          } catch (err) {
            setError((err as Error).message);
          } finally {
            setCommitting(false);
          }
        }}
      />
    </div>
  );
};

/* ============================================================================
 * 3. ASSURANCE HUB (Approvals & Validation · Webhook Auditor · Audit Ledger)
 * ========================================================================== */

export type AssuranceSubTab = 'approvals' | 'auditor' | 'ledger';

interface AssuranceHubProps {
  initialTab?: AssuranceSubTab;
  contracts: ContractRecord[];
  examples: ExampleContract[];
  ledgerEntries: AuditLedgerEntry[];
  ledgerVerification: {
    valid: boolean;
    total_entries: number;
    head_hash: string;
    broken_at_seq: number | null;
    reason: string;
  } | null;
  backupNotice: string | null;
  orgActivity: ProductActivityEvent[];
  userRole: OrgRole;
  onOpenContract: (
    contractId: string,
    subTab?: 'compiler' | 'rules' | 'versions' | 'simulator' | 'auditor' | 'activity'
  ) => void;
  onAuditWebhook: (contractId: string, webhook: WebhookPayload) => Promise<WebhookAuditResult>;
  onVerifyChain: () => void;
  onCreateBackup: () => void;
  onClearLedger: () => void;
  onExportBundle: () => void;
}

export const AssuranceHub: React.FC<AssuranceHubProps> = ({
  initialTab = 'approvals',
  contracts,
  examples,
  ledgerEntries,
  ledgerVerification,
  backupNotice,
  orgActivity,
  userRole,
  onOpenContract,
  onAuditWebhook,
  onVerifyChain,
  onCreateBackup,
  onClearLedger,
  onExportBundle,
}) => {
  const [tab, setTab] = useState<AssuranceSubTab>(initialTab);
  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  const approvedContracts = useMemo(
    () => contracts.filter((c) => Boolean(getCurrentVersion(c)?.rules_graph?.approved)),
    [contracts]
  );

  const [auditContractId, setAuditContractId] = useState<string>(
    approvedContracts[0]?.id || contracts[0]?.id || ''
  );
  const [auditResult, setAuditResult] = useState<WebhookAuditResult | null>(null);
  const [auditing, setAuditing] = useState(false);
  const [auditError, setAuditError] = useState<string | null>(null);

  useEffect(() => {
    if (!auditContractId || !contracts.some((c) => c.id === auditContractId)) {
      setAuditContractId(approvedContracts[0]?.id || contracts[0]?.id || '');
    }
  }, [approvedContracts, auditContractId, contracts]);

  const selectedAuditContract = useMemo(
    () => contracts.find((c) => c.id === auditContractId) || null,
    [contracts, auditContractId]
  );
  const auditRulesGraph = getCurrentVersion(selectedAuditContract)?.rules_graph || null;

  const pendingReviewContracts = useMemo(
    () =>
      contracts.filter(
        (c) => c.status === 'NEEDS_REVIEW' || c.status === 'COMPILING' || c.status === 'REJECTED' || c.status === 'FAILED'
      ),
    [contracts]
  );

  const canAudit = userRole === 'ADMIN' || userRole === 'FINANCE';

  return (
    <div className="space-y-6">
      <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
        <div className="space-y-1">
          <h1 className="font-display text-2xl font-bold tracking-tight text-white">
            Assurance, Approvals & Audit Trail
          </h1>
          <p className="text-xs text-[#9BB7D0]">
            Human approval gates, external payment webhook auditing, and tamper-evident SHA-256 ledger verification.
          </p>
        </div>

        {/* Clean 3-tab segmented switcher */}
        <div className="inline-flex items-center p-1 bg-[#071426] border border-[#36A8B9]/22 rounded-xl self-start lg:self-auto">
          {(
            [
              {
                id: 'approvals',
                label: 'Approvals & Validation',
                count: pendingReviewContracts.length,
                icon: ShieldCheck,
              },
              { id: 'auditor', label: 'Webhook Auditor', icon: SearchCheck },
              { id: 'ledger', label: 'Audit Ledger', icon: Lock },
            ] as const
          ).map((item) => {
            const Icon = item.icon;
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setTab(item.id)}
                className={`inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg transition-colors whitespace-nowrap cursor-pointer ${
                  active
                    ? 'bg-[#00D9E8]/15 text-[#00D9E8] border border-[#00D9E8]/35'
                    : 'text-[#9BB7D0] hover:text-white border border-transparent'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                <span>{item.label}</span>
                {'count' in item && item.count > 0 && (
                  <span className="font-mono text-[11px] text-amber-300">({item.count})</span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* Sub-tab 1: Approvals & Validation Queue */}
      {tab === 'approvals' && (
        <div className="space-y-6">
          <section className="ss-surface rounded-xl overflow-hidden">
            <div className="px-5 py-4 border-b border-[#36A8B9]/15 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 text-amber-400" />
                <h2 className="font-display text-sm font-semibold text-white">
                  Human Approval & Review Queue ({pendingReviewContracts.length})
                </h2>
              </div>
              <span className="text-xs text-[#7090AD]">
                Zero silent assumptions · Rules lock required prior to calculation
              </span>
            </div>

            {pendingReviewContracts.length === 0 ? (
              <div className="p-8 text-center space-y-2">
                <CheckCircle2 className="w-6 h-6 text-emerald-400 mx-auto" />
                <p className="text-sm font-medium text-white">All compiled contracts are clear</p>
                <p className="text-xs text-[#9BB7D0]">
                  No contracts are currently awaiting human ambiguity resolution or rules_hash approval.
                </p>
              </div>
            ) : (
              <div className="divide-y divide-[#36A8B9]/12">
                {pendingReviewContracts.map((c) => {
                  const ver = getCurrentVersion(c);
                  const ambCount = ver?.rules_graph?.ambiguities?.length || 0;
                  return (
                    <div
                      key={c.id}
                      className="px-5 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4 hover:bg-[#143352]/40 transition-colors"
                    >
                      <div className="space-y-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2 text-xs">
                          <span className="font-mono font-semibold text-[#00D9E8]">
                            {c.contract_code}
                          </span>
                          <span className="text-[#7090AD]" aria-hidden="true">·</span>
                          <span className="font-semibold text-white">{c.title}</span>
                          <span className="text-[#7090AD]" aria-hidden="true">·</span>
                          <span className="font-mono text-amber-300">{c.status}</span>
                        </div>
                        <div className="text-xs text-[#9BB7D0]">
                          Counterparty: {c.counterparty} · v{c.current_version_number}
                          {ambCount > 0 ? ` · ${ambCount} flagged clause${ambCount === 1 ? '' : 's'}` : ''}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => onOpenContract(c.id, 'rules')}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-lg ss-btn-primary whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        <span>Review & Approve</span>
                        <ArrowRight className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <section className="ss-surface rounded-xl overflow-hidden">
            <div className="px-5 py-4 border-b border-[#36A8B9]/15 flex items-center justify-between">
              <h2 className="font-display text-sm font-semibold text-white">
                Contract Verification & Rules Hash Registry ({contracts.length})
              </h2>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-[#36A8B9]/18 bg-[#071426]/65 text-[#7090AD] font-medium">
                    <th className="py-2.5 px-4">Contract</th>
                    <th className="py-2.5 px-4">Status</th>
                    <th className="py-2.5 px-4">Threshold Basis</th>
                    <th className="py-2.5 px-4">Rules Hash (SHA-256)</th>
                    <th className="py-2.5 px-4 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#36A8B9]/12">
                  {contracts.map((c) => {
                    const rg = getCurrentVersion(c)?.rules_graph;
                    return (
                      <tr key={c.id} className="hover:bg-[#143352]/40 transition-colors">
                        <td className="py-3 px-4">
                          <div className="font-semibold text-white">{c.title}</div>
                          <div className="font-mono text-[11px] text-[#7090AD]">
                            {c.contract_code} · v{c.current_version_number}
                          </div>
                        </td>
                        <td className="py-3 px-4 font-mono">
                          <span
                            className={
                              c.status === 'APPROVED' || c.status === 'PROCESSED'
                                ? 'text-emerald-400'
                                : c.status === 'NEEDS_REVIEW'
                                  ? 'text-amber-300'
                                  : c.status === 'REJECTED' || c.status === 'FAILED'
                                    ? 'text-rose-400'
                                    : 'text-[#9BB7D0]'
                            }
                          >
                            {c.status}
                          </span>
                        </td>
                        <td className="py-3 px-4 font-mono text-[#C8DCEF]">
                          {rg ? rg.threshold_basis : '—'}
                        </td>
                        <td className="py-3 px-4 font-mono text-[#7090AD]">
                          {rg?.rules_hash ? `${rg.rules_hash.slice(0, 16)}…` : 'Unlocked'}
                        </td>
                        <td className="py-3 px-4 text-right">
                          <button
                            type="button"
                            onClick={() => onOpenContract(c.id, 'rules')}
                            className="text-[#00D9E8] hover:text-white font-medium cursor-pointer"
                          >
                            Inspect →
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      )}

      {/* Sub-tab 2: Webhook Auditor */}
      {tab === 'auditor' && (
        <div className="space-y-4">
          {contracts.length > 0 && (
            <div className="ss-surface rounded-xl p-4 flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="flex flex-wrap items-center gap-3">
                <span className="font-medium text-[#C8DCEF]">Target Contract:</span>
                <select
                  aria-label="Select contract for webhook audit"
                  value={auditContractId}
                  onChange={(e) => {
                    setAuditContractId(e.target.value);
                    setAuditResult(null);
                    setAuditError(null);
                  }}
                  className="px-3 py-1.5 text-xs rounded-lg ss-input min-w-[240px]"
                >
                  {contracts.map((c) => {
                    const locked = Boolean(getCurrentVersion(c)?.rules_graph?.approved);
                    return (
                      <option key={c.id} value={c.id}>
                        {c.contract_code} · {c.title} {locked ? '✓ Locked' : `(${c.status})`}
                      </option>
                    );
                  })}
                </select>
              </div>
              {!canAudit && (
                <span className="text-amber-300 font-mono">
                  Role {userRole}: ADMIN or FINANCE required to execute webhook audits
                </span>
              )}
            </div>
          )}

          <WebhookAuditorView
            rulesGraph={auditRulesGraph}
            activeExample={null}
            allExamples={examples}
            auditResult={auditResult}
            auditing={auditing}
            auditError={auditError}
            onRunAudit={async (wh) => {
              if (!selectedAuditContract) return;
              if (!canAudit) {
                setAuditError('Only ADMIN or FINANCE roles can execute webhook discrepancy audits.');
                return;
              }
              setAuditing(true);
              setAuditError(null);
              try {
                const res = await onAuditWebhook(selectedAuditContract.id, wh);
                setAuditResult(res);
              } catch (err) {
                setAuditError((err as Error).message);
              } finally {
                setAuditing(false);
              }
            }}
            onGoToRules={() => {
              if (selectedAuditContract) {
                onOpenContract(selectedAuditContract.id, 'rules');
              } else {
                setTab('approvals');
              }
            }}
          />
        </div>
      )}

      {/* Sub-tab 3: SHA-256 Audit Ledger */}
      {tab === 'ledger' && (
        <AuditLedgerView
          entries={ledgerEntries}
          verification={ledgerVerification}
          usageSummary={null}
          backupNotice={backupNotice}
          orgActivity={orgActivity}
          showUsageSection={false}
          onVerifyChain={onVerifyChain}
          onCreateBackup={onCreateBackup}
          onClearLedger={onClearLedger}
          onExportBundle={onExportBundle}
        />
      )}
    </div>
  );
};

/* ============================================================================
 * 4. SETTINGS HUB (Identity Security, Sessions, MFA, AI Token Governance)
 * ========================================================================== */

interface SettingsHubProps {
  currentUser: UserProfile | null;
  activeRole: OrgRole;
  securityStatus: AuthSecurityStatus | null;
  usageSummary: UsageSummaryReport | null;
  onRevokeAllSessions: () => Promise<void>;
  onLinkFirebaseAccount: (idToken: string) => Promise<void>;
}

export const SettingsHub: React.FC<SettingsHubProps> = ({
  currentUser,
  activeRole,
  securityStatus,
  usageSummary,
  onRevokeAllSessions,
  onLinkFirebaseAccount,
}) => {
  const [linkingFirebase, setLinkingFirebase] = useState(false);
  const [confirmRevokeOpen, setConfirmRevokeOpen] = useState(false);
  const [revokingAll, setRevokingAll] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleLinkGoogleAccount = async () => {
    setError(null);
    setNotice(null);
    setLinkingFirebase(true);
    try {
      const fb = await signInWithFirebaseGoogle();
      await onLinkFirebaseAccount(fb.idToken);
      setNotice(
        'Your StreamSplit account is now safely linked to Firebase Authentication. Future sign-ins use Firebase Auth.'
      );
    } catch (err) {
      const msg = (err as Error).message || 'Failed to link Firebase account.';
      if (!msg.includes('auth/popup-closed-by-user')) {
        setError(msg);
      }
    } finally {
      setLinkingFirebase(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <h1 className="font-display text-2xl font-bold tracking-tight text-white">
          Settings, Identity & AI Governance
        </h1>
        <p className="text-xs text-[#9BB7D0]">
          Account security, HttpOnly session management, Firebase IAM readiness, and Gemini token budget tracking.
        </p>
      </div>

      {notice && (
        <div className="p-3.5 bg-emerald-500/12 border border-emerald-400/30 rounded-xl text-xs text-emerald-200">
          {notice}
        </div>
      )}
      {error && (
        <div className="p-3.5 bg-rose-500/12 border border-rose-500/30 rounded-xl text-xs text-rose-200">
          {error}
        </div>
      )}

      {/* Account Identity & Active Sessions */}
      {securityStatus && (
        <section className="ss-surface rounded-xl p-5 sm:p-6 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="font-display text-sm font-semibold text-white">
                Identity Security, Active Sessions & MFA Readiness
              </h2>
              <p className="text-xs text-[#9BB7D0] mt-0.5">
                {currentUser?.name} ({currentUser?.email}) · Role:{' '}
                <span className="font-mono text-[#00D9E8]">{activeRole}</span> · User ID:{' '}
                <span className="font-mono text-[#C8DCEF]">{securityStatus.user.id}</span>
              </p>
            </div>

            <div className="flex items-center gap-2.5 flex-wrap">
              {securityStatus.user.migration_status === 'LEGACY_LOCAL' &&
                securityStatus.firebase.configured &&
                isFirebaseClientConfigured() && (
                  <button
                    type="button"
                    disabled={linkingFirebase}
                    onClick={() => void handleLinkGoogleAccount()}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-lg ss-btn-primary cursor-pointer disabled:opacity-50"
                  >
                    <KeyRound className="w-3.5 h-3.5" />
                    <span>
                      {linkingFirebase ? 'Linking...' : 'Link Google (Migrate to Firebase)'}
                    </span>
                  </button>
                )}
              <button
                type="button"
                onClick={() => setConfirmRevokeOpen(true)}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg ss-btn-danger cursor-pointer"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span>Revoke All Active Sessions</span>
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 border-t border-[#36A8B9]/15 pt-4 text-xs">
            <div className="p-4 rounded-xl bg-[#071426]/65 border border-[#36A8B9]/15 space-y-1">
              <div className="font-medium text-white">Session Enforcement</div>
              <div className="text-[#00D9E8] font-mono">{securityStatus.session_mode}</div>
              <div className="text-[#7090AD]">
                Transport: {securityStatus.auth_method} · Active sessions:{' '}
                {securityStatus.active_sessions.length}
              </div>
            </div>

            <div className="p-4 rounded-xl bg-[#071426]/65 border border-[#36A8B9]/15 space-y-1">
              <div className="font-medium text-white">Firebase Provider Mode</div>
              <div className="text-[#C8DCEF] font-mono">
                {securityStatus.firebase.admin_privileged_mode_enabled
                  ? 'Privileged Admin Enabled'
                  : 'IAM-Safe Public Key Mode'}
              </div>
              <div className="text-[#7090AD]">
                Project: {securityStatus.firebase.project_id || 'Unconfigured'} · Status:{' '}
                {securityStatus.user.migration_status || 'LEGACY_LOCAL'}
              </div>
            </div>

            <div className="p-4 rounded-xl bg-[#071426]/65 border border-[#36A8B9]/15 space-y-1">
              <div className="font-medium text-white flex items-center gap-1.5">
                <ShieldAlert className="w-3.5 h-3.5 text-amber-400" />
                <span>MFA Enrollment Readiness</span>
              </div>
              <div className="text-[#C8DCEF] font-mono">
                Enrolled: {securityStatus.user.mfa_enrolled ? 'Yes' : 'No'} · Provider:{' '}
                {securityStatus.firebase.mfa_provider_ready ? 'Ready' : 'Console Upgrade Required'}
              </div>
              <div className="text-[#7090AD]">
                {securityStatus.firebase.mfa_provider_ready
                  ? 'Multi-factor authentication is active via Identity Platform.'
                  : 'Requires Firebase Identity Platform upgrade in GCP Console.'}
              </div>
            </div>
          </div>

          {securityStatus.active_sessions.length > 0 && (
            <div className="overflow-x-auto border-t border-[#36A8B9]/15 pt-3">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-[#36A8B9]/18 bg-[#071426]/65 text-[#7090AD] font-medium">
                    <th className="py-2.5 px-3">Session ID</th>
                    <th className="py-2.5 px-3">Provider</th>
                    <th className="py-2.5 px-3">MFA</th>
                    <th className="py-2.5 px-3">Created</th>
                    <th className="py-2.5 px-3">Expires</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#36A8B9]/12 font-mono">
                  {securityStatus.active_sessions.map((s) => (
                    <tr key={s.id} className="hover:bg-[#143352]/40 transition-colors">
                      <td className="py-2.5 px-3 text-white">
                        {s.id}{' '}
                        {s.current && <span className="text-[#00D9E8]">(Current)</span>}
                      </td>
                      <td className="py-2.5 px-3 text-[#C8DCEF]">{s.provider}</td>
                      <td className="py-2.5 px-3 text-[#9BB7D0]">
                        {s.mfa_verified ? 'Verified' : 'Single-Factor'}
                      </td>
                      <td className="py-2.5 px-3 text-[#7090AD] tabular-nums">
                        {new Date(s.created_at).toLocaleString()}
                      </td>
                      <td className="py-2.5 px-3 text-[#7090AD] tabular-nums">
                        {new Date(s.expires_at).toLocaleString()}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {/* AI Token Governance & IAM Architecture */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        {usageSummary && (
          <section className="xl:col-span-7 ss-surface rounded-xl p-5 sm:p-6 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Cpu className="w-4 h-4 text-[#00D9E8]" />
                <div>
                  <h3 className="font-display text-sm font-semibold text-white">
                    AI Usage & Token Governance
                  </h3>
                  <p className="text-xs text-[#7090AD]">
                    Server-enforced Gemini 3 Flash thinking budgets (LOW / MEDIUM capped)
                  </p>
                </div>
              </div>
              <span
                className={`font-mono text-xs font-semibold ${
                  usageSummary.alerts.status !== 'OK' ? 'text-rose-400' : 'text-emerald-400'
                }`}
              >
                {usageSummary.alerts.status !== 'OK'
                  ? `Alert: ${usageSummary.alerts.status}`
                  : `Within $${usageSummary.alerts.monthly_budget_usd} monthly cap`}
              </span>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
              <div className="p-3.5 rounded-lg bg-[#071426]/70 border border-[#36A8B9]/15">
                <div className="text-[#7090AD]">Gemini Calls</div>
                <div className="font-mono text-base font-bold text-white tabular-nums mt-0.5">
                  {usageSummary.total_requests}
                </div>
              </div>
              <div className="p-3.5 rounded-lg bg-[#071426]/70 border border-[#36A8B9]/15">
                <div className="text-[#7090AD]">Total Tokens</div>
                <div className="font-mono text-base font-bold text-white tabular-nums mt-0.5">
                  {usageSummary.total_tokens.toLocaleString()}
                </div>
              </div>
              <div className="p-3.5 rounded-lg bg-[#071426]/70 border border-[#36A8B9]/15">
                <div className="text-[#7090AD]">Estimated Cost</div>
                <div className="font-mono text-base font-bold text-[#00D9E8] tabular-nums mt-0.5">
                  ${usageSummary.total_estimated_cost_usd}
                </div>
              </div>
              <div className="p-3.5 rounded-lg bg-[#071426]/70 border border-[#36A8B9]/15">
                <div className="text-[#7090AD]">Thinking Levels</div>
                <div className="font-mono text-xs font-semibold text-[#C8DCEF] tabular-nums mt-1">
                  LOW:{usageSummary.by_thinking_level.LOW} · MED:
                  {usageSummary.by_thinking_level.MEDIUM}
                </div>
              </div>
            </div>
          </section>
        )}

        <section
          className={`${usageSummary ? 'xl:col-span-5' : 'xl:col-span-12'} ss-surface rounded-xl p-5 sm:p-6 space-y-3 text-xs text-[#9BB7D0]`}
        >
          <h3 className="font-display text-sm font-semibold text-white">
            Authentication & IAM Architecture
          </h3>
          <p className="leading-relaxed">
            <strong className="text-white">Active Architecture:</strong> Firebase Auth ID tokens verified via Google public JWK keys + server-managed HttpOnly session cookies with CSRF validation and full server-side revocation.
          </p>
          <p className="leading-relaxed">
            <strong className="text-white">Privileged IAM Upgrade Path:</strong> Grant{' '}
            <code className="font-mono text-[#00D9E8]">roles/firebaseauth.admin</code> to the Cloud Run service account and set{' '}
            <code className="font-mono text-[#00D9E8]">
              STREAMSPLIT_FIREBASE_ADMIN_PRIVILEGED_MODE=true
            </code>{' '}
            to enable Firebase Admin session cookies and external refresh-token revocation.
          </p>
        </section>
      </div>

      <ConfirmDialog
        open={confirmRevokeOpen}
        title="Revoke All Active Sessions"
        description="This immediately invalidates every active HttpOnly session across all browsers and signs you out of StreamSplit AI."
        confirmLabel="Revoke All & Sign Out"
        confirmTone="danger"
        busy={revokingAll}
        error={error}
        onCancel={() => setConfirmRevokeOpen(false)}
        onConfirm={async () => {
          setRevokingAll(true);
          setError(null);
          try {
            await onRevokeAllSessions();
          } catch (err) {
            setError((err as Error).message);
            setRevokingAll(false);
            setConfirmRevokeOpen(false);
          }
        }}
      />
    </div>
  );
};
