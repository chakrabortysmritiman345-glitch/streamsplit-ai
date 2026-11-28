import fs from 'node:fs';
import path from 'node:path';

export type AdaptiveThinkingLevel = 'LOW' | 'MEDIUM';

export interface TokenPricingConfig {
  input: string;
  output: string;
  thinking: string;
}

export interface ModelRoleConfig {
  role: string;
  modelId: string;
  thinkingLevel: AdaptiveThinkingLevel;
  defaultThinkingLevel: AdaptiveThinkingLevel;
  maxThinkingLevel: AdaptiveThinkingLevel;
  allowedThinkingLevels: AdaptiveThinkingLevel[];
  pricingPerMillionTokensUsd: TokenPricingConfig;
}

export interface BillingAlertConfig {
  perRequestWarningUsd: string;
  dailyWarningUsd: string;
  monthlyBudgetUsd: string;
}

export interface ModelsConfiguration {
  compiler: ModelRoleConfig;
  auditor: ModelRoleConfig;
  billingAlerts: BillingAlertConfig;
}

const CONFIG_PATH = path.resolve(process.cwd(), 'config', 'models.json');

let cachedConfig: ModelsConfiguration | null = null;

/**
 * Enforces Phase 4 adaptive ceiling: only LOW and MEDIUM are permitted; HIGH/XHIGH are disallowed.
 */
export function clampThinkingLevel(level: string | undefined, fallback: AdaptiveThinkingLevel = 'LOW'): AdaptiveThinkingLevel {
  const upper = (level || fallback).trim().toUpperCase();
  if (upper === 'MEDIUM' || upper === 'HIGH' || upper === 'XHIGH') {
    // Any configured value above LOW is capped strictly at MEDIUM (never HIGH/XHIGH)
    return upper === 'MEDIUM' ? 'MEDIUM' : 'MEDIUM';
  }
  return 'LOW';
}

export function loadModelConfig(): ModelsConfiguration {
  if (cachedConfig) return cachedConfig;

  if (!fs.existsSync(CONFIG_PATH)) {
    throw new Error(`Missing model configuration file at ${CONFIG_PATH}`);
  }

  const raw = fs.readFileSync(CONFIG_PATH, 'utf-8');
  const parsed = JSON.parse(raw) as ModelsConfiguration;

  if (!parsed.compiler?.modelId || !parsed.auditor?.modelId) {
    throw new Error('Invalid config/models.json: compiler.modelId and auditor.modelId are required.');
  }

  const normalizeRole = (roleCfg: ModelRoleConfig): ModelRoleConfig => ({
    ...roleCfg,
    thinkingLevel: clampThinkingLevel(roleCfg.thinkingLevel, 'LOW'),
    defaultThinkingLevel: clampThinkingLevel(roleCfg.defaultThinkingLevel, 'LOW'),
    maxThinkingLevel: 'MEDIUM',
    allowedThinkingLevels: ['LOW', 'MEDIUM'],
    pricingPerMillionTokensUsd: roleCfg.pricingPerMillionTokensUsd || {
      input: '0.15',
      output: '0.60',
      thinking: '0.60',
    },
  });

  const envDailyAlert = process.env.STREAMSPLIT_DAILY_COST_ALERT_USD?.trim();
  const envMonthlyBudget = process.env.STREAMSPLIT_MONTHLY_BUDGET_USD?.trim();
  const envPerRequest = process.env.STREAMSPLIT_PER_REQUEST_COST_ALERT_USD?.trim();

  cachedConfig = {
    compiler: normalizeRole(parsed.compiler),
    auditor: normalizeRole(parsed.auditor),
    billingAlerts: {
      perRequestWarningUsd: envPerRequest || parsed.billingAlerts?.perRequestWarningUsd || '0.05',
      dailyWarningUsd: envDailyAlert || parsed.billingAlerts?.dailyWarningUsd || '2.50',
      monthlyBudgetUsd: envMonthlyBudget || parsed.billingAlerts?.monthlyBudgetUsd || '25.00',
    },
  };
  return cachedConfig;
}

export interface RuntimeConfigValidation {
  valid: boolean;
  node_env: string;
  storage_provider: 'json_file' | 'postgresql';
  gemini_api_key_configured: boolean;
  session_secret_configured: boolean;
  database_url_configured: boolean;
  persistent_data_dir_configured: boolean;
  legacy_local_auth_allowed: boolean;
  standalone_mode_allowed: boolean;
  firebase_admin_privileged_enabled: boolean;
  errors: string[];
  warnings: string[];
}

export function isProductionMode(): boolean {
  return (process.env.NODE_ENV || '').trim().toLowerCase() === 'production';
}

export function isLegacyLocalAuthAllowed(): boolean {
  if (!isProductionMode()) return true;
  return (process.env.STREAMSPLIT_ALLOW_LEGACY_LOCAL_AUTH || '').trim().toLowerCase() === 'true';
}

export function isStandaloneModeAllowed(): boolean {
  return !isProductionMode();
}

export function isMigrationWindowActive(): boolean {
  const raw = (process.env.STREAMSPLIT_AUTH_MIGRATION_WINDOW_ACTIVE || '').trim().toLowerCase();
  if (raw === 'false') return false;
  if (raw === 'true') return true;
  return !isProductionMode();
}

export function isFirebaseAdminPrivilegedEnabled(): boolean {
  return (
    (process.env.STREAMSPLIT_FIREBASE_ADMIN_PRIVILEGED_MODE || '').trim().toLowerCase() === 'true' ||
    (process.env.STREAMSPLIT_FIREBASE_ADMIN_SESSION_COOKIES || '').trim().toLowerCase() === 'true'
  );
}

export function validateRuntimeConfig(): RuntimeConfigValidation {
  const errors: string[] = [];
  const warnings: string[] = [];

  try {
    loadModelConfig();
  } catch (err) {
    errors.push((err as Error).message);
  }

  const rawProvider = (process.env.STREAMSPLIT_STORAGE_PROVIDER || 'json_file').trim().toLowerCase();
  if (rawProvider !== 'json_file' && rawProvider !== 'postgresql') {
    errors.push(
      `Unsupported STREAMSPLIT_STORAGE_PROVIDER "${rawProvider}". Expected "json_file" or "postgresql".`
    );
  }
  const storageProvider: 'json_file' | 'postgresql' =
    rawProvider === 'postgresql' ? 'postgresql' : 'json_file';

  const geminiConfigured = Boolean(process.env.GEMINI_API_KEY?.trim());
  const sessionSecretConfigured = Boolean(process.env.STREAMSPLIT_SESSION_SECRET?.trim());
  const databaseUrlConfigured = Boolean(process.env.DATABASE_URL?.trim());
  const persistentDataDirConfigured = Boolean(process.env.STREAMSPLIT_DATA_DIR?.trim());
  const legacyLocalAuthAllowed = isLegacyLocalAuthAllowed();
  const standaloneModeAllowed = isStandaloneModeAllowed();
  const firebaseAdminPrivilegedEnabled = isFirebaseAdminPrivilegedEnabled();

  if (!geminiConfigured) {
    warnings.push('GEMINI_API_KEY is not set; live Contract Compiler and Webhook Auditor calls will fail.');
  }
  if (isProductionMode() && !sessionSecretConfigured && !firebaseAdminPrivilegedEnabled) {
    errors.push(
      'STREAMSPLIT_SESSION_SECRET must be configured in production (ephemeral session secrets are disallowed in production).'
    );
  }
  if (isProductionMode() && legacyLocalAuthAllowed) {
    warnings.push(
      'STREAMSPLIT_ALLOW_LEGACY_LOCAL_AUTH=true is enabled in production; disable after completing user migration to Firebase Auth.'
    );
  }
  if (storageProvider === 'postgresql' && !databaseUrlConfigured) {
    errors.push('STREAMSPLIT_STORAGE_PROVIDER=postgresql requires DATABASE_URL to be configured.');
  }
  if (isProductionMode() && storageProvider === 'json_file' && !persistentDataDirConfigured) {
    warnings.push(
      'STREAMSPLIT_DATA_DIR is not set in production; JSON persistence defaults to local ./data directory.'
    );
  }

  return {
    valid: errors.length === 0,
    node_env: process.env.NODE_ENV || 'development',
    storage_provider: storageProvider,
    gemini_api_key_configured: geminiConfigured,
    session_secret_configured: sessionSecretConfigured,
    database_url_configured: databaseUrlConfigured,
    persistent_data_dir_configured: persistentDataDirConfigured,
    legacy_local_auth_allowed: legacyLocalAuthAllowed,
    standalone_mode_allowed: standaloneModeAllowed,
    firebase_admin_privileged_enabled: firebaseAdminPrivilegedEnabled,
    errors,
    warnings,
  };
}
