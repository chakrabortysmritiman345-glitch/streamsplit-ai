import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  Building2,
  Calculator,
  CheckCircle2,
  Download,
  FileSpreadsheet,
  FileText,
  GitBranch,
  LayoutDashboard,
  LogOut,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  Search,
  Settings,
  ShieldCheck,
  X,
} from 'lucide-react';
import { AuthGateView } from './components/AuthGateView';
import { AuditLedgerView } from './components/AuditLedgerView';
import { BrandLogo } from './components/BrandLogo';
import { ContractCompilerView } from './components/ContractCompilerView';
import { ContractDetailView, type ContractSubTab } from './components/ContractDetailView';
import { ContractsDirectoryView } from './components/ContractsDirectoryView';
import { DashboardView } from './components/DashboardView';
import { FinancialReportsView } from './components/FinancialReportsView';
import { OrganisationSettingsView } from './components/OrganisationSettingsView';
import { RulesGraphView } from './components/RulesGraphView';
import { SimulatorView } from './components/SimulatorView';
import { WebhookAuditorView } from './components/WebhookAuditorView';
import {
  AssuranceHub,
  type AssuranceSubTab,
  RevenueEngineHub,
  SettingsHub,
  SimulationHub,
} from './components/WorkspaceSubHubs';
import { signOutFirebaseClient } from './lib/firebaseClient';
import type {
  AuditLedgerEntry,
  AuthSecurityStatus,
  CalculationInput,
  CalculationResult,
  ContractRecord,
  DashboardSummary,
  ExampleContract,
  FinancialSummaryTotals,
  FirebaseAuthCapabilityStatus,
  OrgMembership,
  OrgRole,
  Organisation,
  PayoutStatus,
  PersistedCalculationRecord,
  ProductActivityEvent,
  UsageSummaryReport,
  UserProfile,
  VersionDiffResult,
  WaterfallRulesGraph,
  WebhookAuditResult,
  WebhookPayload,
} from './types/streamsplit';

type StandaloneTab = 'compiler' | 'rules' | 'simulator' | 'auditor' | 'ledger';
type WorkspaceSection =
  | 'overview'
  | 'contracts'
  | 'contract_detail'
  | 'revenue_engine'
  | 'simulation'
  | 'assurance'
  | 'reports'
  | 'organisation'
  | 'settings';

const DEFAULT_SIM_INPUT: CalculationInput = {
  gross_revenue: '6000.00',
  prior_cumulative_revenue: '0.00',
  prior_recouped_by_recipient: { Studio_A: '0.00' },
  rounding_mode: 'ROUND_HALF_EVEN',
};

function parseHashToSection(hash: string): {
  section: WorkspaceSection;
  contractId?: string;
} | null {
  const clean = hash.replace(/^#\/?/, '').trim().toLowerCase();
  if (!clean) return null;
  if (clean === 'overview' || clean === 'dashboard') return { section: 'overview' };
  if (clean === 'contracts') return { section: 'contracts' };
  if (clean.startsWith('contracts/')) {
    const id = hash.replace(/^#\/?contracts\//i, '').trim();
    if (id) return { section: 'contract_detail', contractId: id };
    return { section: 'contracts' };
  }
  if (clean === 'revenue-engine' || clean === 'revenue_engine') {
    return { section: 'revenue_engine' };
  }
  if (clean === 'simulation') return { section: 'simulation' };
  if (clean === 'assurance' || clean === 'ledger') return { section: 'assurance' };
  if (clean === 'reports') return { section: 'reports' };
  if (clean === 'organisation' || clean === 'org') return { section: 'organisation' };
  if (clean === 'settings') return { section: 'settings' };
  return null;
}

function sectionToHash(section: WorkspaceSection, contractId: string | null): string {
  switch (section) {
    case 'overview':
      return '#overview';
    case 'contracts':
      return '#contracts';
    case 'contract_detail':
      return contractId ? `#contracts/${contractId}` : '#contracts';
    case 'revenue_engine':
      return '#revenue-engine';
    case 'simulation':
      return '#simulation';
    case 'assurance':
      return '#assurance';
    case 'reports':
      return '#reports';
    case 'organisation':
      return '#organisation';
    case 'settings':
      return '#settings';
  }
}

function getUserInitials(name?: string | null, email?: string | null): string {
  const raw = (name || email || 'SS').trim();
  const parts = raw.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  return raw.slice(0, 2).toUpperCase();
}

export default function App() {
  // --- Auth & Multi-Org SaaS Workspace State (HttpOnly server session cookie + in-memory CSRF token only) ---
  const [sessionLoading, setSessionLoading] = useState(true);
  const [hasExistingUsers, setHasExistingUsers] = useState(false);
  const [legacyLocalAuthAllowed, setLegacyLocalAuthAllowed] = useState(true);
  const [standaloneModeAllowed, setStandaloneModeAllowed] = useState(true);
  const [migrationWindowActive, setMigrationWindowActive] = useState(true);
  const [firebaseStatus, setFirebaseStatus] = useState<FirebaseAuthCapabilityStatus | null>(null);
  const [standaloneMode, setStandaloneMode] = useState(false);

  const [csrfToken, setCsrfToken] = useState<string | null>(null);
  const [currentUser, setCurrentUser] = useState<UserProfile | null>(null);
  const [memberships, setMemberships] = useState<OrgMembership[]>([]);
  const [activeOrgId, setActiveOrgId] = useState<string | null>(null);
  const [securityStatus, setSecurityStatus] = useState<AuthSecurityStatus | null>(null);

  const [section, setSection] = useState<WorkspaceSection>('overview');
  const [assuranceTab, setAssuranceTab] = useState<AssuranceSubTab>('approvals');
  const [contractsAutoCreate, setContractsAutoCreate] = useState(false);
  const [simulationFocusContractId, setSimulationFocusContractId] = useState<string | null>(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  // Header interactive widgets (all wired to real workspace data)
  const [globalSearch, setGlobalSearch] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [alertsOpen, setAlertsOpen] = useState(false);
  const searchWrapRef = useRef<HTMLDivElement | null>(null);
  const alertsWrapRef = useRef<HTMLDivElement | null>(null);

  // Workspace data state
  const [dashboardSummary, setDashboardSummary] = useState<DashboardSummary | null>(null);
  const [dashboardLoading, setDashboardLoading] = useState(false);
  const [dashboardError, setDashboardError] = useState<string | null>(null);

  const [contracts, setContracts] = useState<ContractRecord[]>([]);
  const [contractsLoading, setContractsLoading] = useState(false);
  const [selectedContractId, setSelectedContractId] = useState<string | null>(null);
  const [selectedContract, setSelectedContract] = useState<ContractRecord | null>(null);
  const [selectedContractCalcs, setSelectedContractCalcs] = useState<PersistedCalculationRecord[]>([]);
  const [selectedContractActivity, setSelectedContractActivity] = useState<ProductActivityEvent[]>([]);
  const [contractSubTab, setContractSubTab] = useState<ContractSubTab>('compiler');

  const [reportCalcs, setReportCalcs] = useState<PersistedCalculationRecord[]>([]);
  const [reportSummaries, setReportSummaries] = useState<Record<string, FinancialSummaryTotals>>({});
  const [reportsLoading, setReportsLoading] = useState(false);
  const [reportsError, setReportsError] = useState<string | null>(null);

  const [orgMembers, setOrgMembers] = useState<OrgMembership[]>([]);
  const [pendingInvites, setPendingInvites] = useState<
    Array<{ id: string; email: string; name: string; role: OrgRole; created_at: string }>
  >([]);
  const [orgActivity, setOrgActivity] = useState<ProductActivityEvent[]>([]);

  // --- Shared Examples, Ledger & Usage State ---
  const [examples, setExamples] = useState<ExampleContract[]>([]);
  const [activeExample, setActiveExample] = useState<ExampleContract | null>(null);
  const [ledgerEntries, setLedgerEntries] = useState<AuditLedgerEntry[]>([]);
  const [ledgerVerification, setLedgerVerification] = useState<{
    valid: boolean;
    total_entries: number;
    head_hash: string;
    broken_at_seq: number | null;
    reason: string;
  } | null>(null);
  const [usageSummary, setUsageSummary] = useState<UsageSummaryReport | null>(null);
  const [backupNotice, setBackupNotice] = useState<string | null>(null);

  // --- Standalone Phase 1-4 Engine State ---
  const [activeTab, setActiveTab] = useState<StandaloneTab>('compiler');
  const [contractText, setContractText] = useState<string>('');
  const [fileName, setFileName] = useState<string>('Untitled_Agreement.txt');
  const [pdfBase64, setPdfBase64] = useState<string | null>(null);
  const [rulesGraph, setRulesGraph] = useState<WaterfallRulesGraph | null>(null);
  const [compiling, setCompiling] = useState(false);
  const [compileError, setCompileError] = useState<string | null>(null);
  const [approving, setApproving] = useState(false);
  const [approveError, setApproveError] = useState<string | null>(null);
  const [simInput, setSimInput] = useState<CalculationInput>(DEFAULT_SIM_INPUT);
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
  const [auditResult, setAuditResult] = useState<WebhookAuditResult | null>(null);
  const [auditing, setAuditing] = useState(false);
  const [auditError, setAuditError] = useState<string | null>(null);

  const activeMembership = useMemo(
    () => memberships.find((m) => m.org_id === activeOrgId) || memberships[0] || null,
    [memberships, activeOrgId]
  );

  const activeOrg: Organisation | null = useMemo(() => {
    if (!activeMembership) return null;
    if (dashboardSummary && dashboardSummary.org.id === activeMembership.org_id) {
      return dashboardSummary.org;
    }
    return {
      id: activeMembership.org_id,
      name: activeMembership.org_name || activeMembership.org_id,
      slug: activeMembership.org_id.toLowerCase(),
      org_type: activeMembership.org_type || 'studio',
      is_sandbox: Boolean(activeMembership.is_sandbox),
      created_by: '',
      created_at: activeMembership.joined_at,
    };
  }, [activeMembership, dashboardSummary]);

  const activeRole: OrgRole = activeMembership?.role || 'READ_ONLY';

  // Close popovers on outside click
  useEffect(() => {
    const onMouseDown = (e: MouseEvent) => {
      if (searchWrapRef.current && !searchWrapRef.current.contains(e.target as Node)) {
        setSearchOpen(false);
      }
      if (alertsWrapRef.current && !alertsWrapRef.current.contains(e.target as Node)) {
        setAlertsOpen(false);
      }
    };
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, []);

  // Sync URL hash cleanly for bookmarking & backward-compatible section links
  useEffect(() => {
    if (!currentUser) return;
    const nextHash = sectionToHash(section, selectedContractId);
    if (window.location.hash !== nextHash) {
      window.history.replaceState(null, '', nextHash);
    }
  }, [currentUser, section, selectedContractId]);

  const navigateSection = useCallback((next: WorkspaceSection) => {
    setContractsAutoCreate(false);
    setSection(next);
    setMobileNavOpen(false);
  }, []);

  const authHeaders = useCallback(
    (includeOrg = true, includeCsrf = true): Record<string, string> => {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (includeCsrf && csrfToken) headers['X-CSRF-Token'] = csrfToken;
      if (includeOrg && activeOrgId) headers['x-streamsplit-org-id'] = activeOrgId;
      return headers;
    },
    [csrfToken, activeOrgId]
  );

  const workspaceFetch = useCallback(
    (url: string, options: RequestInit = {}, includeOrg = true): Promise<Response> => {
      const method = (options.method || 'GET').toUpperCase();
      const isMutation = !['GET', 'HEAD', 'OPTIONS'].includes(method);
      const baseHeaders = authHeaders(includeOrg, isMutation);
      return fetch(url, {
        ...options,
        credentials: 'include',
        headers: {
          ...baseHeaders,
          ...(options.headers as Record<string, string> | undefined),
        },
      });
    },
    [authHeaders]
  );

  const handleExtractPdf = useCallback(
    async (
      pdfBase64Input: string,
      pdfFileName: string
    ): Promise<{ text: string; totalPages: number }> => {
      const res = await workspaceFetch('/api/contracts/extract-pdf', {
        method: 'POST',
        body: JSON.stringify({ pdfBase64: pdfBase64Input, fileName: pdfFileName }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(
          (typeof data?.error === 'string' && data.error) ||
            `PDF extraction failed (HTTP ${res.status})`
        );
      }
      return {
        text: typeof data?.text === 'string' ? data.text : '',
        totalPages: typeof data?.totalPages === 'number' ? data.totalPages : 0,
      };
    },
    [workspaceFetch]
  );

  const fetchUsage = useCallback(async () => {
    try {
      const res = await fetch('/api/usage', { credentials: 'include' });
      if (!res.ok) return;
      const data = await res.json();
      setUsageSummary(data.usage || null);
    } catch {
      // ignore initial load error
    }
  }, []);

  const fetchLedger = useCallback(async () => {
    try {
      const [ledgerRes] = await Promise.all([
        fetch('/api/ledger', { credentials: 'include' }),
        fetchUsage(),
      ]);
      if (!ledgerRes.ok) return;
      const data = await ledgerRes.json();
      setLedgerEntries(data.entries || []);
      setLedgerVerification(data.verification || null);
    } catch {
      // ignore initial load error
    }
  }, [fetchUsage]);

  useEffect(() => {
    const init = async () => {
      try {
        const [exRes, sessRes] = await Promise.all([
          fetch('/api/examples', { credentials: 'include' }),
          fetch('/api/auth/session', { credentials: 'include' }),
        ]);
        if (exRes.ok) {
          const data = await exRes.json();
          const list = (data.examples || []) as ExampleContract[];
          setExamples(list);
          if (list[0]) {
            setActiveExample(list[0]);
            setContractText(list[0].text);
            setFileName(`${list[0].id}.txt`);
            setSimInput(list[0].default_simulation);
          }
        }
        if (sessRes.ok) {
          const sess = await sessRes.json();
          setHasExistingUsers(Boolean(sess.hasUsers));
          setLegacyLocalAuthAllowed(sess.legacyLocalAuthAllowed !== false);
          setStandaloneModeAllowed(sess.standaloneModeAllowed !== false);
          setMigrationWindowActive(sess.migrationWindowActive !== false);
          setFirebaseStatus(sess.firebase || null);
          if (sess.user) {
            setCurrentUser(sess.user as UserProfile);
            const ms = (sess.memberships || []) as OrgMembership[];
            setMemberships(ms);
            setActiveOrgId(sess.activeOrgId || ms[0]?.org_id || null);
            setCsrfToken(sess.csrfToken || null);
            const parsedHash = parseHashToSection(window.location.hash);
            if (ms.length === 0) {
              setSection('organisation');
            } else if (parsedHash && parsedHash.section !== 'contract_detail') {
              setSection(parsedHash.section);
            } else {
              setSection('overview');
            }
          }
        }
      } catch {
        // ignore
      } finally {
        setSessionLoading(false);
      }
      await fetchLedger();
    };
    void init();
  }, [fetchLedger]);

  // --- Authenticated Workspace Data Loaders ---
  const fetchSecurityStatus = useCallback(async () => {
    if (!currentUser) return;
    try {
      const res = await workspaceFetch('/api/auth/security-status', {}, false);
      if (!res.ok) return;
      const data = await res.json();
      setSecurityStatus(data as AuthSecurityStatus);
      if (data.csrfToken) setCsrfToken(data.csrfToken);
    } catch {
      // ignore
    }
  }, [currentUser, workspaceFetch]);

  const fetchDashboard = useCallback(async () => {
    if (!currentUser || !activeOrgId) return;
    setDashboardLoading(true);
    setDashboardError(null);
    try {
      const res = await workspaceFetch('/api/v1/dashboard');
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to load dashboard');
      setDashboardSummary(data as DashboardSummary);
    } catch (err) {
      setDashboardError((err as Error).message);
    } finally {
      setDashboardLoading(false);
    }
  }, [currentUser, activeOrgId, workspaceFetch]);

  const fetchContracts = useCallback(async () => {
    if (!currentUser || !activeOrgId) return;
    setContractsLoading(true);
    try {
      const res = await workspaceFetch('/api/v1/contracts');
      if (!res.ok) return;
      const data = await res.json();
      setContracts(data.contracts || []);
    } finally {
      setContractsLoading(false);
    }
  }, [currentUser, activeOrgId, workspaceFetch]);

  const fetchContractDetail = useCallback(
    async (contractId: string) => {
      if (!currentUser || !activeOrgId) return;
      const res = await workspaceFetch(`/api/v1/contracts/${contractId}`);
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Failed to load contract details.');
      }
      setSelectedContract(data.contract as ContractRecord);
      setSelectedContractCalcs(data.calculations || []);
      setSelectedContractActivity(data.activity || []);
    },
    [currentUser, activeOrgId, workspaceFetch]
  );

  const fetchReports = useCallback(async () => {
    if (!currentUser || !activeOrgId) return;
    setReportsLoading(true);
    setReportsError(null);
    try {
      const res = await workspaceFetch('/api/v1/reports');
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to load financial reports');
      setReportCalcs(data.calculations || []);
      setReportSummaries(data.summaries_by_currency || {});
    } catch (err) {
      setReportsError((err as Error).message);
    } finally {
      setReportsLoading(false);
    }
  }, [currentUser, activeOrgId, workspaceFetch]);

  const fetchMembers = useCallback(async () => {
    if (!currentUser || !activeOrgId) return;
    const res = await workspaceFetch(`/api/orgs/${activeOrgId}/members`, {}, false);
    if (!res.ok) return;
    const data = await res.json();
    setOrgMembers(data.members || []);
    setPendingInvites(data.pending_invites || []);
  }, [currentUser, activeOrgId, workspaceFetch]);

  const fetchActivity = useCallback(async () => {
    if (!currentUser || !activeOrgId) return;
    const res = await workspaceFetch('/api/v1/activity');
    if (!res.ok) return;
    const data = await res.json();
    setOrgActivity(data.events || []);
  }, [currentUser, activeOrgId, workspaceFetch]);

  const refreshActiveWorkspace = useCallback(async () => {
    if (!currentUser) return;
    await fetchSecurityStatus();
    if (!activeOrgId) return;
    await Promise.all([
      fetchDashboard(),
      fetchContracts(),
      fetchReports(),
      fetchMembers(),
      fetchActivity(),
      fetchLedger(),
    ]);
  }, [
    currentUser,
    activeOrgId,
    fetchSecurityStatus,
    fetchDashboard,
    fetchContracts,
    fetchReports,
    fetchMembers,
    fetchActivity,
    fetchLedger,
  ]);

  useEffect(() => {
    if (currentUser) {
      void refreshActiveWorkspace();
    }
  }, [currentUser, activeOrgId, refreshActiveWorkspace]);

  // Listen to browser hashchange (e.g., manual back/forward)
  useEffect(() => {
    const onHashChange = () => {
      if (!currentUser) return;
      const parsed = parseHashToSection(window.location.hash);
      if (!parsed) return;
      if (parsed.section === 'contract_detail' && parsed.contractId) {
        setSelectedContractId(parsed.contractId);
        setSection('contract_detail');
        void fetchContractDetail(parsed.contractId);
      } else {
        setSection(parsed.section);
      }
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, [currentUser, fetchContractDetail]);

  // --- Authenticated Handlers ---
  const handleAuthenticated = (payload: {
    csrfToken: string | null;
    user: UserProfile;
    memberships: OrgMembership[];
    activeOrgId: string | null;
  }) => {
    setCsrfToken(payload.csrfToken);
    setCurrentUser(payload.user);
    setMemberships(payload.memberships);
    setActiveOrgId(payload.activeOrgId || payload.memberships[0]?.org_id || null);
    setStandaloneMode(false);
    setSelectedContractId(null);
    setSelectedContract(null);
    setSection(payload.memberships.length === 0 ? 'organisation' : 'overview');
  };

  const clearLocalAuthState = () => {
    setCsrfToken(null);
    setCurrentUser(null);
    setMemberships([]);
    setActiveOrgId(null);
    setSecurityStatus(null);
    setDashboardSummary(null);
    setContracts([]);
    setSelectedContractId(null);
    setSelectedContract(null);
    setReportCalcs([]);
    setReportSummaries({});
    setOrgMembers([]);
    setPendingInvites([]);
    setOrgActivity([]);
    setSection('overview');
  };

  const handleSignOut = async () => {
    try {
      await workspaceFetch('/api/auth/logout', { method: 'POST' }, false);
    } catch {
      // ignore
    }
    await signOutFirebaseClient();
    clearLocalAuthState();
  };

  const handleRevokeAllSessions = async () => {
    const res = await workspaceFetch('/api/auth/sessions/revoke-all', { method: 'POST' }, false);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || 'Failed to revoke sessions.');
    }
    await signOutFirebaseClient();
    clearLocalAuthState();
  };

  const handleLinkFirebaseAccount = async (idToken: string) => {
    const res = await workspaceFetch(
      '/api/auth/migration/link-firebase',
      {
        method: 'POST',
        body: JSON.stringify({ idToken }),
      },
      false
    );
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || 'Failed to link Firebase account.');
    }
    if (data.csrfToken) setCsrfToken(data.csrfToken);
    if (data.user) setCurrentUser(data.user);
    if (data.memberships) setMemberships(data.memberships);
    await refreshActiveWorkspace();
  };

  const handleOpenContract = async (contractId: string, subTab: ContractSubTab = 'compiler') => {
    setSelectedContractId(contractId);
    setContractSubTab(subTab);
    setSection('contract_detail');
    setMobileNavOpen(false);
    setSearchOpen(false);
    setAlertsOpen(false);
    await fetchContractDetail(contractId);
  };

  const handleCreateContract = async (payload: {
    title: string;
    counterparty: string;
    contract_type: ContractRecord['contract_type'];
    currency: string;
    contract_code: string;
    original_file_name: string;
    original_text: string;
    pdfBase64?: string;
    compileImmediately: boolean;
  }) => {
    const res = await workspaceFetch('/api/v1/contracts', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || 'Failed to create contract draft.');
    }
    const created = data.contract as ContractRecord;

    if (payload.compileImmediately) {
      const compRes = await workspaceFetch(`/api/v1/contracts/${created.id}/compile`, {
        method: 'POST',
        body: JSON.stringify({ pdfBase64: payload.pdfBase64 }),
      });
      const compData = await compRes.json();
      await refreshActiveWorkspace();
      if (!compRes.ok) {
        setSelectedContractId(created.id);
        setContractSubTab('compiler');
        await fetchContractDetail(created.id);
        setSection('contract_detail');
        throw new Error(compData.error || 'Compilation failed.');
      }
      await handleOpenContract(created.id, 'rules');
      return;
    }

    await refreshActiveWorkspace();
    await handleOpenContract(created.id, 'compiler');
  };

  const handleCompileContract = async (
    contractId: string,
    contractTextOverride?: string,
    overridePdfBase64?: string
  ) => {
    const res = await workspaceFetch(`/api/v1/contracts/${contractId}/compile`, {
      method: 'POST',
      body: JSON.stringify({ contractTextOverride, pdfBase64: overridePdfBase64 }),
    });
    const data = await res.json();
    await Promise.all([fetchContractDetail(contractId), refreshActiveWorkspace()]);
    if (!res.ok) {
      throw new Error(data.error || 'Contract compilation failed.');
    }
  };

  const handleSubmitForReview = async (contractId: string) => {
    const res = await workspaceFetch(`/api/v1/contracts/${contractId}/submit-review`, {
      method: 'POST',
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to submit for review.');
    await Promise.all([fetchContractDetail(contractId), refreshActiveWorkspace()]);
  };

  const handleApproveContract = async (
    contractId: string,
    resolutions: {
      threshold_basis?: 'gross' | 'net';
      deduction_order_status?: 'explicit';
      ambiguity_resolutions?: Record<string, string>;
    }
  ) => {
    const res = await workspaceFetch(`/api/v1/contracts/${contractId}/approve`, {
      method: 'POST',
      body: JSON.stringify({ resolutions }),
    });
    const data = await res.json();
    if (!res.ok) {
      if (data.rulesGraph) {
        await Promise.all([fetchContractDetail(contractId), fetchContracts()]);
      }
      throw new Error(data.error || 'Failed to approve rules graph.');
    }
    await Promise.all([
      selectedContractId === contractId ? fetchContractDetail(contractId) : Promise.resolve(),
      refreshActiveWorkspace(),
    ]);
  };

  const handleRejectContract = async (contractId: string, reason: string) => {
    const res = await workspaceFetch(`/api/v1/contracts/${contractId}/reject`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to reject contract.');
    await Promise.all([fetchContractDetail(contractId), refreshActiveWorkspace()]);
  };

  const handleAddVersion = async (
    contractId: string,
    payload: {
      original_text: string;
      original_file_name: string;
      change_summary: string;
      is_amendment: boolean;
      pdfBase64?: string;
    }
  ) => {
    const res = await workspaceFetch(`/api/v1/contracts/${contractId}/versions`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to add version.');
    await Promise.all([fetchContractDetail(contractId), refreshActiveWorkspace()]);
  };

  const handleFetchDiff = async (
    contractId: string,
    fromVer: number,
    toVer: number
  ): Promise<VersionDiffResult> => {
    const res = await workspaceFetch(
      `/api/v1/contracts/${contractId}/diff?from=${fromVer}&to=${toVer}`
    );
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to compute version diff.');
    return data.diff as VersionDiffResult;
  };

  const handleSimulateContract = async (
    contractId: string,
    inputs: CalculationInput,
    sensitivityGrossAmounts: string[]
  ) => {
    const res = await workspaceFetch(`/api/v1/contracts/${contractId}/simulate`, {
      method: 'POST',
      body: JSON.stringify({ inputs, sensitivityGrossAmounts }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Simulation failed.');
    return {
      result: data.result as CalculationResult,
      sensitivity: (data.sensitivity || []) as Array<{
        gross_revenue: string;
        net_distributable: string;
        recipient_totals: Record<string, string>;
        total_recouped: string;
      }>,
    };
  };

  const handleCalculateAndPersist = async (
    contractId: string,
    payload: {
      inputs: CalculationInput;
      period_label: string;
      period_start: string;
      period_end: string;
    }
  ): Promise<CalculationResult> => {
    const res = await workspaceFetch(`/api/v1/contracts/${contractId}/calculate`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Settlement calculation failed.');
    await Promise.all([
      selectedContractId === contractId ? fetchContractDetail(contractId) : Promise.resolve(),
      refreshActiveWorkspace(),
    ]);
    return data.result as CalculationResult;
  };

  const handleAuditContractWebhook = async (
    contractId: string,
    webhook: WebhookPayload
  ): Promise<WebhookAuditResult> => {
    const res = await workspaceFetch(`/api/v1/contracts/${contractId}/audit-webhook`, {
      method: 'POST',
      body: JSON.stringify({ webhook }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Webhook audit failed.');
    await Promise.all([
      selectedContractId === contractId ? fetchContractDetail(contractId) : Promise.resolve(),
      refreshActiveWorkspace(),
    ]);
    return data.audit as WebhookAuditResult;
  };

  const handleUpdatePayoutStatus = async (
    calcId: string,
    payout_status: PayoutStatus,
    payment_reference?: string
  ) => {
    const res = await workspaceFetch(`/api/v1/reports/${calcId}/payout-status`, {
      method: 'PATCH',
      body: JSON.stringify({ payout_status, payment_reference }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to update payout status.');
    await refreshActiveWorkspace();
  };

  const handleDownloadCsv = async (contractIdFilter: string) => {
    const query =
      contractIdFilter && contractIdFilter !== 'ALL'
        ? `?contractId=${encodeURIComponent(contractIdFilter)}`
        : '';
    const res = await workspaceFetch(`/api/v1/reports/export.csv${query}`);
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'CSV export failed.' }));
      throw new Error(err.error || 'CSV export failed.');
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `streamsplit-${activeOrg?.slug || 'org'}-report.csv`;
    a.click();
    URL.revokeObjectURL(url);
    await fetchActivity();
  };

  const handleDownloadPdfStatement = async (calc: PersistedCalculationRecord) => {
    const res = await workspaceFetch(
      `/api/v1/reports/${encodeURIComponent(calc.id)}/statement.pdf`
    );
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'PDF statement export failed.' }));
      throw new Error(err.error || 'PDF statement export failed.');
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `streamsplit-${calc.contract_code}-${calc.period_label}-statement.pdf`;
    a.click();
    URL.revokeObjectURL(url);
    await fetchActivity();
  };

  const handleSwitchOrg = (orgId: string) => {
    setActiveOrgId(orgId);
    setSelectedContractId(null);
    setSelectedContract(null);
    if (section === 'contract_detail') setSection('overview');
  };

  const handleCreateOrg = async (payload: {
    name: string;
    org_type: Organisation['org_type'];
    is_sandbox: boolean;
    seed_sandbox: boolean;
  }) => {
    const res = await workspaceFetch(
      '/api/orgs',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
      false
    );
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to create organisation.');
    setMemberships(data.memberships || []);
    if (data.organisation?.id) {
      setActiveOrgId(data.organisation.id);
    }
  };

  const handleAddMember = async (payload: { email: string; name: string; role: OrgRole }) => {
    if (!activeOrgId) return;
    const res = await workspaceFetch(
      `/api/orgs/${activeOrgId}/members`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
      false
    );
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to add member.');
    await Promise.all([fetchMembers(), fetchActivity()]);
  };

  const handleUpdateMemberRole = async (memberId: string, role: OrgRole) => {
    if (!activeOrgId) return;
    const res = await workspaceFetch(
      `/api/orgs/${activeOrgId}/members/${memberId}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ role }),
      },
      false
    );
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to update role.');
    await Promise.all([fetchMembers(), fetchActivity()]);
  };

  const handleUpdateMemberStatus = async (memberId: string, status: 'ACTIVE' | 'SUSPENDED') => {
    if (!activeOrgId) return;
    const res = await workspaceFetch(
      `/api/orgs/${activeOrgId}/members/${memberId}/status`,
      {
        method: 'PATCH',
        body: JSON.stringify({ status }),
      },
      false
    );
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to update member status.');
    await Promise.all([fetchMembers(), fetchActivity()]);
  };

  const handleRemoveMember = async (memberId: string) => {
    if (!activeOrgId) return;
    const res = await workspaceFetch(
      `/api/orgs/${activeOrgId}/members/${memberId}`,
      { method: 'DELETE' },
      false
    );
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to remove member.');
    await Promise.all([fetchMembers(), fetchActivity()]);
  };

  const handleSeedSandbox = async () => {
    if (!activeOrgId) return;
    const res = await workspaceFetch(
      `/api/orgs/${activeOrgId}/seed-sandbox`,
      { method: 'POST' },
      false
    );
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to seed sandbox.');
    await refreshActiveWorkspace();
  };

  // --- Shared / Standalone Ledger Actions ---
  const handleVerifyChain = async () => {
    const res = await workspaceFetch('/api/ledger/verify');
    if (res.ok) {
      const data = await res.json();
      setLedgerVerification(data.verification);
    }
  };

  const handleClearLedger = async () => {
    const res = await workspaceFetch('/api/ledger/clear', { method: 'POST' });
    if (res.ok) {
      const data = await res.json();
      setLedgerEntries(data.entries || []);
      setLedgerVerification(data.verification || null);
    }
  };

  const handleCreateBackup = async () => {
    setBackupNotice(null);
    try {
      const res = await workspaceFetch('/api/ledger/backup', { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Backup failed');
      const b = data.backup as {
        backup_file: string;
        entries_count: number;
        bundle_sha256: string;
      };
      setBackupNotice(
        `Snapshot saved: ${b.backup_file} (${b.entries_count} entries · sha256 ${b.bundle_sha256.slice(0, 12)}…)`
      );
    } catch (err) {
      setBackupNotice(`Backup error: ${(err as Error).message}`);
    }
  };

  const handleExportBundle = () => {
    const bundle = {
      exported_at: new Date().toISOString(),
      organisation: activeOrg || undefined,
      rules_graph:
        selectedContract?.versions.find(
          (v) => v.version_number === selectedContract.current_version_number
        )?.rules_graph || rulesGraph,
      latest_calculation: simResult,
      latest_webhook_audit: auditResult,
      ledger_verification: ledgerVerification,
      audit_ledger: ledgerEntries,
    };
    const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `streamsplit-audit-${activeOrg?.slug || rulesGraph?.contract_id || 'bundle'}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  // --- Standalone Phase 1-4 Engine Handlers ---
  const handleSelectExample = (ex: ExampleContract) => {
    setActiveExample(ex);
    setContractText(ex.text);
    setFileName(`${ex.id}.txt`);
    setPdfBase64(null);
    setSimInput(ex.default_simulation);
    setRulesGraph(null);
    setSimResult(null);
    setSensitivity([]);
    setAuditResult(null);
    setCompileError(null);
    setApproveError(null);
  };

  const handleStandaloneCompile = async () => {
    setCompiling(true);
    setCompileError(null);
    setApproveError(null);
    try {
      const res = await fetch('/api/contracts/compile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contractText, pdfBase64, fileName }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Compilation failed');
      setRulesGraph(data.rulesGraph);
      setSimResult(null);
      setSensitivity([]);
      setAuditResult(null);
      await fetchLedger();
    } catch (err) {
      setCompileError((err as Error).message);
    } finally {
      setCompiling(false);
    }
  };

  const runStandaloneSimulation = useCallback(
    async (graph: WaterfallRulesGraph, input: CalculationInput, sensitivityPoints: string[]) => {
      setSimRunning(true);
      setSimError(null);
      try {
        const res = await fetch('/api/engine/simulate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            rulesGraph: graph,
            inputs: input,
            sensitivityGrossAmounts: sensitivityPoints,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Simulation failed');
        setSimResult(data.result);
        setSensitivity(data.sensitivity || []);
      } catch (err) {
        setSimError((err as Error).message);
      } finally {
        setSimRunning(false);
      }
    },
    []
  );

  const handleStandaloneApprove = async (resolutions: {
    threshold_basis?: 'gross' | 'net';
    deduction_order_status?: 'explicit';
    ambiguity_resolutions?: Record<string, string>;
  }) => {
    if (!rulesGraph) return;
    setApproving(true);
    setApproveError(null);
    try {
      const res = await fetch('/api/contracts/approve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rulesGraph, resolutions }),
      });
      const data = await res.json();
      if (!res.ok) {
        if (data.rulesGraph) setRulesGraph(data.rulesGraph);
        throw new Error(data.error || 'Approval failed');
      }
      const locked = data.rulesGraph as WaterfallRulesGraph;
      setRulesGraph(locked);
      await fetchLedger();

      const base = Math.max(1000, Number.parseFloat(simInput.gross_revenue) || 6000);
      const pts = [
        (base * 0.25).toFixed(2),
        (base * 0.5).toFixed(2),
        base.toFixed(2),
        (base * 1.5).toFixed(2),
        (base * 2.5).toFixed(2),
      ];
      await runStandaloneSimulation(locked, simInput, pts);
    } catch (err) {
      setApproveError((err as Error).message);
    } finally {
      setApproving(false);
    }
  };

  const handleStandaloneCommitCalc = async (input: CalculationInput) => {
    if (!rulesGraph) return;
    setSimRunning(true);
    setSimError(null);
    try {
      const res = await fetch('/api/engine/calculate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rulesGraph, inputs: input }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Calculation failed');
      setSimResult(data.result);
      await fetchLedger();
    } catch (err) {
      setSimError((err as Error).message);
    } finally {
      setSimRunning(false);
    }
  };

  const handleStandaloneAudit = async (webhook: WebhookPayload) => {
    if (!rulesGraph) return;
    setAuditing(true);
    setAuditError(null);
    try {
      const res = await fetch('/api/webhooks/audit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rulesGraph, webhook }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Webhook audit failed');
      setAuditResult(data.audit);
      await fetchLedger();
    } catch (err) {
      setAuditError((err as Error).message);
    } finally {
      setAuditing(false);
    }
  };

  // Real client-side global search results across persisted org contracts & settlement periods
  const searchResults = useMemo(() => {
    const q = globalSearch.trim().toLowerCase();
    if (!q) return { contracts: [] as ContractRecord[], calcs: [] as PersistedCalculationRecord[] };
    const matchedContracts = contracts
      .filter(
        (c) =>
          c.title.toLowerCase().includes(q) ||
          c.contract_code.toLowerCase().includes(q) ||
          c.counterparty.toLowerCase().includes(q) ||
          c.status.toLowerCase().includes(q)
      )
      .slice(0, 5);
    const matchedCalcs = reportCalcs
      .filter(
        (c) =>
          c.period_label.toLowerCase().includes(q) ||
          c.contract_code.toLowerCase().includes(q) ||
          c.contract_title.toLowerCase().includes(q) ||
          (c.payment_reference || '').toLowerCase().includes(q)
      )
      .slice(0, 4);
    return { contracts: matchedContracts, calcs: matchedCalcs };
  }, [globalSearch, contracts, reportCalcs]);

  const pendingApprovals = dashboardSummary?.pending_approvals || [];
  const hasAttentionAlert =
    pendingApprovals.length > 0 ||
    (ledgerVerification !== null && !ledgerVerification.valid) ||
    (usageSummary !== null && usageSummary.alerts.status !== 'OK');

  if (sessionLoading) {
    return (
      <div className="min-h-screen bg-[#0B2038] flex flex-col items-center justify-center gap-4 text-xs font-mono text-[#9BB7D0]">
        <BrandLogo size="md" />
        <span>Loading StreamSplit AI workspace...</span>
      </div>
    );
  }

  // Gate 1: Sign-in / Registration Gate (unless user enters Standalone Engine Mode in development)
  if (!currentUser && (!standaloneMode || !standaloneModeAllowed)) {
    return (
      <AuthGateView
        hasExistingUsers={hasExistingUsers}
        legacyLocalAuthAllowed={legacyLocalAuthAllowed}
        standaloneModeAllowed={standaloneModeAllowed}
        migrationWindowActive={migrationWindowActive}
        firebaseStatus={firebaseStatus}
        onAuthenticated={handleAuthenticated}
        onContinueQuickEngine={
          standaloneModeAllowed ? () => setStandaloneMode(true) : undefined
        }
      />
    );
  }

  // Mode B: Unauthenticated Standalone Phase 1-4 Engine View (non-production only)
  if (!currentUser && standaloneMode && standaloneModeAllowed) {
    return (
      <div className="min-h-screen bg-[#0B2038] text-[#F8FAFC] flex flex-col ss-ambient-wave">
        <header className="bg-[#071426]/90 backdrop-blur-md border-b border-[#36A8B9]/18 sticky top-0 z-30">
          <div className="max-w-[1440px] mx-auto px-6 h-16 flex items-center justify-between gap-6">
            <button
              type="button"
              onClick={() => setActiveTab('compiler')}
              className="shrink-0 cursor-pointer flex items-center"
              aria-label="StreamSplit AI Home"
            >
              <BrandLogo size="sm" />
            </button>

            <nav className="hidden md:flex items-center gap-6 text-xs font-medium">
              {(
                [
                  { id: 'compiler', label: 'Compiler' },
                  { id: 'rules', label: 'Rules Graph' },
                  { id: 'simulator', label: 'Simulator' },
                  { id: 'auditor', label: 'Webhook Auditor' },
                  { id: 'ledger', label: 'Audit Ledger' },
                ] as const
              ).map((item) => {
                const active = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setActiveTab(item.id)}
                    className={`py-1.5 transition-colors whitespace-nowrap shrink-0 cursor-pointer border-b-2 ${
                      active
                        ? 'text-[#00D9E8] border-[#00D9E8]'
                        : 'text-[#9BB7D0] border-transparent hover:text-white'
                    }`}
                  >
                    {item.label}
                  </button>
                );
              })}
            </nav>

            <div className="flex items-center gap-2.5 shrink-0">
              <button
                type="button"
                onClick={() => setStandaloneMode(false)}
                className="px-3 py-2 text-xs font-medium rounded-lg ss-btn-secondary whitespace-nowrap shrink-0 cursor-pointer"
              >
                Sign In / Workspaces
              </button>
              <button
                type="button"
                onClick={handleExportBundle}
                className="px-3.5 py-2 text-xs font-semibold rounded-lg ss-btn-primary whitespace-nowrap shrink-0 cursor-pointer"
              >
                Export Audit Proof
              </button>
            </div>
          </div>

          <div className="md:hidden border-t border-[#36A8B9]/15 px-4 py-2 flex items-center gap-4 overflow-x-auto text-xs font-medium">
            {(
              [
                { id: 'compiler', label: 'Compiler' },
                { id: 'rules', label: 'Rules Graph' },
                { id: 'simulator', label: 'Simulator' },
                { id: 'auditor', label: 'Webhook Auditor' },
                { id: 'ledger', label: 'Audit Ledger' },
              ] as const
            ).map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`whitespace-nowrap shrink-0 pb-1 border-b-2 ${
                  activeTab === item.id
                    ? 'text-[#00D9E8] border-[#00D9E8]'
                    : 'text-[#9BB7D0] border-transparent'
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>
        </header>

        <div className="bg-[#091A30] border-b border-[#36A8B9]/15">
          <div className="max-w-[1440px] mx-auto px-6 py-2.5 flex flex-wrap items-center justify-between gap-4 text-xs text-[#9BB7D0]">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-white">Standalone Contract-to-Math Engine</span>
              <span aria-hidden="true">·</span>
              <span>Gemini interprets</span>
              <span aria-hidden="true">·</span>
              <span>Python Decimal calculates</span>
              <span aria-hidden="true">·</span>
              <span>Auditor verifies</span>
            </div>
            <div className="flex flex-wrap items-center gap-2 font-mono">
              <span>Contract: {rulesGraph ? rulesGraph.contract_id : 'None'}</span>
              <span aria-hidden="true">·</span>
              <span
                className={
                  rulesGraph?.approved
                    ? 'text-emerald-400 font-medium'
                    : rulesGraph
                      ? 'text-amber-300 font-medium'
                      : 'text-[#7090AD]'
                }
              >
                {rulesGraph
                  ? rulesGraph.approved
                    ? 'Rules Locked'
                    : 'Approval Required'
                  : 'Uncompiled'}
              </span>
              <span aria-hidden="true">·</span>
              <span>Ledger Entries: {ledgerEntries.length}</span>
            </div>
          </div>
        </div>

        <main className="flex-1 max-w-[1440px] w-full mx-auto px-6 py-6">
          {activeTab === 'compiler' && (
            <ContractCompilerView
              examples={examples}
              contractText={contractText}
              setContractText={setContractText}
              fileName={fileName}
              setFileName={setFileName}
              pdfBase64={pdfBase64}
              setPdfBase64={setPdfBase64}
              rulesGraph={rulesGraph}
              compiling={compiling}
              compileError={compileError}
              onSelectExample={handleSelectExample}
              onCompile={handleStandaloneCompile}
              onExtractPdf={handleExtractPdf}
              onGoToRules={() => setActiveTab('rules')}
            />
          )}
          {activeTab === 'rules' && (
            <RulesGraphView
              rulesGraph={rulesGraph}
              approving={approving}
              approveError={approveError}
              onApprove={handleStandaloneApprove}
              onGoToSimulator={() => setActiveTab('simulator')}
              onGoToCompiler={() => setActiveTab('compiler')}
            />
          )}
          {activeTab === 'simulator' && (
            <SimulatorView
              rulesGraph={rulesGraph}
              simInput={simInput}
              setSimInput={setSimInput}
              simResult={simResult}
              sensitivity={sensitivity}
              running={simRunning}
              error={simError}
              onSimulate={(input, pts) => {
                if (rulesGraph) void runStandaloneSimulation(rulesGraph, input, pts);
              }}
              onCommitCalculation={(input) => {
                void handleStandaloneCommitCalc(input);
              }}
              onGoToRules={() => setActiveTab('rules')}
            />
          )}
          {activeTab === 'auditor' && (
            <WebhookAuditorView
              rulesGraph={rulesGraph}
              activeExample={activeExample}
              allExamples={examples}
              auditResult={auditResult}
              auditing={auditing}
              auditError={auditError}
              onRunAudit={(wh) => {
                void handleStandaloneAudit(wh);
              }}
              onGoToRules={() => setActiveTab('rules')}
            />
          )}
          {activeTab === 'ledger' && (
            <AuditLedgerView
              entries={ledgerEntries}
              verification={ledgerVerification}
              usageSummary={usageSummary}
              backupNotice={backupNotice}
              onVerifyChain={() => {
                void handleVerifyChain();
              }}
              onCreateBackup={() => {
                void handleCreateBackup();
              }}
              onClearLedger={() => {
                void handleClearLedger();
              }}
              onExportBundle={handleExportBundle}
            />
          )}
        </main>
      </div>
    );
  }

  // Mode A: Authenticated Multi-Organisation SaaS Workspace — 8-Section Fintech Navigation
  const navGroups: Array<{
    group: string;
    items: Array<{
      id: Exclude<WorkspaceSection, 'contract_detail'>;
      label: string;
      icon: typeof LayoutDashboard;
      badgeCount?: number;
    }>;
  }> = [
    {
      group: 'Core',
      items: [
        { id: 'overview', label: 'Overview', icon: LayoutDashboard },
        { id: 'contracts', label: 'Contracts', icon: FileText },
      ],
    },
    {
      group: 'Intelligence',
      items: [
        { id: 'revenue_engine', label: 'Revenue Engine', icon: GitBranch },
        { id: 'simulation', label: 'Simulation', icon: Calculator },
      ],
    },
    {
      group: 'Governance',
      items: [
        {
          id: 'assurance',
          label: 'Assurance',
          icon: ShieldCheck,
          badgeCount: pendingApprovals.length > 0 ? pendingApprovals.length : undefined,
        },
        { id: 'reports', label: 'Reports', icon: FileSpreadsheet },
      ],
    },
    {
      group: 'Administration',
      items: [
        { id: 'organisation', label: 'Organisation', icon: Building2 },
        { id: 'settings', label: 'Settings', icon: Settings },
      ],
    },
  ];

  const sectionLabel =
    section === 'overview'
      ? 'Overview'
      : section === 'contracts'
        ? 'Contracts'
        : section === 'contract_detail'
          ? `Contract ${selectedContract?.contract_code || ''}`
          : section === 'revenue_engine'
            ? 'Revenue Engine'
            : section === 'simulation'
              ? 'Simulation'
              : section === 'assurance'
                ? 'Assurance'
                : section === 'reports'
                  ? 'Reports'
                  : section === 'organisation'
                    ? 'Organisation'
                    : 'Settings';

  const initials = getUserInitials(currentUser?.name, currentUser?.email);

  return (
    <div className="min-h-screen bg-[#0B2038] text-[#F8FAFC] flex">
      {/* Desktop Collapsible Left Sidebar (#071426) */}
      <aside
        className={`hidden lg:flex lg:flex-col shrink-0 bg-[#071426] border-r border-[#36A8B9]/16 sticky top-0 h-screen transition-[width] duration-200 ${
          sidebarCollapsed ? 'w-[76px]' : 'w-64'
        }`}
      >
        <div
          className={`h-16 border-b border-[#36A8B9]/15 flex items-center ${
            sidebarCollapsed ? 'justify-center px-2' : 'justify-between px-4'
          }`}
        >
          <button
            type="button"
            onClick={() => navigateSection('overview')}
            className="cursor-pointer flex items-center min-w-0"
            aria-label="StreamSplit AI Overview"
          >
            <BrandLogo variant={sidebarCollapsed ? 'compact' : 'full'} size="sm" />
          </button>
          {!sidebarCollapsed && (
            <button
              type="button"
              onClick={() => setSidebarCollapsed(true)}
              aria-label="Collapse sidebar"
              className="p-1.5 text-[#7090AD] hover:text-white rounded-md transition-colors cursor-pointer"
            >
              <PanelLeftClose className="w-4 h-4" />
            </button>
          )}
        </div>

        {sidebarCollapsed && (
          <div className="flex justify-center py-2.5 border-b border-[#36A8B9]/12">
            <button
              type="button"
              onClick={() => setSidebarCollapsed(false)}
              aria-label="Expand sidebar"
              className="p-1.5 text-[#7090AD] hover:text-white rounded-md transition-colors cursor-pointer"
            >
              <PanelLeftOpen className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* Active Organisation Switcher (Expanded) */}
        {!sidebarCollapsed && (
          <div className="px-4 py-3 border-b border-[#36A8B9]/12 space-y-1.5">
            <div className="text-[10px] font-semibold uppercase tracking-wider text-[#5D7B97]">
              Active Workspace
            </div>
            {memberships.length > 0 ? (
              <select
                aria-label="Switch active organisation"
                value={activeOrgId || ''}
                onChange={(e) => handleSwitchOrg(e.target.value)}
                className="w-full px-2.5 py-1.5 text-xs font-medium rounded-lg ss-input"
              >
                {memberships.map((m) => (
                  <option key={m.org_id} value={m.org_id}>
                    {m.org_name || m.org_id} {m.is_sandbox ? '(Sandbox)' : ''} · {m.role}
                  </option>
                ))}
              </select>
            ) : (
              <div className="text-xs font-mono text-amber-300">No organisation assigned</div>
            )}
          </div>
        )}

        {/* Grouped Navigation */}
        <nav className="flex-1 px-3 py-3 space-y-4 overflow-y-auto">
          {navGroups.map((group) => (
            <div key={group.group} className="space-y-1">
              {!sidebarCollapsed && (
                <div className="px-2.5 pb-1 text-[10px] font-semibold uppercase tracking-wider text-[#5D7B97]">
                  {group.group}
                </div>
              )}
              {group.items.map((item) => {
                const Icon = item.icon;
                const isActive =
                  section === item.id ||
                  (item.id === 'contracts' && section === 'contract_detail');
                return (
                  <button
                    key={item.id}
                    type="button"
                    title={sidebarCollapsed ? item.label : undefined}
                    onClick={() => navigateSection(item.id)}
                    className={`w-full flex items-center ${
                      sidebarCollapsed ? 'justify-center px-2' : 'justify-between px-3'
                    } py-2.5 text-xs font-medium rounded-lg transition-colors cursor-pointer ${
                      isActive
                        ? 'ss-nav-active text-white'
                        : 'text-[#9BB7D0] hover:text-white hover:bg-[#102A43]/60 border border-transparent'
                    }`}
                  >
                    <span className="flex items-center gap-2.5 min-w-0">
                      <Icon
                        className={`w-4 h-4 shrink-0 ${
                          isActive ? 'text-[#00D9E8]' : 'text-[#7090AD]'
                        }`}
                      />
                      {!sidebarCollapsed && <span className="truncate">{item.label}</span>}
                    </span>
                    {!sidebarCollapsed && item.badgeCount !== undefined && (
                      <span className="font-mono text-[11px] font-semibold text-amber-300">
                        {item.badgeCount}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          ))}
        </nav>

        {/* Subtle Cryptographic Assurance Footer Card (matches reference visual direction cleanly) */}
        {!sidebarCollapsed && (
          <div className="px-3 pb-3">
            <div className="rounded-xl bg-[#0B2038]/85 border border-[#36A8B9]/20 p-3.5 space-y-1.5">
              <div className="flex items-center gap-2 text-[#00D9E8]">
                <CheckCircle2 className="w-4 h-4 shrink-0" />
                <span className="text-[11px] font-semibold text-white">
                  Trusted. Verified. Transparent.
                </span>
              </div>
              <p className="text-[11px] text-[#7090AD] leading-snug">
                Python Decimal math · SHA-256 hash-chained audit trail
              </p>
            </div>
          </div>
        )}

        {/* User Footer & Sign Out */}
        <div className="p-3 border-t border-[#36A8B9]/15 space-y-2 text-xs">
          {!sidebarCollapsed && (
            <div className="px-1">
              <div className="font-medium text-white truncate">{currentUser?.name}</div>
              <div className="font-mono text-[11px] text-[#7090AD] truncate">
                {activeRole} · {currentUser?.email}
              </div>
            </div>
          )}
          <button
            type="button"
            title="Sign Out"
            onClick={() => void handleSignOut()}
            className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg ss-btn-secondary cursor-pointer"
          >
            <LogOut className="w-3.5 h-3.5 shrink-0" />
            {!sidebarCollapsed && <span>Sign Out</span>}
          </button>
        </div>
      </aside>

      {/* Mobile Navigation Drawer */}
      {mobileNavOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-[#040C18]/75 backdrop-blur-xs"
            onClick={() => setMobileNavOpen(false)}
          />
          <aside className="relative w-72 max-w-[84vw] bg-[#071426] h-full border-r border-[#36A8B9]/20 flex flex-col z-10">
            <div className="px-4 h-16 border-b border-[#36A8B9]/15 flex items-center justify-between">
              <BrandLogo size="sm" />
              <button
                type="button"
                onClick={() => setMobileNavOpen(false)}
                className="p-1.5 text-[#9BB7D0] hover:text-white cursor-pointer"
                aria-label="Close navigation"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {memberships.length > 0 && (
              <div className="px-4 py-3 border-b border-[#36A8B9]/15 space-y-1.5">
                <div className="text-[10px] font-semibold uppercase tracking-wider text-[#5D7B97]">
                  Active Workspace
                </div>
                <select
                  aria-label="Switch active organisation"
                  value={activeOrgId || ''}
                  onChange={(e) => {
                    handleSwitchOrg(e.target.value);
                    setMobileNavOpen(false);
                  }}
                  className="w-full px-2.5 py-1.5 text-xs font-medium rounded-lg ss-input"
                >
                  {memberships.map((m) => (
                    <option key={m.org_id} value={m.org_id}>
                      {m.org_name || m.org_id} {m.is_sandbox ? '(Sandbox)' : ''} · {m.role}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <nav className="flex-1 p-3 space-y-4 overflow-y-auto">
              {navGroups.map((group) => (
                <div key={group.group} className="space-y-1">
                  <div className="px-2.5 pb-1 text-[10px] font-semibold uppercase tracking-wider text-[#5D7B97]">
                    {group.group}
                  </div>
                  {group.items.map((item) => {
                    const Icon = item.icon;
                    const isActive =
                      section === item.id ||
                      (item.id === 'contracts' && section === 'contract_detail');
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => navigateSection(item.id)}
                        className={`w-full flex items-center justify-between px-3 py-2.5 text-xs font-medium rounded-lg cursor-pointer ${
                          isActive
                            ? 'ss-nav-active text-white'
                            : 'text-[#9BB7D0] hover:bg-[#102A43]/60 hover:text-white'
                        }`}
                      >
                        <span className="flex items-center gap-2.5">
                          <Icon
                            className={`w-4 h-4 shrink-0 ${
                              isActive ? 'text-[#00D9E8]' : 'text-[#7090AD]'
                            }`}
                          />
                          <span>{item.label}</span>
                        </span>
                        {item.badgeCount !== undefined && (
                          <span className="font-mono text-[11px] font-semibold text-amber-300">
                            {item.badgeCount}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              ))}
            </nav>

            <div className="p-4 border-t border-[#36A8B9]/15 space-y-2 text-xs">
              <div className="font-mono text-[#9BB7D0] truncate">
                {currentUser?.email} · {activeRole}
              </div>
              <button
                type="button"
                onClick={() => void handleSignOut()}
                className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg ss-btn-secondary cursor-pointer"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span>Sign Out</span>
              </button>
            </div>
          </aside>
        </div>
      )}

      {/* Main Application Shell */}
      <div className="flex-1 min-w-0 flex flex-col ss-ambient-wave">
        <header className="bg-[#071426]/85 backdrop-blur-md border-b border-[#36A8B9]/16 sticky top-0 z-30">
          <div className="max-w-[1440px] mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-4">
            {/* Left: Mobile Menu + Breadcrumb */}
            <div className="flex items-center gap-3 min-w-0">
              <button
                type="button"
                onClick={() => setMobileNavOpen(true)}
                className="lg:hidden p-2 text-[#9BB7D0] hover:text-white border border-[#36A8B9]/25 rounded-lg cursor-pointer"
                aria-label="Open menu"
              >
                <Menu className="w-4 h-4" />
              </button>

              <div className="hidden xl:flex items-center gap-2 text-xs min-w-0">
                <span className="text-[#7090AD] truncate max-w-[180px]">
                  {activeOrg ? activeOrg.name : 'Workspace'}
                </span>
                <span className="text-[#5D7B97]" aria-hidden="true">/</span>
                <span className="font-medium text-white truncate">{sectionLabel}</span>
              </div>
            </div>

            {/* Center: Real Working Global Search across Contracts & Settlement Periods */}
            <div ref={searchWrapRef} className="relative flex-1 max-w-md">
              <Search className="w-3.5 h-3.5 text-[#7090AD] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={globalSearch}
                onFocus={() => setSearchOpen(true)}
                onChange={(e) => {
                  setGlobalSearch(e.target.value);
                  setSearchOpen(true);
                }}
                placeholder="Search contracts, counterparties, or periods..."
                aria-label="Search workspace contracts and settlement periods"
                className="w-full pl-9 pr-8 py-2 text-xs rounded-lg ss-input"
              />
              {globalSearch && (
                <button
                  type="button"
                  onClick={() => {
                    setGlobalSearch('');
                    setSearchOpen(false);
                  }}
                  aria-label="Clear search"
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#7090AD] hover:text-white cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}

              {searchOpen && globalSearch.trim().length > 0 && (
                <div className="absolute left-0 right-0 mt-2 bg-[#0F2740] border border-[#36A8B9]/30 rounded-xl shadow-2xl overflow-hidden z-40">
                  {searchResults.contracts.length === 0 && searchResults.calcs.length === 0 ? (
                    <div className="p-4 text-xs text-[#7090AD] text-center">
                      No matching contracts or settlement periods in this organisation.
                    </div>
                  ) : (
                    <div className="divide-y divide-[#36A8B9]/15 max-h-80 overflow-y-auto text-xs">
                      {searchResults.contracts.length > 0 && (
                        <div className="p-2">
                          <div className="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-[#5D7B97]">
                            Contracts
                          </div>
                          {searchResults.contracts.map((c) => (
                            <button
                              key={c.id}
                              type="button"
                              onClick={() => {
                                setGlobalSearch('');
                                void handleOpenContract(c.id, 'compiler');
                              }}
                              className="w-full text-left px-2.5 py-2 rounded-lg hover:bg-[#143352] flex items-center justify-between gap-2 cursor-pointer"
                            >
                              <div className="min-w-0">
                                <div className="font-medium text-white truncate">{c.title}</div>
                                <div className="font-mono text-[11px] text-[#7090AD] truncate">
                                  {c.contract_code} · {c.counterparty}
                                </div>
                              </div>
                              <span className="font-mono text-[11px] text-[#00D9E8] shrink-0">
                                {c.status}
                              </span>
                            </button>
                          ))}
                        </div>
                      )}
                      {searchResults.calcs.length > 0 && (
                        <div className="p-2">
                          <div className="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-[#5D7B97]">
                            Settlement Periods
                          </div>
                          {searchResults.calcs.map((calc) => (
                            <button
                              key={calc.id}
                              type="button"
                              onClick={() => {
                                setGlobalSearch('');
                                setSearchOpen(false);
                                navigateSection('reports');
                              }}
                              className="w-full text-left px-2.5 py-2 rounded-lg hover:bg-[#143352] flex items-center justify-between gap-2 cursor-pointer"
                            >
                              <div className="min-w-0">
                                <div className="font-medium text-white truncate">
                                  {calc.period_label} · {calc.contract_code}
                                </div>
                                <div className="font-mono text-[11px] text-[#7090AD] truncate">
                                  Gross ${calc.result.gross_revenue} · {calc.payout_status}
                                </div>
                              </div>
                              <span className="text-[11px] text-[#00D9E8] shrink-0">Report →</span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Right: Alerts Popover, Audit Export & User Profile */}
            <div className="flex items-center gap-2.5 shrink-0">
              {/* Interactive Governance Alerts / Approvals Popover */}
              <div ref={alertsWrapRef} className="relative">
                <button
                  type="button"
                  onClick={() => setAlertsOpen((v) => !v)}
                  aria-label="Governance alerts and pending approvals"
                  className="relative p-2 rounded-lg text-[#9BB7D0] hover:text-white hover:bg-[#102A43] border border-[#36A8B9]/20 transition-colors cursor-pointer"
                >
                  <Bell className="w-4 h-4" />
                  {hasAttentionAlert && (
                    <span
                      className="w-2 h-2 rounded-full bg-amber-400 absolute top-1.5 right-1.5"
                      aria-hidden="true"
                    />
                  )}
                </button>

                {alertsOpen && (
                  <div className="absolute right-0 mt-2 w-80 bg-[#0F2740] border border-[#36A8B9]/30 rounded-xl shadow-2xl overflow-hidden z-40">
                    <div className="px-4 py-3 border-b border-[#36A8B9]/15 flex items-center justify-between">
                      <span className="text-xs font-semibold text-white">
                        Governance & Integrity Status
                      </span>
                      <span className="font-mono text-[11px] text-[#7090AD]">{activeRole}</span>
                    </div>

                    <div className="divide-y divide-[#36A8B9]/12 text-xs max-h-80 overflow-y-auto">
                      {pendingApprovals.length > 0 ? (
                        <div className="p-3 space-y-2">
                          <div className="flex items-center gap-1.5 text-amber-300 font-semibold">
                            <AlertTriangle className="w-3.5 h-3.5" />
                            <span>
                              {pendingApprovals.length} Pending Approval
                              {pendingApprovals.length === 1 ? '' : 's'}
                            </span>
                          </div>
                          {pendingApprovals.slice(0, 4).map((c) => (
                            <button
                              key={c.id}
                              type="button"
                              onClick={() => void handleOpenContract(c.id, 'rules')}
                              className="w-full text-left px-2.5 py-2 rounded-lg bg-[#071426]/70 hover:bg-[#143352] transition-colors cursor-pointer"
                            >
                              <div className="font-medium text-white truncate">{c.title}</div>
                              <div className="font-mono text-[11px] text-[#9BB7D0]">
                                {c.contract_code} · Review Rules Graph →
                              </div>
                            </button>
                          ))}
                        </div>
                      ) : (
                        <div className="p-3.5 flex items-center gap-2 text-emerald-300">
                          <CheckCircle2 className="w-4 h-4 shrink-0" />
                          <span>No pending contract approvals</span>
                        </div>
                      )}

                      <button
                        type="button"
                        onClick={() => {
                          setAlertsOpen(false);
                          setAssuranceTab('ledger');
                          navigateSection('assurance');
                        }}
                        className="w-full text-left p-3.5 hover:bg-[#143352]/60 transition-colors cursor-pointer flex items-center justify-between"
                      >
                        <div>
                          <div className="font-medium text-white">Audit Ledger Chain</div>
                          <div className="font-mono text-[11px] text-[#7090AD]">
                            {ledgerVerification
                              ? ledgerVerification.valid
                                ? `Verified · ${ledgerVerification.total_entries} entries`
                                : `Integrity issue at seq #${ledgerVerification.broken_at_seq}`
                              : 'Inspect hash chain'}
                          </div>
                        </div>
                        <span className="text-[#00D9E8]">Open →</span>
                      </button>

                      {usageSummary && usageSummary.alerts.status !== 'OK' && (
                        <button
                          type="button"
                          onClick={() => {
                            setAlertsOpen(false);
                            navigateSection('settings');
                          }}
                          className="w-full text-left p-3.5 bg-rose-500/10 hover:bg-rose-500/15 transition-colors cursor-pointer"
                        >
                          <div className="font-semibold text-rose-300">
                            AI Token Budget Alert ({usageSummary.alerts.status})
                          </div>
                          <div className="text-[11px] text-rose-200/80">
                            ${usageSummary.total_estimated_cost_usd} of $
                            {usageSummary.alerts.monthly_budget_usd} monthly cap
                          </div>
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>

              <button
                type="button"
                onClick={handleExportBundle}
                className="hidden sm:inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg ss-btn-secondary whitespace-nowrap cursor-pointer"
              >
                <Download className="w-3.5 h-3.5 text-[#00D9E8]" />
                <span>Audit Proof</span>
              </button>

              <button
                type="button"
                onClick={() => navigateSection('settings')}
                className="flex items-center gap-2.5 pl-1.5 pr-2.5 py-1 rounded-lg hover:bg-[#102A43] border border-[#36A8B9]/20 transition-colors cursor-pointer"
                title="Account & Settings"
              >
                <span className="w-7 h-7 rounded-full bg-[#00D9E8]/15 border border-[#00D9E8]/35 text-[#00D9E8] font-mono text-[11px] font-bold flex items-center justify-center shrink-0">
                  {initials}
                </span>
                <span className="hidden md:block text-left leading-tight max-w-[120px]">
                  <span className="block text-xs font-medium text-white truncate">
                    {currentUser?.name}
                  </span>
                  <span className="block text-[10px] font-mono text-[#7090AD] truncate">
                    {activeRole}
                  </span>
                </span>
              </button>
            </div>
          </div>
        </header>

        <main className="flex-1 max-w-[1440px] w-full mx-auto px-4 sm:px-6 py-6">
          {!activeOrgId && section !== 'organisation' && section !== 'settings' ? (
            <div className="ss-surface rounded-xl p-10 text-center space-y-4 max-w-lg mx-auto my-8">
              <h2 className="font-display text-base font-semibold text-white">
                No Organisation Workspace Selected
              </h2>
              <p className="text-xs text-[#9BB7D0]">
                Create a new organisation or wait for an administrator to invite your email address.
              </p>
              <button
                type="button"
                onClick={() => navigateSection('organisation')}
                className="px-4 py-2 text-xs font-semibold rounded-lg ss-btn-primary cursor-pointer"
              >
                Open Organisation & Access
              </button>
            </div>
          ) : (
            <>
              {section === 'overview' && (
                <DashboardView
                  summary={dashboardSummary}
                  calculations={reportCalcs}
                  ledgerVerification={ledgerVerification}
                  currentUser={currentUser}
                  loading={dashboardLoading}
                  error={dashboardError}
                  userRole={activeRole}
                  onOpenContract={(id, sub) => void handleOpenContract(id, sub)}
                  onNewContract={() => {
                    setContractsAutoCreate(true);
                    setSection('contracts');
                  }}
                  onOpenContracts={() => navigateSection('contracts')}
                  onOpenSimulation={() => {
                    setSimulationFocusContractId(null);
                    navigateSection('simulation');
                  }}
                  onOpenAssurance={(tab = 'approvals') => {
                    setAssuranceTab(tab);
                    navigateSection('assurance');
                  }}
                  onOpenReports={() => navigateSection('reports')}
                  onOpenActivity={() => navigateSection('organisation')}
                />
              )}

              {section === 'contracts' && (
                <ContractsDirectoryView
                  key={contractsAutoCreate ? 'create-open' : 'browse'}
                  contracts={contracts}
                  examples={examples}
                  loading={contractsLoading}
                  userRole={activeRole}
                  initialShowCreate={contractsAutoCreate}
                  onSelectContract={(id) => void handleOpenContract(id, 'compiler')}
                  onCreateContract={handleCreateContract}
                  onExtractPdf={handleExtractPdf}
                />
              )}

              {section === 'contract_detail' && selectedContract && (
                <ContractDetailView
                  contract={selectedContract}
                  calculations={selectedContractCalcs}
                  activity={selectedContractActivity}
                  examples={examples}
                  userRole={activeRole}
                  initialSubTab={contractSubTab}
                  onBack={() => {
                    setSelectedContractId(null);
                    navigateSection('contracts');
                  }}
                  onCompileVersion={handleCompileContract}
                  onSubmitForReview={handleSubmitForReview}
                  onApproveContract={handleApproveContract}
                  onRejectContract={handleRejectContract}
                  onAddVersion={handleAddVersion}
                  onExtractPdf={handleExtractPdf}
                  onFetchDiff={handleFetchDiff}
                  onSimulate={handleSimulateContract}
                  onCalculateAndPersist={handleCalculateAndPersist}
                  onAuditWebhook={handleAuditContractWebhook}
                />
              )}

              {section === 'contract_detail' && !selectedContract && selectedContractId && (
                <div className="p-10 ss-surface rounded-xl text-center text-xs font-mono text-[#9BB7D0]">
                  Loading contract {selectedContractId}...
                </div>
              )}

              {section === 'revenue_engine' && (
                <RevenueEngineHub
                  contracts={contracts}
                  calculations={reportCalcs}
                  userRole={activeRole}
                  onApproveContract={handleApproveContract}
                  onOpenContract={(id, sub) => void handleOpenContract(id, sub)}
                  onOpenSimulation={(cid) => {
                    setSimulationFocusContractId(cid || null);
                    navigateSection('simulation');
                  }}
                  onOpenContracts={() => navigateSection('contracts')}
                />
              )}

              {section === 'simulation' && (
                <SimulationHub
                  contracts={contracts}
                  calculations={reportCalcs}
                  initialContractId={simulationFocusContractId}
                  userRole={activeRole}
                  onSimulate={handleSimulateContract}
                  onCalculateAndPersist={handleCalculateAndPersist}
                  onOpenContract={(id, sub) => void handleOpenContract(id, sub)}
                  onOpenRevenueEngine={() => navigateSection('revenue_engine')}
                />
              )}

              {section === 'assurance' && (
                <AssuranceHub
                  initialTab={assuranceTab}
                  contracts={contracts}
                  examples={examples}
                  ledgerEntries={ledgerEntries}
                  ledgerVerification={ledgerVerification}
                  backupNotice={backupNotice}
                  orgActivity={orgActivity}
                  userRole={activeRole}
                  onOpenContract={(id, sub) => void handleOpenContract(id, sub)}
                  onAuditWebhook={handleAuditContractWebhook}
                  onVerifyChain={() => void handleVerifyChain()}
                  onCreateBackup={() => void handleCreateBackup()}
                  onClearLedger={() => void handleClearLedger()}
                  onExportBundle={handleExportBundle}
                />
              )}

              {section === 'reports' && (
                <FinancialReportsView
                  contracts={contracts}
                  calculations={reportCalcs}
                  summariesByCurrency={reportSummaries}
                  loading={reportsLoading}
                  error={reportsError}
                  userRole={activeRole}
                  onDownloadCsv={handleDownloadCsv}
                  onDownloadPdfStatement={handleDownloadPdfStatement}
                  onUpdatePayoutStatus={handleUpdatePayoutStatus}
                />
              )}

              {section === 'organisation' && (
                <OrganisationSettingsView
                  memberships={memberships}
                  activeOrg={activeOrg}
                  activeRole={activeRole}
                  members={orgMembers}
                  pendingInvites={pendingInvites}
                  orgActivity={orgActivity}
                  securityStatus={securityStatus}
                  onSwitchOrg={handleSwitchOrg}
                  onCreateOrg={handleCreateOrg}
                  onAddMember={handleAddMember}
                  onUpdateMemberRole={handleUpdateMemberRole}
                  onUpdateMemberStatus={handleUpdateMemberStatus}
                  onRemoveMember={handleRemoveMember}
                  onSeedSandbox={handleSeedSandbox}
                  onOpenSettings={() => navigateSection('settings')}
                />
              )}

              {section === 'settings' && (
                <SettingsHub
                  currentUser={currentUser}
                  activeRole={activeRole}
                  securityStatus={securityStatus}
                  usageSummary={usageSummary}
                  onRevokeAllSessions={handleRevokeAllSessions}
                  onLinkFirebaseAccount={handleLinkFirebaseAccount}
                />
              )}
            </>
          )}
        </main>
      </div>
    </div>
  );
}
