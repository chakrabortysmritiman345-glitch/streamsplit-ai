import React, { useEffect, useMemo, useRef, useState } from 'react';
import { FilePlus2, Loader2, Search, Upload, X } from 'lucide-react';
import type {
  ContractLifecycleStatus,
  ContractRecord,
  ExampleContract,
  OrgRole,
} from '../types/streamsplit';

interface ContractsDirectoryViewProps {
  contracts: ContractRecord[];
  examples: ExampleContract[];
  loading: boolean;
  userRole: OrgRole;
  initialShowCreate?: boolean;
  onSelectContract: (contractId: string) => void;
  onCreateContract: (payload: {
    title: string;
    counterparty: string;
    contract_type: ContractRecord['contract_type'];
    currency: string;
    contract_code: string;
    original_file_name: string;
    original_text: string;
    pdfBase64?: string;
    compileImmediately: boolean;
  }) => Promise<void>;
  onExtractPdf: (pdfBase64: string, fileName: string) => Promise<{ text: string; totalPages: number }>;
}

const STATUS_OPTIONS: Array<'ALL' | ContractLifecycleStatus> = [
  'ALL',
  'DRAFT',
  'COMPILING',
  'NEEDS_REVIEW',
  'APPROVED',
  'PROCESSED',
  'REJECTED',
  'FAILED',
];

export const ContractsDirectoryView: React.FC<ContractsDirectoryViewProps> = ({
  contracts,
  examples,
  loading,
  userRole,
  initialShowCreate = false,
  onSelectContract,
  onCreateContract,
  onExtractPdf,
}) => {
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'ALL' | ContractLifecycleStatus>('ALL');
  const [typeFilter, setTypeFilter] = useState<string>('ALL');

  const [showCreate, setShowCreate] = useState(initialShowCreate);
  const [title, setTitle] = useState('');
  const [counterparty, setCounterparty] = useState('');
  const [contractType, setContractType] = useState<ContractRecord['contract_type']>('creator_studio');
  const [currency, setCurrency] = useState('USD');
  const [contractCode, setContractCode] = useState('');
  const [fileName, setFileName] = useState('agreement.txt');
  const [contractText, setContractText] = useState('');
  const [pdfBase64, setPdfBase64] = useState<string | undefined>(undefined);
  const [extractingPdf, setExtractingPdf] = useState(false);
  const [compileImmediately, setCompileImmediately] = useState(true);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const canCreate = userRole === 'ADMIN' || userRole === 'FINANCE';

  useEffect(() => {
    if (initialShowCreate && canCreate) {
      setShowCreate(true);
    }
  }, [initialShowCreate, canCreate]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return contracts.filter((c) => {
      if (statusFilter !== 'ALL' && c.status !== statusFilter) return false;
      if (typeFilter !== 'ALL' && c.contract_type !== typeFilter) return false;
      if (
        q &&
        !c.title.toLowerCase().includes(q) &&
        !c.contract_code.toLowerCase().includes(q) &&
        !c.counterparty.toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [contracts, search, statusFilter, typeFilter]);

  const handleLoadExample = (ex: ExampleContract) => {
    setTitle(ex.title);
    setContractCode(ex.id);
    setContractType(ex.category);
    setFileName(`${ex.id}.txt`);
    setContractText(ex.text);
    setPdfBase64(undefined);
    setCounterparty(
      ex.category === 'creator_studio'
        ? 'Aria Vance / Studio_A'
        : ex.category === 'saas_partnership'
          ? 'Apex Enterprise Partners'
          : 'Affiliate Network'
    );
  };

  const handleFile = async (file: File) => {
    setCreateError(null);
    setFileName(file.name);
    if (!title.trim()) {
      setTitle(file.name.replace(/\.[^.]+$/, ''));
    }
    const isPdf = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
    if (isPdf) {
      setExtractingPdf(true);
      try {
        const buf = await file.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let bin = '';
        for (let i = 0; i < bytes.byteLength; i++) bin += String.fromCharCode(bytes[i]);
        const b64 = btoa(bin);
        setPdfBase64(b64);

        const data = await onExtractPdf(b64, file.name);
        setContractText(data.text || '');
      } catch (err) {
        setPdfBase64(undefined);
        setCreateError((err as Error).message || 'PDF extraction failed');
      } finally {
        setExtractingPdf(false);
      }
      return;
    }

    const txt = await file.text();
    setPdfBase64(undefined);
    setContractText(txt);
  };

  const handleSubmitCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreating(true);
    setCreateError(null);
    try {
      await onCreateContract({
        title,
        counterparty,
        contract_type: contractType,
        currency,
        contract_code: contractCode,
        original_file_name: fileName,
        original_text: contractText,
        pdfBase64,
        compileImmediately,
      });
      setShowCreate(false);
      setTitle('');
      setCounterparty('');
      setContractCode('');
      setContractText('');
      setPdfBase64(undefined);
    } catch (err) {
      setCreateError((err as Error).message);
    } finally {
      setCreating(false);
    }
  };

  const statusTone = (status: ContractLifecycleStatus) => {
    if (status === 'APPROVED' || status === 'PROCESSED') return 'text-emerald-400 font-semibold';
    if (status === 'NEEDS_REVIEW' || status === 'COMPILING') return 'text-amber-400 font-semibold';
    if (status === 'REJECTED' || status === 'FAILED') return 'text-rose-400 font-semibold';
    return 'text-[#9BB7D0] font-medium';
  };

  return (
    <div className="space-y-6">
      {/* Header & Search/Filter Toolbar */}
      <section className="ss-surface rounded-xl p-5 sm:p-6 space-y-5">
        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
          <div className="space-y-1">
            <h1 className="font-display text-xl font-bold text-white">Contracts Directory</h1>
            <p className="text-xs text-[#9BB7D0]">
              Upload agreements, manage versions, and track lifecycle progression from Draft through Approved and Processed.
            </p>
          </div>
          {canCreate && (
            <button
              type="button"
              onClick={() => setShowCreate((v) => !v)}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs rounded-lg ss-btn-primary whitespace-nowrap shrink-0 cursor-pointer"
            >
              <FilePlus2 className="w-3.5 h-3.5" />
              <span>{showCreate ? 'Close Upload Form' : 'Upload New Contract'}</span>
            </button>
          )}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-12 gap-3 pt-4 border-t border-[#36A8B9]/15">
          <div className="md:col-span-6 relative">
            <Search className="w-3.5 h-3.5 text-[#7090AD] absolute left-3.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search by contract title, reference code, or counterparty..."
              aria-label="Search contracts"
              className="w-full pl-9 pr-3 py-2 text-xs rounded-lg ss-input"
            />
          </div>
          <div className="md:col-span-3">
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as 'ALL' | ContractLifecycleStatus)}
              aria-label="Filter by lifecycle status"
              className="w-full px-3 py-2 text-xs rounded-lg ss-input"
            >
              {STATUS_OPTIONS.map((s) => (
                <option key={s} value={s}>
                  {s === 'ALL' ? 'All Lifecycle Statuses' : s}
                </option>
              ))}
            </select>
          </div>
          <div className="md:col-span-3">
            <select
              value={typeFilter}
              onChange={(e) => setTypeFilter(e.target.value)}
              aria-label="Filter by contract type"
              className="w-full px-3 py-2 text-xs rounded-lg ss-input"
            >
              <option value="ALL">All Agreement Types</option>
              <option value="creator_studio">Creator–Studio</option>
              <option value="saas_partnership">SaaS Partnership</option>
              <option value="affiliate">Affiliate / Licensing</option>
              <option value="other">Other</option>
            </select>
          </div>
        </div>
      </section>

      {/* Inline Create Contract Drawer */}
      {showCreate && canCreate && (
        <section className="ss-surface rounded-xl p-6 space-y-5 border-[#00D9E8]/35">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#36A8B9]/18 pb-4">
            <h2 className="font-display text-sm font-semibold text-white">
              Create & Upload New Contract Agreement
            </h2>
            <div className="flex flex-wrap items-center gap-2">
              {examples.map((ex) => (
                <button
                  key={ex.id}
                  type="button"
                  onClick={() => handleLoadExample(ex)}
                  className="px-2.5 py-1.5 text-xs font-medium rounded-md ss-btn-secondary cursor-pointer whitespace-nowrap"
                >
                  Load {ex.id}
                </button>
              ))}
              <button
                type="button"
                onClick={() => setShowCreate(false)}
                className="p-1.5 text-[#7090AD] hover:text-white cursor-pointer"
                aria-label="Close"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          <form onSubmit={handleSubmitCreate} className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
              <div className="space-y-1.5 sm:col-span-2">
                <label htmlFor="contract-title" className="block text-xs font-medium text-[#C8DCEF]">
                  Agreement Title
                </label>
                <input
                  id="contract-title"
                  type="text"
                  required
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="Creator–Studio Production Agreement"
                  className="w-full px-3 py-2 text-xs rounded-lg ss-input"
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="contract-party" className="block text-xs font-medium text-[#C8DCEF]">
                  Counterparty
                </label>
                <input
                  id="contract-party"
                  type="text"
                  value={counterparty}
                  onChange={(e) => setCounterparty(e.target.value)}
                  placeholder="Studio_A / Aria Vance"
                  className="w-full px-3 py-2 text-xs rounded-lg ss-input"
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="contract-code" className="block text-xs font-medium text-[#C8DCEF]">
                  Reference Code
                </label>
                <input
                  id="contract-code"
                  type="text"
                  value={contractCode}
                  onChange={(e) => setContractCode(e.target.value)}
                  placeholder="SS-2026-001"
                  className="w-full px-3 py-2 text-xs font-mono rounded-lg ss-input"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 items-end">
              <div className="space-y-1.5">
                <label htmlFor="contract-type" className="block text-xs font-medium text-[#C8DCEF]">
                  Agreement Type
                </label>
                <select
                  id="contract-type"
                  value={contractType}
                  onChange={(e) => setContractType(e.target.value as ContractRecord['contract_type'])}
                  className="w-full px-3 py-2 text-xs rounded-lg ss-input"
                >
                  <option value="creator_studio">Creator–Studio</option>
                  <option value="saas_partnership">SaaS Partnership</option>
                  <option value="affiliate">Affiliate / Licensing</option>
                  <option value="other">Other</option>
                </select>
              </div>
              <div className="space-y-1.5">
                <label htmlFor="contract-currency" className="block text-xs font-medium text-[#C8DCEF]">
                  Currency
                </label>
                <input
                  id="contract-currency"
                  type="text"
                  maxLength={3}
                  value={currency}
                  onChange={(e) => setCurrency(e.target.value.toUpperCase())}
                  className="w-full px-3 py-2 text-xs font-mono rounded-lg ss-input"
                />
              </div>
              <div>
                <input
                  ref={fileRef}
                  type="file"
                  accept=".pdf,.txt,.md"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void handleFile(f);
                    e.target.value = '';
                  }}
                />
                <button
                  type="button"
                  onClick={() => fileRef.current?.click()}
                  disabled={extractingPdf}
                  className="w-full inline-flex items-center justify-center gap-2 px-3 py-2 text-xs font-medium rounded-lg ss-btn-secondary cursor-pointer disabled:opacity-50"
                >
                  {extractingPdf ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-[#00D9E8]" />
                  ) : (
                    <Upload className="w-3.5 h-3.5 text-[#00D9E8]" />
                  )}
                  <span className="truncate">
                    {pdfBase64 ? `PDF Attached (${fileName})` : 'Upload PDF / TXT'}
                  </span>
                </button>
              </div>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="contract-source-text" className="block text-xs font-medium text-[#C8DCEF]">
                Original Contract Text (Preserved Verbatim in Version History)
              </label>
              <textarea
                id="contract-source-text"
                rows={10}
                value={contractText}
                onChange={(e) => setContractText(e.target.value)}
                placeholder="Paste contract clauses or upload a PDF document above..."
                className="w-full p-3.5 font-mono text-xs leading-relaxed rounded-lg ss-input"
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-4 pt-3 border-t border-[#36A8B9]/15">
              <label className="flex items-center gap-2.5 text-xs text-[#C8DCEF] cursor-pointer">
                <input
                  type="checkbox"
                  checked={compileImmediately}
                  onChange={(e) => setCompileImmediately(e.target.checked)}
                  className="accent-[#00D9E8]"
                />
                <span>Immediately compile with Gemini 4 Neon after creating Draft</span>
              </label>

              <button
                type="submit"
                disabled={creating || (!contractText.trim() && !pdfBase64)}
                className="inline-flex items-center gap-2 px-4 py-2 text-xs rounded-lg ss-btn-primary cursor-pointer disabled:opacity-50"
              >
                {creating && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>{compileImmediately ? 'Save Draft & Compile Rules' : 'Save as Draft'}</span>
              </button>
            </div>

            {createError && (
              <div className="p-3 bg-rose-500/12 border border-rose-500/30 rounded-lg text-xs text-rose-200">
                {createError}
              </div>
            )}
          </form>
        </section>
      )}

      {/* Contracts Table */}
      <section className="ss-surface rounded-xl overflow-hidden">
        {loading ? (
          <div className="p-8 space-y-3 animate-pulse">
            <div className="h-4 bg-[#143352] rounded w-1/3" />
            <div className="h-4 bg-[#143352] rounded w-full" />
            <div className="h-4 bg-[#143352] rounded w-5/6" />
          </div>
        ) : filtered.length === 0 ? (
          <div className="p-12 text-center space-y-2">
            <p className="text-sm font-medium text-white">No matching contracts found</p>
            <p className="text-xs text-[#9BB7D0]">
              Adjust your search or filter criteria, or upload a new contract agreement.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-[#36A8B9]/18 bg-[#071426]/65 text-[#9BB7D0] font-medium">
                  <th className="py-3 px-4">Code & Title</th>
                  <th className="py-3 px-4">Counterparty</th>
                  <th className="py-3 px-4">Versions</th>
                  <th className="py-3 px-4">Lifecycle Status</th>
                  <th className="py-3 px-4">Rules Hash</th>
                  <th className="py-3 px-4">Updated</th>
                  <th className="py-3 px-4 text-right">Workspace</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#36A8B9]/12">
                {filtered.map((c) => {
                  const latestVer =
                    c.versions.find((v) => v.version_number === c.current_version_number) ||
                    c.versions[c.versions.length - 1];
                  return (
                    <tr
                      key={c.id}
                      className="hover:bg-[#143352]/45 transition-colors"
                    >
                      <td className="py-3.5 px-4">
                        <div className="font-semibold text-white">{c.title}</div>
                        <div className="font-mono text-[#7090AD] mt-0.5">
                          {c.contract_code} · {c.currency}
                        </div>
                      </td>
                      <td className="py-3.5 px-4 text-[#C8DCEF]">{c.counterparty}</td>
                      <td className="py-3.5 px-4 font-mono text-[#C8DCEF] tabular-nums">
                        v{c.current_version_number} ({c.versions.length})
                      </td>
                      <td className={`py-3.5 px-4 font-mono ${statusTone(c.status)}`}>{c.status}</td>
                      <td className="py-3.5 px-4 font-mono text-[#7090AD]">
                        {latestVer?.rules_hash ? `${latestVer.rules_hash.slice(0, 12)}…` : 'Unapproved'}
                      </td>
                      <td className="py-3.5 px-4 font-mono text-[#7090AD] tabular-nums whitespace-nowrap">
                        {new Date(c.updated_at).toLocaleDateString()}
                      </td>
                      <td className="py-3.5 px-4 text-right">
                        <button
                          type="button"
                          onClick={() => onSelectContract(c.id)}
                          className="px-3 py-1.5 text-xs font-medium rounded-lg ss-btn-secondary whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          Open Contract
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
};
