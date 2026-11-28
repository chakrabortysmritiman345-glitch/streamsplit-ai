import React, { useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, FileText, Loader2, Play, Upload } from 'lucide-react';
import type { ExampleContract, WaterfallRulesGraph } from '../types/streamsplit';

interface ContractCompilerViewProps {
  examples: ExampleContract[];
  contractText: string;
  setContractText: (text: string) => void;
  fileName: string;
  setFileName: (name: string) => void;
  pdfBase64: string | null;
  setPdfBase64: (b64: string | null) => void;
  rulesGraph: WaterfallRulesGraph | null;
  compiling: boolean;
  compileError: string | null;
  onSelectExample: (example: ExampleContract) => void;
  onCompile: () => void;
  onExtractPdf?: (pdfBase64: string, fileName: string) => Promise<{ text: string; totalPages: number }>;
  onGoToRules: () => void;
}

export const ContractCompilerView: React.FC<ContractCompilerViewProps> = ({
  examples,
  contractText,
  setContractText,
  fileName,
  setFileName,
  pdfBase64,
  setPdfBase64,
  rulesGraph,
  compiling,
  compileError,
  onSelectExample,
  onCompile,
  onExtractPdf,
  onGoToRules,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [viewMode, setViewMode] = useState<'editor' | 'preview'>('editor');
  const [extractingPdf, setExtractingPdf] = useState(false);
  const [pdfNotice, setPdfNotice] = useState<string | null>(null);

  const handleFileUpload = async (file: File) => {
    setPdfNotice(null);
    const isPdf = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
    if (isPdf) {
      setExtractingPdf(true);
      try {
        const arrayBuf = await file.arrayBuffer();
        const bytes = new Uint8Array(arrayBuf);
        let binary = '';
        for (let i = 0; i < bytes.byteLength; i++) {
          binary += String.fromCharCode(bytes[i]);
        }
        const base64 = btoa(binary);
        setPdfBase64(base64);
        setFileName(file.name);

        let data: { text: string; totalPages: number };
        if (onExtractPdf) {
          data = await onExtractPdf(base64, file.name);
        } else {
          const res = await fetch('/api/contracts/extract-pdf', {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ pdfBase64: base64, fileName: file.name }),
          });
          const body = await res.json().catch(() => ({}));
          if (!res.ok) {
            throw new Error(body.error || 'PDF extraction failed');
          }
          data = {
            text: typeof body.text === 'string' ? body.text : '',
            totalPages: typeof body.totalPages === 'number' ? body.totalPages : 0,
          };
        }
        setContractText(data.text || '');
        setPdfNotice(`Extracted ${data.totalPages} page(s) from ${file.name}. Ready for Gemini 4 Neon compilation.`);
      } catch (err) {
        setPdfBase64(null);
        setPdfNotice(`PDF parse error: ${(err as Error).message}`);
      } finally {
        setExtractingPdf(false);
      }
      return;
    }

    const text = await file.text();
    setPdfBase64(null);
    setFileName(file.name);
    setContractText(text);
    setPdfNotice(`Loaded ${file.name} (${text.length.toLocaleString()} characters).`);
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    const dropped = e.dataTransfer.files?.[0];
    if (dropped) {
      void handleFileUpload(dropped);
    }
  };

  const lines = contractText.split('\n');

  return (
    <div className="space-y-6">
      {/* Example Contract Loader Strip */}
      <section className="ss-surface rounded-xl p-5">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
          <div className="space-y-0.5">
            <h2 className="font-display text-base font-semibold text-white">
              Agreement Source & Example Loader
            </h2>
            <p className="text-xs text-[#9BB7D0]">
              Load a sample revenue-sharing contract, upload a PDF, or paste legal clauses for Gemini 4 Neon compilation.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {examples.map((ex) => (
              <button
                key={ex.id}
                type="button"
                onClick={() => onSelectExample(ex)}
                className="px-3 py-2 text-xs font-medium rounded-lg ss-btn-secondary whitespace-nowrap shrink-0 cursor-pointer"
              >
                {ex.category === 'creator_studio'
                  ? 'Creator–Studio Deal'
                  : ex.category === 'saas_partnership'
                    ? 'SaaS Reseller Deal'
                    : 'Affiliate Licensing'}
              </button>
            ))}
          </div>
        </div>
      </section>

      {/* Main Split Workspace */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        {/* Left: Editor, PDF Upload, Preview */}
        <div className="xl:col-span-7 ss-surface rounded-xl overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-3.5 border-b border-[#36A8B9]/18 bg-[#071426]/65">
            <div className="flex items-center gap-2.5 min-w-0">
              <FileText className="w-4 h-4 text-[#00D9E8] shrink-0" />
              <span className="text-sm font-medium text-white truncate">{fileName}</span>
              <span className="text-xs text-[#7090AD] font-mono tabular-nums whitespace-nowrap">
                {lines.length} lines · {contractText.length.toLocaleString()} chars
              </span>
            </div>

            <div className="flex items-center gap-2">
              <div className="flex items-center p-0.5 bg-[#071426] border border-[#36A8B9]/20 rounded-lg">
                <button
                  type="button"
                  onClick={() => setViewMode('editor')}
                  className={`px-3 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    viewMode === 'editor'
                      ? 'bg-[#143352] text-white'
                      : 'text-[#9BB7D0] hover:text-white'
                  }`}
                >
                  Editor
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode('preview')}
                  className={`px-3 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    viewMode === 'preview'
                      ? 'bg-[#143352] text-white'
                      : 'text-[#9BB7D0] hover:text-white'
                  }`}
                >
                  Formatted Preview
                </button>
              </div>

              <input
                ref={fileInputRef}
                type="file"
                accept=".pdf,.txt,.md"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void handleFileUpload(f);
                  e.target.value = '';
                }}
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={extractingPdf}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg ss-btn-secondary whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
              >
                {extractingPdf ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-[#00D9E8]" />
                ) : (
                  <Upload className="w-3.5 h-3.5 text-[#00D9E8]" />
                )}
                <span>Upload PDF / TXT</span>
              </button>
            </div>
          </div>

          {/* Dropzone Bar */}
          <div
            onDragOver={(e) => e.preventDefault()}
            onDrop={handleDrop}
            className="px-5 py-2.5 border-b border-[#36A8B9]/12 bg-[#071426]/40 text-xs text-[#9BB7D0] flex items-center justify-between gap-4"
          >
            <span>
              {pdfNotice
                ? pdfNotice
                : pdfBase64
                  ? 'PDF document attached for multimodal Gemini 4 Neon inspection.'
                  : 'Drag and drop a .pdf or .txt contract file here, or edit directly below.'}
            </span>
            {pdfBase64 && (
              <button
                type="button"
                onClick={() => setPdfBase64(null)}
                className="text-xs font-medium text-[#00D9E8] hover:text-white whitespace-nowrap shrink-0 cursor-pointer"
              >
                Clear PDF
              </button>
            )}
          </div>

          {viewMode === 'editor' ? (
            <textarea
              value={contractText}
              onChange={(e) => setContractText(e.target.value)}
              placeholder="Paste a creator-studio, SaaS partnership, or affiliate revenue-sharing agreement..."
              rows={20}
              className="w-full p-5 font-mono text-xs leading-relaxed text-[#E2EEF8] bg-[#071426]/60 focus:outline-none resize-y min-h-[460px]"
            />
          ) : (
            <div className="p-5 max-h-[540px] overflow-y-auto bg-[#071426]/60 space-y-1.5">
              {contractText.trim() ? (
                lines.map((line, idx) => {
                  const isSection = /^(Section|Clause|Amendment|Addendum|\d+\.\d+)/i.test(line.trim());
                  return (
                    <div
                      key={idx}
                      className={`flex gap-4 text-xs leading-relaxed py-0.5 ${
                        isSection
                          ? 'font-semibold text-white bg-[#143352]/70 px-2 rounded'
                          : 'text-[#C8DCEF] px-2'
                      }`}
                    >
                      <span className="font-mono text-[#7090AD] select-none w-7 text-right shrink-0 tabular-nums">
                        {idx + 1}
                      </span>
                      <span className="whitespace-pre-wrap">{line || ' '}</span>
                    </div>
                  );
                })
              ) : (
                <p className="text-sm text-[#7090AD] py-12 text-center">
                  No contract text loaded yet. Select an example or upload a PDF to preview clauses.
                </p>
              )}
            </div>
          )}

          <div className="px-5 py-3.5 border-t border-[#36A8B9]/18 bg-[#071426]/65 flex flex-wrap items-center justify-between gap-4">
            <span className="text-xs text-[#7090AD]">
              Compiler: Gemini 4 Neon · Thinking: LOW default / MEDIUM complex · Strict JSON Schema
            </span>
            <button
              type="button"
              onClick={onCompile}
              disabled={compiling || (!contractText.trim() && !pdfBase64)}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs rounded-lg ss-btn-primary whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {compiling ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Compiling Rules...</span>
                </>
              ) : (
                <>
                  <Play className="w-4 h-4" />
                  <span>Compile Rules</span>
                </>
              )}
            </button>
          </div>
        </div>

        {/* Right: Compilation Status, Clause Relationships & Validation Warnings */}
        <div className="xl:col-span-5 space-y-5">
          <section className="ss-surface rounded-xl p-5 space-y-4">
            <div className="flex items-center justify-between gap-3">
              <h3 className="font-display text-sm font-semibold text-white">Compilation Status</h3>
              <span className="text-xs font-mono text-[#9BB7D0]">
                {compiling
                  ? 'Running Gemini 4 Neon'
                  : rulesGraph
                    ? `${rulesGraph.rules.length} rules extracted`
                    : 'Awaiting input'}
              </span>
            </div>

            {compileError && (
              <div className="p-3.5 border border-rose-500/30 bg-rose-500/12 rounded-lg text-xs text-rose-200 space-y-1">
                <div className="font-semibold flex items-center gap-1.5 text-rose-300">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                  <span>Compilation Error</span>
                </div>
                <p>{compileError}</p>
              </div>
            )}

            {!rulesGraph && !compiling && !compileError && (
              <div className="py-8 text-center border border-dashed border-[#36A8B9]/25 rounded-lg px-4">
                <p className="text-sm font-medium text-white">No compiled rules graph yet</p>
                <p className="text-xs text-[#9BB7D0] mt-1">
                  Click Compile Rules to extract fees, recoupment caps, tier thresholds, clause relationships, and explanations.
                </p>
              </div>
            )}

            {compiling && (
              <div className="space-y-3 py-4">
                <div className="h-4 bg-[#143352] rounded animate-pulse w-3/4" />
                <div className="h-4 bg-[#143352] rounded animate-pulse w-full" />
                <div className="h-4 bg-[#143352] rounded animate-pulse w-5/6" />
                <p className="text-xs text-[#9BB7D0] pt-2">
                  Analyzing revenue definitions, fee priority, recoupment caps, amendments, and clause relationships...
                </p>
              </div>
            )}

            {rulesGraph && !compiling && (
              <div className="space-y-4">
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-xs border-y border-[#36A8B9]/15 py-3">
                  <div>
                    <div className="text-[#7090AD]">Contract ID</div>
                    <div className="font-mono font-semibold text-white mt-0.5">{rulesGraph.contract_id}</div>
                  </div>
                  <div>
                    <div className="text-[#7090AD]">Currency</div>
                    <div className="font-mono font-semibold text-white mt-0.5">{rulesGraph.currency}</div>
                  </div>
                  <div>
                    <div className="text-[#7090AD]">Effective Date</div>
                    <div className="font-mono font-medium text-[#C8DCEF] mt-0.5">
                      {rulesGraph.effective_date || 'Unspecified'}
                    </div>
                  </div>
                  <div>
                    <div className="text-[#7090AD]">Threshold Basis</div>
                    <div
                      className={`font-mono font-semibold mt-0.5 ${
                        rulesGraph.threshold_basis === 'requires_confirmation'
                          ? 'text-amber-400'
                          : 'text-emerald-400'
                      }`}
                    >
                      {rulesGraph.threshold_basis}
                    </div>
                  </div>
                  <div>
                    <div className="text-[#7090AD]">Relationships</div>
                    <div className="font-mono font-semibold text-white mt-0.5 tabular-nums">
                      {rulesGraph.clause_relationships?.length || 0} linked ·{' '}
                      {rulesGraph.amendments_and_overrides?.length || 0} overrides
                    </div>
                  </div>
                  <div>
                    <div className="text-[#7090AD]">Human Review</div>
                    <div
                      className={`font-semibold mt-0.5 ${
                        rulesGraph.needs_human_review ? 'text-amber-400' : 'text-emerald-400'
                      }`}
                    >
                      {rulesGraph.needs_human_review ? 'Required' : 'Cleared'}
                    </div>
                  </div>
                </div>

                <p className="text-xs leading-relaxed text-[#C8DCEF]">{rulesGraph.summary_explanation}</p>

                {rulesGraph.compilation_telemetry && (
                  <div className="text-xs font-mono text-[#9BB7D0] border-t border-[#36A8B9]/15 pt-2.5 flex flex-wrap items-center gap-x-2 gap-y-1 tabular-nums">
                    <span className="font-semibold text-[#00D9E8]">
                      Thinking: {rulesGraph.compilation_telemetry.thinking_level}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>Tier: {rulesGraph.compilation_telemetry.complexity_tier}</span>
                    <span aria-hidden="true">·</span>
                    <span>
                      Tokens: {rulesGraph.compilation_telemetry.input_tokens.toLocaleString()} in /{' '}
                      {rulesGraph.compilation_telemetry.output_tokens.toLocaleString()} out /{' '}
                      {rulesGraph.compilation_telemetry.thinking_tokens.toLocaleString()} think
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>Est: ${rulesGraph.compilation_telemetry.estimated_cost_usd}</span>
                  </div>
                )}

                {rulesGraph.revenue_definition.exclusions?.length > 0 && (
                  <div className="text-xs text-[#9BB7D0] border-t border-[#36A8B9]/15 pt-2.5">
                    <span className="font-medium text-white">Revenue Exclusions:</span>{' '}
                    {rulesGraph.revenue_definition.exclusions.join(' · ')}
                  </div>
                )}

                <button
                  type="button"
                  onClick={onGoToRules}
                  className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-medium rounded-lg ss-btn-secondary cursor-pointer"
                >
                  <span>Inspect Waterfall Rules Graph & Resolve Validation</span>
                </button>
              </div>
            )}
          </section>

          {/* Clause Relationships & Conflicting Clauses */}
          {rulesGraph && !compiling && (rulesGraph.clause_relationships?.length > 0 || rulesGraph.conflicting_clauses?.length > 0) && (
            <section className="ss-surface rounded-xl p-5 space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="font-display text-sm font-semibold text-white">
                  Clause Relationships & Conflicts
                </h3>
                <span className="text-xs font-mono text-[#7090AD] tabular-nums">
                  {rulesGraph.clause_relationships?.length || 0} links · {rulesGraph.conflicting_clauses?.length || 0} conflicts
                </span>
              </div>

              {rulesGraph.conflicting_clauses?.length > 0 && (
                <div className="space-y-2">
                  {rulesGraph.conflicting_clauses.map((c, idx) => (
                    <div
                      key={idx}
                      className="p-3 bg-rose-500/12 border border-rose-500/30 rounded-lg text-xs space-y-1"
                    >
                      <div className="font-semibold text-rose-300">
                        Conflict: {c.clause_a} vs. {c.clause_b}
                      </div>
                      <p className="text-rose-100">{c.conflict_summary}</p>
                    </div>
                  ))}
                </div>
              )}

              {rulesGraph.clause_relationships?.length > 0 && (
                <ul className="divide-y divide-[#36A8B9]/12 text-xs">
                  {rulesGraph.clause_relationships.slice(0, 5).map((rel) => (
                    <li key={rel.id} className="py-2.5 space-y-0.5">
                      <div className="font-mono text-[#00D9E8] font-medium">
                        {rel.source_clause} → {rel.relationship_type} → {rel.target_clause}
                      </div>
                      <p className="text-[#9BB7D0]">{rel.explanation}</p>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}

          {/* Validation Warnings & Ambiguities Panel */}
          {rulesGraph && !compiling && (
            <section className="ss-surface rounded-xl p-5 space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="font-display text-sm font-semibold text-white">
                  Validation & Ambiguity Checks
                </h3>
                <span className="text-xs font-mono text-[#7090AD] tabular-nums">
                  {rulesGraph.validation_warnings.length} warnings · {rulesGraph.ambiguities.length} ambiguities
                </span>
              </div>

              {rulesGraph.validation_warnings.length === 0 && rulesGraph.ambiguities.length === 0 ? (
                <div className="flex items-center gap-2 text-xs text-emerald-400 py-2">
                  <CheckCircle2 className="w-4 h-4 shrink-0" />
                  <span>All structural, semantic, and mathematical checks passed.</span>
                </div>
              ) : (
                <ul className="divide-y divide-[#36A8B9]/12">
                  {rulesGraph.validation_warnings.map((w, idx) => (
                    <li key={idx} className="py-2.5 text-xs space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <span
                          className={`font-semibold ${
                            w.severity === 'error'
                              ? 'text-rose-400'
                              : w.severity === 'warning'
                                ? 'text-amber-400'
                                : 'text-[#C8DCEF]'
                          }`}
                        >
                          {w.severity === 'error' ? 'Blocking' : w.severity === 'warning' ? 'Warning' : 'Notice'} ·{' '}
                          {w.code}
                        </span>
                        {w.source_clause && (
                          <span className="font-mono text-[#7090AD]">{w.source_clause}</span>
                        )}
                      </div>
                      <p className="text-[#9BB7D0] leading-relaxed">{w.message}</p>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}
        </div>
      </div>
    </div>
  );
};
