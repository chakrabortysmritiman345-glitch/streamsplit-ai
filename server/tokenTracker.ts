import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadModelConfig, type AdaptiveThinkingLevel } from './config.ts';

export type TrackedOperation = 'contract_compile' | 'webhook_audit';

export interface TokenUsageRecord {
  id: string;
  timestamp: string;
  operation: TrackedOperation;
  model_id: string;
  thinking_level: AdaptiveThinkingLevel;
  complexity_tier: 'standard' | 'complex';
  complexity_reasons: string[];
  contract_id?: string;
  input_tokens: number;
  output_tokens: number;
  thinking_tokens: number;
  total_tokens: number;
  estimated_cost_usd: string;
  elapsed_ms: number;
}

export interface UsageSummaryReport {
  total_requests: number;
  total_input_tokens: number;
  total_output_tokens: number;
  total_thinking_tokens: number;
  total_tokens: number;
  total_estimated_cost_usd: string;
  today_estimated_cost_usd: string;
  by_model: Record<
    string,
    {
      requests: number;
      input_tokens: number;
      output_tokens: number;
      thinking_tokens: number;
      estimated_cost_usd: string;
    }
  >;
  by_operation: Record<
    string,
    {
      requests: number;
      input_tokens: number;
      output_tokens: number;
      thinking_tokens: number;
      estimated_cost_usd: string;
    }
  >;
  by_thinking_level: {
    LOW: number;
    MEDIUM: number;
  };
  alerts: {
    status: 'OK' | 'WARNING' | 'BUDGET_EXCEEDED';
    per_request_warning_usd: string;
    daily_warning_usd: string;
    monthly_budget_usd: string;
    messages: string[];
  };
  recent_records: TokenUsageRecord[];
}

const DEFAULT_DATA_DIR = path.resolve(process.env.STREAMSPLIT_DATA_DIR || path.join(process.cwd(), 'data'));
const DEFAULT_USAGE_FILE = path.resolve(DEFAULT_DATA_DIR, 'usage_metrics.json');
const TEST_USAGE_DIR = path.resolve(os.tmpdir(), 'streamsplit-test-usage');

const usagePathStorage = new AsyncLocalStorage<string>();

export function getIsolatedTestUsagePath(testId: string): string {
  if (!/^[a-zA-Z0-9_-]{4,64}$/.test(testId)) {
    throw new Error('Invalid isolated test usage identifier.');
  }
  return path.resolve(TEST_USAGE_DIR, `${testId}.json`);
}

export function runWithUsageFile<T>(usageFilePath: string, fn: () => T): T {
  return usagePathStorage.run(usageFilePath, fn);
}

function getActiveUsageFile(): string {
  const ctxPath = usagePathStorage.getStore();
  if (ctxPath) return ctxPath;
  if (process.env.STREAMSPLIT_USAGE_FILE) {
    return path.resolve(process.env.STREAMSPLIT_USAGE_FILE);
  }
  return DEFAULT_USAGE_FILE;
}

/**
 * Exact scaled BigInt micro-dollar cost math (1 USD = 1,000,000,000,000 pico-dollars)
 * to avoid floating-point rounding drift in cost reporting.
 */
function parsePricePerMillionToMicroCentsPerToken(priceUsdPerMillion: string): bigint {
  const cleaned = priceUsdPerMillion.trim();
  const [whole, frac = ''] = cleaned.split('.');
  const microUsd = BigInt(whole || '0') * 1_000_000n + BigInt(frac.padEnd(6, '0').slice(0, 6));
  // 1 USD per 1M tokens = 1 micro-USD per token. Return pico-USD per token (* 1_000_000n)
  return microUsd;
}

export function estimateCostUsd(params: {
  role: 'compiler' | 'auditor';
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
}): { costUsd: string; microUsd: bigint } {
  const cfg = loadModelConfig();
  const pricing = cfg[params.role].pricingPerMillionTokensUsd;
  const inRate = parsePricePerMillionToMicroCentsPerToken(pricing.input);
  const outRate = parsePricePerMillionToMicroCentsPerToken(pricing.output);
  const thinkRate = parsePricePerMillionToMicroCentsPerToken(pricing.thinking || pricing.output);

  // tokens * (USD_per_1M * 1e6) / 1e6 = tokens * microUsdPer1M / 1e6 -> keep precision at 1e-6 USD
  const totalNanoUsd =
    BigInt(Math.max(0, params.inputTokens)) * inRate +
    BigInt(Math.max(0, params.outputTokens)) * outRate +
    BigInt(Math.max(0, params.thinkingTokens)) * thinkRate;

  // Divide by 1_000_000n to convert (tokens * microUSD_per_M) -> microUSD (1e-6 USD)
  const microUsd = (totalNanoUsd + 500_000n) / 1_000_000n;
  return { costUsd: formatMicroUsd(microUsd), microUsd };
}

function formatMicroUsd(microUsd: bigint): string {
  const whole = microUsd / 1_000_000n;
  const frac = (microUsd % 1_000_000n).toString().padStart(6, '0');
  return `${whole}.${frac}`;
}

function parseUsdToMicro(raw: string): bigint {
  const cleaned = raw.trim();
  const [whole, frac = ''] = cleaned.split('.');
  return BigInt(whole || '0') * 1_000_000n + BigInt(frac.padEnd(6, '0').slice(0, 6));
}

function readUsageRecords(): TokenUsageRecord[] {
  const file = getActiveUsageFile();
  const dir = path.dirname(file);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, '[]', 'utf-8');
    return [];
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
    return Array.isArray(parsed) ? (parsed as TokenUsageRecord[]) : [];
  } catch {
    return [];
  }
}

function writeUsageRecords(records: TokenUsageRecord[]): void {
  const file = getActiveUsageFile();
  const dir = path.dirname(file);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(records, null, 2), 'utf-8');
  fs.renameSync(tmp, file);
}

export function recordTokenUsage(params: {
  operation: TrackedOperation;
  role: 'compiler' | 'auditor';
  modelId: string;
  thinkingLevel: AdaptiveThinkingLevel;
  complexityTier: 'standard' | 'complex';
  complexityReasons: string[];
  contractId?: string;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
    totalTokenCount?: number;
  };
  elapsedMs: number;
}): TokenUsageRecord {
  const inputTokens = params.usageMetadata?.promptTokenCount ?? 0;
  const outputTokens = params.usageMetadata?.candidatesTokenCount ?? 0;
  const thinkingTokens = params.usageMetadata?.thoughtsTokenCount ?? 0;
  const totalTokens = params.usageMetadata?.totalTokenCount ?? inputTokens + outputTokens + thinkingTokens;

  const { costUsd } = estimateCostUsd({
    role: params.role,
    inputTokens,
    outputTokens,
    thinkingTokens,
  });

  const record: TokenUsageRecord = {
    id: `USG-${Date.now().toString(36).toUpperCase()}`,
    timestamp: new Date().toISOString(),
    operation: params.operation,
    model_id: params.modelId,
    thinking_level: params.thinkingLevel,
    complexity_tier: params.complexityTier,
    complexity_reasons: params.complexityReasons,
    contract_id: params.contractId,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    thinking_tokens: thinkingTokens,
    total_tokens: totalTokens,
    estimated_cost_usd: costUsd,
    elapsed_ms: params.elapsedMs,
  };

  const existing = readUsageRecords();
  existing.push(record);
  // Keep latest 500 records bounded cleanly while preserving cumulative metrics
  const bounded = existing.length > 500 ? existing.slice(existing.length - 500) : existing;
  writeUsageRecords(bounded);
  return record;
}

export function getUsageSummary(): UsageSummaryReport {
  const cfg = loadModelConfig();
  const records = readUsageRecords();
  const todayPrefix = new Date().toISOString().slice(0, 10);

  let totalInput = 0;
  let totalOutput = 0;
  let totalThinking = 0;
  let totalTokens = 0;
  let totalMicro = 0n;
  let todayMicro = 0n;
  let lowCount = 0;
  let mediumCount = 0;

  const byModelAcc = new Map<
    string,
    { requests: number; input: number; output: number; thinking: number; micro: bigint }
  >();
  const byOpAcc = new Map<
    string,
    { requests: number; input: number; output: number; thinking: number; micro: bigint }
  >();

  for (const r of records) {
    totalInput += r.input_tokens;
    totalOutput += r.output_tokens;
    totalThinking += r.thinking_tokens;
    totalTokens += r.total_tokens;
    const micro = parseUsdToMicro(r.estimated_cost_usd);
    totalMicro += micro;
    if (r.timestamp.startsWith(todayPrefix)) {
      todayMicro += micro;
    }
    if (r.thinking_level === 'MEDIUM') mediumCount += 1;
    else lowCount += 1;

    const m = byModelAcc.get(r.model_id) || { requests: 0, input: 0, output: 0, thinking: 0, micro: 0n };
    m.requests += 1;
    m.input += r.input_tokens;
    m.output += r.output_tokens;
    m.thinking += r.thinking_tokens;
    m.micro += micro;
    byModelAcc.set(r.model_id, m);

    const op = byOpAcc.get(r.operation) || { requests: 0, input: 0, output: 0, thinking: 0, micro: 0n };
    op.requests += 1;
    op.input += r.input_tokens;
    op.output += r.output_tokens;
    op.thinking += r.thinking_tokens;
    op.micro += micro;
    byOpAcc.set(r.operation, op);
  }

  const by_model: UsageSummaryReport['by_model'] = {};
  for (const [k, v] of byModelAcc.entries()) {
    by_model[k] = {
      requests: v.requests,
      input_tokens: v.input,
      output_tokens: v.output,
      thinking_tokens: v.thinking,
      estimated_cost_usd: formatMicroUsd(v.micro),
    };
  }

  const by_operation: UsageSummaryReport['by_operation'] = {};
  for (const [k, v] of byOpAcc.entries()) {
    by_operation[k] = {
      requests: v.requests,
      input_tokens: v.input,
      output_tokens: v.output,
      thinking_tokens: v.thinking,
      estimated_cost_usd: formatMicroUsd(v.micro),
    };
  }

  const dailyWarnMicro = parseUsdToMicro(cfg.billingAlerts.dailyWarningUsd);
  const monthlyBudgetMicro = parseUsdToMicro(cfg.billingAlerts.monthlyBudgetUsd);
  const perReqWarnMicro = parseUsdToMicro(cfg.billingAlerts.perRequestWarningUsd);
  const messages: string[] = [];
  let status: 'OK' | 'WARNING' | 'BUDGET_EXCEEDED' = 'OK';

  if (totalMicro >= monthlyBudgetMicro) {
    status = 'BUDGET_EXCEEDED';
    messages.push(
      `Cumulative estimated spend ($${formatMicroUsd(totalMicro)}) reached monthly budget ($${cfg.billingAlerts.monthlyBudgetUsd}).`
    );
  } else if (todayMicro >= dailyWarnMicro) {
    status = 'WARNING';
    messages.push(
      `Daily estimated spend ($${formatMicroUsd(todayMicro)}) exceeded daily alert threshold ($${cfg.billingAlerts.dailyWarningUsd}).`
    );
  }

  const latest = records[records.length - 1];
  if (latest && parseUsdToMicro(latest.estimated_cost_usd) >= perReqWarnMicro) {
    if (status === 'OK') status = 'WARNING';
    messages.push(
      `Latest request (${latest.operation}) cost $${latest.estimated_cost_usd} exceeded per-request alert ($${cfg.billingAlerts.perRequestWarningUsd}).`
    );
  }

  return {
    total_requests: records.length,
    total_input_tokens: totalInput,
    total_output_tokens: totalOutput,
    total_thinking_tokens: totalThinking,
    total_tokens: totalTokens,
    total_estimated_cost_usd: formatMicroUsd(totalMicro),
    today_estimated_cost_usd: formatMicroUsd(todayMicro),
    by_model,
    by_operation,
    by_thinking_level: {
      LOW: lowCount,
      MEDIUM: mediumCount,
    },
    alerts: {
      status,
      per_request_warning_usd: cfg.billingAlerts.perRequestWarningUsd,
      daily_warning_usd: cfg.billingAlerts.dailyWarningUsd,
      monthly_budget_usd: cfg.billingAlerts.monthlyBudgetUsd,
      messages,
    },
    recent_records: records.slice(-10).reverse(),
  };
}
