export type ThresholdBasis = 'gross' | 'net' | 'requires_confirmation';
export type RuleThresholdBasis = 'gross' | 'net' | 'not_applicable' | 'requires_confirmation';
export type DeductionOrderStatus = 'explicit' | 'requires_confirmation';
export type RoundingMode = 'ROUND_HALF_EVEN' | 'ROUND_HALF_UP';
export type ConfidenceLevel = 'high' | 'medium' | 'low';

export type WaterfallRuleType =
  | 'platform_fee'
  | 'deduction'
  | 'recoupment'
  | 'tiered_split'
  | 'flat_split';

export interface RuleExplanation {
  meaning: string;
  waterfall_impact: string;
  supporting_clause: string;
  uncertainty: string | null;
}

export interface WaterfallRule {
  rule_id: string;
  step: number;
  type: WaterfallRuleType;
  label: string;
  recipient: string;
  deduction_priority: number;
  threshold_basis: RuleThresholdBasis;
  rate: string | null;
  fixed_amount: string | null;
  deduction_basis: 'gross' | 'remaining_pool' | 'net' | null;
  cap: string | null;
  lower_bound: string | null;
  upper_bound: string | null;
  creator_share: string | null;
  studio_share: string | null;
  deduction_condition: string | null;
  payment_condition: string | null;
  source_clause: string;
  clause_excerpt: string;
  confidence: ConfidenceLevel;
  requires_human_review: boolean;
  explanation: RuleExplanation;
}

export interface PlatformFeeDefinition {
  name: string;
  rate: string | null;
  fixed_amount: string | null;
  deduction_priority: number;
  deduction_basis: string;
  source_clause: string;
}

export interface ClauseRelationship {
  id: string;
  source_clause: string;
  target_clause: string;
  relationship_type:
    | 'defines_term_for'
    | 'modifies_threshold_for'
    | 'overrides_clause'
    | 'conflicts_with'
    | 'conditions_payout_of';
  explanation: string;
}

export interface AmendmentOverride {
  amendment_clause: string;
  overrides_clause: string;
  effect_summary: string;
  resolution_status: 'applied' | 'conflicting';
}

export interface MinimumGuarantee {
  recipient: string;
  amount: string;
  period: string;
  source_clause: string;
}

export type AmbiguityField =
  | 'threshold_basis'
  | 'deduction_order'
  | 'recoupment_priority'
  | 'tier_bounds'
  | 'revenue_definition'
  | 'missing_percentage'
  | 'recipient_identity'
  | 'conflicting_amendment'
  | 'payment_conditions'
  | 'recoupment_cap'
  | 'fee_definition'
  | 'other';

export interface AmbiguityItem {
  id: string;
  field: AmbiguityField;
  severity: 'blocking' | 'warning';
  title: string;
  description: string;
  source_clauses: string[];
  recommended_resolution: string;
  options: Array<{
    value: string;
    label: string;
    impact_summary: string;
  }>;
  resolved_value?: string;
}

export interface ConflictingClause {
  clause_a: string;
  clause_b: string;
  conflict_summary: string;
  severity: 'high' | 'medium';
}

export interface ValidationWarning {
  code: string;
  severity: 'error' | 'warning' | 'info';
  message: string;
  source_clause: string | null;
}

export interface OperationTelemetry {
  model_id: string;
  thinking_level: 'LOW' | 'MEDIUM';
  complexity_tier: 'standard' | 'complex';
  complexity_reasons: string[];
  input_tokens: number;
  output_tokens: number;
  thinking_tokens: number;
  total_tokens: number;
  estimated_cost_usd: string;
  elapsed_ms: number;
}

export interface WaterfallRulesGraph {
  contract_id: string;
  contract_title: string;
  contract_type: 'creator_studio' | 'saas_partnership' | 'affiliate' | 'other';
  currency: string;
  effective_date: string | null;
  termination_conditions: string[];
  revenue_definition: {
    gross_definition: string;
    net_definition: string;
    exclusions: string[];
    refunds_chargebacks_policy: string;
    source_clause: string;
  };
  threshold_basis: ThresholdBasis;
  deduction_order_status: DeductionOrderStatus;
  platform_fees: PlatformFeeDefinition[];
  minimum_guarantees: MinimumGuarantee[];
  amendments_and_overrides: AmendmentOverride[];
  clause_relationships: ClauseRelationship[];
  rules: WaterfallRule[];
  payment_conditions: Array<{
    condition: string;
    minimum_payout: string | null;
    schedule: string | null;
    source_clause: string;
  }>;
  conflicting_clauses: ConflictingClause[];
  ambiguities: AmbiguityItem[];
  validation_warnings: ValidationWarning[];
  needs_human_review: boolean;
  summary_explanation: string;
  approved: boolean;
  approved_at?: string;
  approved_by?: string;
  rules_hash?: string;
  compiler_model?: string;
  compiled_at?: string;
  compilation_telemetry?: OperationTelemetry;
}

export interface CalculationInput {
  gross_revenue: string;
  prior_cumulative_revenue: string;
  prior_recouped_by_recipient: Record<string, string>;
  rounding_mode: RoundingMode;
}

export interface CalculationStepResult {
  step: number;
  type: string;
  label: string;
  source_clause: string;
  input_pool: string;
  deducted_or_allocated: string;
  remaining_pool: string;
  breakdown_by_party: Record<string, string>;
  formula_expression: string;
  rounding_adjustment: string;
  notes: string;
}

export interface CalculationResult {
  contract_id: string;
  currency: string;
  gross_revenue: string;
  total_fees_deducted: string;
  net_distributable_revenue: string;
  total_recouped: string;
  threshold_basis_applied: 'gross' | 'net';
  rounding_mode: RoundingMode;
  recipient_totals: Record<string, string>;
  recoupment_status: Record<
    string,
    {
      cap: string;
      prior_recouped: string;
      recouped_this_period: string;
      cumulative_recouped: string;
      remaining_to_recoup: string;
    }
  >;
  steps: CalculationStepResult[];
  reconciliation_check: {
    sum_all_allocations: string;
    gross_revenue: string;
    discrepancy: string;
    balanced: boolean;
  };
  engine_metadata: {
    python_version: string;
    decimal_precision: number;
    rules_hash: string;
  };
}

export interface WebhookPayload {
  webhook_id: string;
  provider: string;
  event_type: string;
  timestamp: string;
  currency: string;
  gross_reported: string;
  fees_reported: string;
  net_reported: string;
  prior_cumulative_revenue: string;
  prior_recouped_by_recipient: Record<string, string>;
  payouts_reported: Record<string, string>;
  raw_notes?: string;
}

export interface WebhookDiscrepancy {
  category:
    | 'UNDERSTATED_GROSS'
    | 'HIDDEN_FEE'
    | 'DOUBLE_FEE_DEDUCTION'
    | 'WRONG_TIER_RATE'
    | 'UNAPPLIED_RECOUPMENT'
    | 'THRESHOLD_BASIS_MISMATCH'
    | 'PAYOUT_VARIANCE'
    | 'ROUNDING_DRIFT'
    | 'NOMINAL_MATCH';
  severity: 'critical' | 'high' | 'medium' | 'low' | 'none';
  affected_party: string;
  expected_amount: string;
  reported_amount: string;
  delta_amount: string;
  source_clause: string;
  explanation: string;
  recommended_action: string;
}

export interface WebhookAuditResult {
  audit_id: string;
  webhook_id: string;
  provider: string;
  status: 'MATCHED' | 'DISCREPANCY_DETECTED';
  auditor_model: string;
  total_expected_payout_pool: string;
  total_reported_payout_pool: string;
  net_variance: string;
  python_expected: CalculationResult;
  party_comparison: Array<{
    party: string;
    expected: string;
    reported: string;
    delta: string;
    matched: boolean;
  }>;
  discrepancies: WebhookDiscrepancy[];
  executive_summary: string;
  audited_at: string;
  audit_telemetry?: OperationTelemetry;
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
  recent_records: Array<{
    id: string;
    timestamp: string;
    operation: 'contract_compile' | 'webhook_audit';
    model_id: string;
    thinking_level: 'LOW' | 'MEDIUM';
    complexity_tier: 'standard' | 'complex';
    complexity_reasons: string[];
    contract_id?: string;
    input_tokens: number;
    output_tokens: number;
    thinking_tokens: number;
    total_tokens: number;
    estimated_cost_usd: string;
    elapsed_ms: number;
  }>;
}

export interface AuditLedgerEntry {
  seq: number;
  timestamp: string;
  event_type:
    | 'CONTRACT_COMPILED'
    | 'RULES_APPROVED'
    | 'PAYOUT_CALCULATED'
    | 'SIMULATION_COMMITTED'
    | 'WEBHOOK_AUDITED';
  contract_id: string;
  actor: string;
  summary: string;
  payload_hash: string;
  prev_hash: string;
  entry_hash: string;
  snapshot: Record<string, unknown>;
}

export interface ExampleContract {
  id: string;
  title: string;
  category: 'creator_studio' | 'saas_partnership' | 'affiliate';
  subtitle: string;
  text: string;
  default_simulation: CalculationInput;
  sample_webhooks: Array<{
    id: string;
    label: string;
    description: string;
    payload: WebhookPayload;
  }>;
}

// --- Phase 5: Product Lifecycle, Multi-Org RBAC & Financial Reporting Types ---

export type OrgRole = 'ADMIN' | 'FINANCE' | 'REVIEWER' | 'READ_ONLY';

export type ContractLifecycleStatus =
  | 'DRAFT'
  | 'COMPILING'
  | 'NEEDS_REVIEW'
  | 'APPROVED'
  | 'PROCESSED'
  | 'REJECTED'
  | 'FAILED';

export type PayoutStatus = 'CALCULATED' | 'PENDING_SETTLEMENT' | 'PAYMENT_CONFIRMED';

export type IdentityProviderType = 'firebase' | 'local_legacy' | 'enterprise_oidc';

export type AccountStatus = 'ACTIVE' | 'DISABLED' | 'SUSPENDED';

export type UserMigrationStatus = 'LEGACY_LOCAL' | 'MIGRATED_FIREBASE' | 'NATIVE_FIREBASE';

export interface UserProfile {
  id: string;
  email: string;
  name: string;
  created_at: string;
  email_verified?: boolean;
  account_status?: AccountStatus;
  firebase_uid?: string | null;
  auth_providers?: IdentityProviderType[];
  migration_status?: UserMigrationStatus;
  mfa_enrolled?: boolean;
  mfa_factors?: string[];
  last_login_at?: string | null;
}

export interface Organisation {
  id: string;
  name: string;
  slug: string;
  org_type: 'studio' | 'creator' | 'production' | 'agency';
  is_sandbox: boolean;
  created_by: string;
  created_at: string;
}

export interface OrgMembership {
  id: string;
  org_id: string;
  org_name?: string;
  org_type?: Organisation['org_type'];
  is_sandbox?: boolean;
  user_id: string;
  user_email: string;
  user_name: string;
  role: OrgRole;
  membership_status?: 'ACTIVE' | 'SUSPENDED';
  invited_by: string;
  joined_at: string;
}

export interface ContractVersion {
  version_number: number;
  created_at: string;
  created_by: string;
  created_by_email: string;
  change_summary: string;
  is_amendment: boolean;
  original_file_name: string;
  original_text: string;
  has_pdf_attachment: boolean;
  pdf_sha256: string | null;
  status: ContractLifecycleStatus;
  rules_graph: WaterfallRulesGraph | null;
  rules_hash: string | null;
  compile_error: string | null;
  telemetry: OperationTelemetry | null;
}

export interface ContractRecord {
  id: string;
  org_id: string;
  contract_code: string;
  title: string;
  counterparty: string;
  contract_type: 'creator_studio' | 'saas_partnership' | 'affiliate' | 'other';
  currency: string;
  status: ContractLifecycleStatus;
  created_by: string;
  created_by_email: string;
  created_at: string;
  updated_at: string;
  submitted_for_review_at: string | null;
  submitted_by: string | null;
  approved_at: string | null;
  approved_by: string | null;
  rejected_at: string | null;
  rejected_by: string | null;
  rejection_reason: string | null;
  last_error: string | null;
  current_version_number: number;
  versions: ContractVersion[];
}

export interface RuleDiffItem {
  rule_key: string;
  change_type: 'added' | 'removed' | 'modified' | 'unchanged';
  source_clause_before: string | null;
  source_clause_after: string | null;
  field_changes: Array<{
    field: string;
    before: string | null;
    after: string | null;
  }>;
  summary: string;
}

export interface VersionDiffResult {
  contract_id: string;
  from_version: number;
  to_version: number;
  metadata_changes: Array<{
    field: string;
    before: string | null;
    after: string | null;
  }>;
  rule_diffs: RuleDiffItem[];
  amendments_recorded: AmendmentOverride[];
  has_breaking_financial_changes: boolean;
}

export interface PersistedCalculationRecord {
  id: string;
  org_id: string;
  contract_record_id: string;
  contract_code: string;
  contract_title: string;
  version_number: number;
  rules_hash: string;
  period_label: string;
  period_start: string;
  period_end: string;
  inputs: CalculationInput;
  result: CalculationResult;
  payout_status: PayoutStatus;
  payment_reference: string | null;
  paid_confirmed_at: string | null;
  paid_confirmed_by: string | null;
  calculated_by: string;
  calculated_by_email: string;
  calculated_at: string;
  ledger_entry_hash: string | null;
}

export interface ProductActivityEvent {
  id: string;
  org_id: string;
  contract_record_id: string | null;
  contract_code: string | null;
  version_number: number | null;
  event_type:
    | 'ORG_CREATED'
    | 'MEMBER_ADDED'
    | 'MEMBER_ROLE_UPDATED'
    | 'MEMBER_STATUS_UPDATED'
    | 'MEMBER_REMOVED'
    | 'SANDBOX_SEEDED'
    | 'CONTRACT_CREATED'
    | 'VERSION_ADDED'
    | 'COMPILATION_STARTED'
    | 'CONTRACT_COMPILED'
    | 'COMPILATION_FAILED'
    | 'SUBMITTED_FOR_REVIEW'
    | 'CONTRACT_APPROVED'
    | 'CONTRACT_REJECTED'
    | 'CALCULATION_RECORDED'
    | 'PAYOUT_STATUS_UPDATED'
    | 'WEBHOOK_AUDITED'
    | 'REPORT_EXPORTED'
    | 'AUTH_ACCOUNT_LINKED'
    | 'AUTH_SESSIONS_REVOKED';
  actor_user_id: string;
  actor_email: string;
  actor_role: OrgRole;
  summary: string;
  source_clauses: string[];
  ledger_entry_hash: string | null;
  timestamp: string;
}

export interface FinancialSummaryTotals {
  currency: string;
  calculations_count: number;
  total_gross_revenue: string;
  total_platform_fees: string;
  total_other_deductions: string;
  total_recouped: string;
  total_net_distributable: string;
  total_calculated_payouts: string;
  total_confirmed_paid: string;
  all_reconciled: boolean;
  by_recipient: Record<
    string,
    {
      calculated: string;
      confirmed_paid: string;
      pending_settlement: string;
    }
  >;
}

export interface DashboardSummary {
  org: Organisation;
  contracts_total: number;
  status_counts: Record<ContractLifecycleStatus, number>;
  pending_approvals: ContractRecord[];
  recent_contracts: ContractRecord[];
  recent_activity: ProductActivityEvent[];
  financial_totals_by_currency: Record<string, FinancialSummaryTotals>;
}

// --- Phase 6: Storage Adapter, Idempotency & Operational Health Types ---

export interface IdempotencyRecord {
  id: string;
  org_id: string;
  operation: string;
  idempotency_key: string;
  request_hash: string;
  status_code: number;
  response_body: unknown;
  created_at: string;
}

export interface PersistedWebhookAuditRecord {
  id: string;
  org_id: string;
  contract_record_id: string;
  contract_code: string;
  version_number: number;
  webhook_id: string;
  provider?: string;
  payload_hash: string;
  audit: WebhookAuditResult;
  model_id: string;
  telemetry: OperationTelemetry;
  ledger_entry_hash: string;
  audited_by: string;
  audited_at: string;
}

export interface StorageHealthReport {
  provider: 'json_file' | 'postgresql';
  status: 'healthy' | 'degraded' | 'unavailable';
  persistent_storage_configured: boolean;
  data_dir: string | null;
  schema_version: number;
  migrations_applied: number;
  writable: boolean;
  latency_ms: number;
  gcs_backup_bucket: string | null;
  local_backups_count: number;
  details: string;
}

// --- Phase 7: Production Auth, Session & MFA Readiness Types ---

export interface AuthSessionSummary {
  id: string;
  provider: IdentityProviderType;
  mfa_verified: boolean;
  mfa_factors: string[];
  created_at: string;
  expires_at: string;
  last_reauth_at: string | null;
  current?: boolean;
}

export interface FirebaseAuthCapabilityStatus {
  configured: boolean;
  project_id: string | null;
  auth_domain: string | null;
  id_token_verification_ready: boolean;
  admin_privileged_mode_enabled: boolean;
  admin_session_cookies_enabled: boolean;
  token_revocation_check_enabled: boolean;
  mfa_provider_ready: boolean;
  required_iam_roles: string[];
  notes: string;
}

export interface AuthSecurityStatus {
  user: UserProfile;
  auth_method: 'cookie' | 'bearer';
  session_mode: 'server_httponly_session' | 'firebase_admin_session_cookie';
  legacy_local_auth_allowed: boolean;
  standalone_mode_allowed: boolean;
  migration_window_active: boolean;
  firebase: FirebaseAuthCapabilityStatus;
  oidc_configured: boolean;
  active_sessions: AuthSessionSummary[];
}
