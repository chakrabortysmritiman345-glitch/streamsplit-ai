# StreamSplit AI — Internal Development Roadmap & Post-Submission Backlog

> **Status:** Consolidated after Phase 3 Integrated Adversarial Validation (`PASS`), Phase 7B.2c5 Async Storage Migration Verification (`PASS`), and the Cross-Phase Optional Feature Consolidation & Code Integrity Audit.
> **Scope Notice:** Phases 8, 9, and 10 below remain **preliminary scopes**, subject to detailed technical review before implementation begins. Completing roadmap phases does not by itself establish production readiness.

---

## 1. Current Verified Project Status

- **Phase 3 — PASS (Verified):** Contract Compiler (`gemini-4-neon`), Rules Graph Validation & Conflict Detection, Human Approval Gate (`rules_hash` + blocking ambiguity guard), Python `Decimal` Waterfall Engine (`engine/waterfall.py`), and Webhook Auditor (`gemini-4-hydrogen`). All 10/10 adversarial scenarios passed both deterministic and live Gemini verification; 18/18 Phase 3 regression-safety checks passed.
- **Phase 4 — PARTIAL (Core Local Complete, Cloud Billing Deferred):** Adaptive thinking policy strictly enforced (`LOW` default, `MEDIUM` maximum; `HIGH`/`XHIGH` disallowed in `config/models.json`, `server/config.ts`, `server/adaptiveThinking.ts`, `server/geminiCompiler.ts`, and `server/geminiAuditor.ts`). Exact micro-USD token/cost accounting (`server/tokenTracker.ts`) and `/api/usage` dashboard are active; GCP Cloud Billing budget wiring (`deploy/billing-budget.json`) and live Cloud Run deployment are deferred/externally blocked.
- **Phase 5 — COMPLETE (Core SaaS Product Active):** Multi-tenant organisations, RBAC (`ADMIN`, `FINANCE`, `REVIEWER`, `READ_ONLY`), contract versioning & diff, deterministic financial reports, CSV export, single-page PDF payout statements, payout status tracking (`CALCULATED` → `PENDING_SETTLEMENT` → `PAYMENT_CONFIRMED`), Pilot Sandbox seeder, and organisation activity feed.
- **Phase 6 — COMPLETE (Local Hardening Active, External Scale Deferred):** Request correlation (`X-Request-Id`), structured JSON logging (`server/logger.ts`), security headers, process-local rate limiting, idempotency keys (`Idempotency-Key`), per-contract serialization locks (`withContractLock`), atomic JSON file locking (`fileLocks`), production audit-ledger clear lockout (`403 LEDGER_CLEAR_DISABLED`), and local checksummed ledger backups (`POST /api/ledger/backup`). Automated GCS backup upload/rotation and distributed rate limiting are deferred.
- **Phase 7 — PARTIAL (Core Identity & Sessions Active, External/Enterprise Features Deferred or Blocked):** Firebase Auth ID token verification in zero-IAM public-key mode (`firebase-applet-config.json`), server-managed `HttpOnly; Secure; SameSite=None; Partitioned` session cookies, CSRF synchronizer + Origin validation, explicit legacy-to-Firebase account linking (`POST /api/auth/migration/link-firebase`), session listing & revoke-all, member suspension/reactivation, and reauthentication endpoint (`POST /api/auth/reauthenticate`) are active. Privileged Firebase Admin IAM mode, Identity Platform MFA (SMS/TOTP), and Enterprise OIDC/SSO are deferred or externally blocked.
- **Phase 7B.2c5 — PASS (Async Storage Migration Gate):** Zero active runtime callers of synchronous storage APIs remain across `server/` and `server.ts`. All PostgreSQL adapter read/write/concurrency/error-mapping modules and SQL migrations `001`–`005` (`CURRENT_SCHEMA_VERSION = 5`) are implemented and verified offline with mocks.
- **Active Storage Provider:** `json_file` remains the active and default storage provider (`data/streamsplit_product_db.json`).
- **PostgreSQL Status:** **Inactive / Externally Blocked.** The `pg` driver is not installed, `DATABASE_URL` is unset, and sandbox runtime permissions do not permit Cloud SQL provisioning in organiser project `geminisprints26blr-3842`. **Do not assume deferred PostgreSQL work is complete.**
- **Audit Ledger & Protected Data:** File-backed SHA-256 chained audit ledger (`data/audit_ledger.json`) and `data/streamsplit_product_db.json` remain active and protected.

---

## 2. Single-Instance Demonstration Configuration & Known Constraints

For the immediate submission and controlled single-instance demonstration, StreamSplit AI runs safely **only** under the following explicit constraints:

1. **Single-Instance Only (`maxScale: 1`):** Active storage (`data/streamsplit_product_db.json`), audit ledger (`data/audit_ledger.json`), usage metrics (`data/usage_metrics.json`), file locks (`fileLocks`), contract mutexes (`withContractLock`), and rate-limit buckets (`createRateLimiter`) are all process-local. **Multi-instance scaling (including `maxScale: "5"` in `deploy/cloudrun-service.yaml` and `--max-instances=5` in `deploy/cloudbuild.yaml`) is unsafe with `json_file` over GCS FUSE** and must remain capped at 1 instance until PostgreSQL cutover and shared rate limiting are completed.
2. **Production Deployment Templates Require Alignment Before Cloud Run Deploy:** `deploy/cloudrun-service.yaml` and `deploy/cloudbuild.yaml` currently set `NODE_ENV=production` without injecting `STREAMSPLIT_SESSION_SECRET` (which `validateRuntimeConfig()` requires at startup) and specify `maxScale: 5` / `--max-instances=5`. Do not deploy those templates unmodified.
3. **PDF Statement Single-Page Cap:** `buildPayoutStatementPdfBuffer()` (`server/reportService.ts`) currently writes a single-page PDF capped at 56 lines. Large contracts with many recipients or execution steps can silently truncate trailing lines (including Section 4: Cent Reconciliation Proof); CSV export and JSON calculation views remain complete and unaffected.
4. **Usage Tracking & Budget Limits:** `server/tokenTracker.ts` retains the latest 500 records in `data/usage_metrics.json`, records only parsed successful responses (excluding failed provider calls), and emits advisory `WARNING` / `BUDGET_EXCEEDED` statuses without hard-blocking API calls.
5. **Authentication & MFA Boundaries:** Demonstration operates in zero-IAM Firebase public-key mode with server-managed HttpOnly cookies and CSRF protection. Live SMS/TOTP MFA is not enforced because Identity Platform billing upgrade is externally blocked.

---

## 3. Preliminary Scopes — Phases 8, 9, and 10

> **Scope Notice:** Phases 8, 9, and 10 are **preliminary scopes** deferred until after submission unless explicitly scheduled.

### Phase 8 — Reliability & Operational Resilience *(Preliminary Scope)*
- Application health and readiness checks across storage, Python deterministic engine, ledger chain integrity, and runtime dependencies.
- Repeatable backup, snapshot integrity verification, and clean restore workflows for JSON storage / PostgreSQL and the SHA-256 audit ledger.
- Consistent failure handling, graceful degradation, and graceful shutdown (`SIGTERM`/`SIGINT`) draining active file locks and child processes.
- Standardised structured JSON operational logging, request correlation, latency/error diagnostics, and credential/PII redaction.
- Hardened startup/runtime configuration validation and `.env.example` / deployment manifest parity checks.
- Financial processing resilience: subprocess timeout/failure safeguards, retry-safe idempotency, and multi-page PDF statement completeness.

### Phase 9 — Comprehensive Testing & Security Validation *(Preliminary Scope)*
- End-to-end browser/UI and API integration testing across organisation, contract, approval, calculation, and reporting workflows.
- Extended financial calculation, rounding, remainder conservation, `rules_hash` enforcement, and payout immutability verification.
- Periodic low-token contract intelligence adversarial validation within strict USD caps (`LOW`/`MEDIUM` thinking only).
- Authentication, CSRF/Origin, session revocation, step-up reauth/MFA, RBAC, and cross-organisation isolation penetration testing.
- Concurrency, parallel mutation, duplicate webhook, and idempotency replay/conflict stress testing.
- Baseline performance, latency, memory stability, and rate-limiter load testing.

### Phase 10 — Deployment, Release & Launch Readiness *(Preliminary Scope)*
- Finalised Cloud Run topology, Secret Manager bindings (`GEMINI_API_KEY`, `STREAMSPLIT_SESSION_SECRET`, `DATABASE_URL`), and least-privilege IAM (`streamsplit-runner`).
- Repeatable CI/CD build, typecheck, automated test-gate, and staged promotion pipeline.
- Cloud Monitoring dashboards, error/latency alerting, and GCP Cloud Billing budget alerts (`deploy/billing-budget.json`).
- Documented and drilled revision rollback, snapshot restore, and disaster recovery playbooks.
- Controlled staging validation, go/no-go release gates, and production rollout.

---

## 4. Consolidated Deferred & Blocked Feature Register

Each nonessential or externally blocked item across Phases 3–10 is listed once below without duplication.

| Feature | Original Phase | Status | Reason for Postponement | Dependencies | Post-Submission Priority | Conditions Required Before Implementation |
|---|---|---|---|---|---|---|
| Multi-page PDF payout statement pagination & overflow guard | Phase 5 | `DEFERRED` | Current single-page PDF (`56`-line cap in `server/reportService.ts`) suffices for standard demo contracts; CSV/UI views are complete. | `server/reportService.ts` | **Tier 1 — Financial correctness & safety** | Implement multi-page PDF writer with explicit reconciliation-section guarantee and overflow test coverage. |
| Failed/empty Gemini call & retry token accounting + hard budget circuit breaker + non-truncating usage ledger | Phase 4 | `DEFERRED` | Current micro-USD tracker and advisory alerts meet demo monitoring needs without adding persistence churn. | `server/tokenTracker.ts`, `server/geminiCompiler.ts`, `server/geminiAuditor.ts` | **Tier 1 — Financial correctness & safety** | Decide hard-cap vs. soft-cap behaviour, add error-path usage logging, and move cumulative totals out of 500-record rolling JSON. |
| Periodic/scheduled live Gemini adversarial regression suite | Phase 3 / 9 | `DEFERRED` | All 10/10 live Gemini 4 Neon scenarios and live webhook audit already verified; repeated live runs burn API tokens unnecessarily. | `GEMINI_API_KEY`, `tests/phase3_adversarial.ts`, `tests/phase3_regression_safety.ts` | **Tier 1 — Financial correctness & safety** | Run only on compiler/auditor prompt, schema, or model changes under explicit token budget. |
| Step-up recent reauthentication enforcement on sensitive routes (`isSessionRecentlyReauthenticated`) | Phase 7 | `DEFERRED` | Helper and `POST /api/auth/reauthenticate` exist; enforcing mandatory step-up UX across admin/payout actions is nonessential for single-user demo. | `server/authService.ts`, `server/phase5Routes.ts`, `src/App.tsx` | **Tier 2 — Authentication & security** | Add frontend reauthentication modal and wire `isSessionRecentlyReauthenticated()` checks to payout confirmation & admin role mutations. |
| Firebase Identity Platform MFA (SMS / TOTP) enrollment & enforcement | Phase 7 | `BLOCKED` | Requires upgrading Firebase Auth to Identity Platform (active GCP Cloud Billing) and client MFA enrollment/challenge flows. | GCP Billing, Firebase Identity Platform, `STREAMSPLIT_FIREBASE_MFA_ENABLED`, `src/lib/firebaseClient.ts` | **Tier 2 — Authentication & security** | **Security implication while deferred:** Accounts rely on single-factor auth (or Google Account MFA if signing in via Google); legacy password bypass is already blocked for any account flagged `mfa_enrolled` or `MIGRATED_FIREBASE`. **Enablement conditions:** Upgrade project to Identity Platform, enable TOTP/SMS, implement client enrollment UI, set `STREAMSPLIT_FIREBASE_MFA_ENABLED="true"`, and verify end-to-end. |
| Privileged Firebase Admin IAM mode (Admin session cookies & external refresh-token revocation) | Phase 7 | `BLOCKED` | Blocked by sandbox IAM restrictions; zero-IAM public-key mode + server-side `auth_sessions` already enforces instant StreamSplit session revocation. | `roles/firebaseauth.viewer`, `roles/firebaseauth.admin` on dedicated Cloud Run SA | **Tier 2 — Authentication & security** | Provision dedicated `streamsplit-runner` SA, grant least-privilege IAM roles, set `STREAMSPLIT_FIREBASE_ADMIN_PRIVILEGED_MODE="true"`, and verify revocation checks. |
| Close legacy local auth & migration window (`STREAMSPLIT_ALLOW_LEGACY_LOCAL_AUTH="false"`) | Phase 7 | `DEFERRED` | Local auth remains useful for isolated demo/offline testing; production defaults already disable legacy auth when `NODE_ENV=production`. | Firebase Email/Password enabled in Console, existing users linked | **Tier 2 — Authentication & security** | Enable Firebase Email/Password provider, complete user account linking, set `STREAMSPLIT_AUTH_MIGRATION_WINDOW_ACTIVE="false"`. |
| Enterprise OIDC / SSO (Okta, Entra ID, Google Workspace OIDC) | Phase 7 | `DEFERRED` | Stubbed (`server/auth/identityProvider.ts`); no enterprise IdP tenant is required for submission. | Customer OIDC IdP (`OIDC_ISSUER_URL`, `OIDC_CLIENT_ID`), JWKS verification | **Tier 2 — Authentication & security** | Target enterprise customer requirement + OIDC IdP test tenant. |
| Phase 7B.2d — Live PostgreSQL / Cloud SQL integration | Phase 7B | `BLOCKED` | Externally blocked in organiser project `geminisprints26blr-3842` (runtime SA lacks Cloud SQL / Service Usage IAM; `DATABASE_URL` unset; `pg` uninstalled). | Provisioned PostgreSQL/Cloud SQL, `DATABASE_URL`, `pg` npm package | **Tier 3 — Persistence & recovery** | Project owner enables `sqladmin.googleapis.com`, provisions Cloud SQL instance, provides `DATABASE_URL`, installs `pg`, and executes live `001`–`005` + concurrency/error tests. |
| Phase 7B.2f — PostgreSQL audit-ledger migration & SHA-256 chain parity | Phase 7B | `BLOCKED` | Depends on live PostgreSQL (7B.2d); file-backed SHA-256 ledger (`data/audit_ledger.json`) is active and verified. | Phase 7B.2d complete | **Tier 3 — Persistence & recovery** | Complete 7B.2d, implement transactional `audit_ledger_entries` append/verify adapter, and prove hash-chain parity. |
| Phase 7C — JSON-to-PostgreSQL data migration, parity & cutover verification | Phase 7C | `BLOCKED` | Depends on 7B.2d and 7B.2f; `json_file` must remain active until verified cutover. | Phases 7B.2d & 7B.2f complete | **Tier 3 — Persistence & recovery** | Run dry-run migration on snapshot copy, verify row counts & checksums, test rollback drill, then switch `STREAMSPLIT_STORAGE_PROVIDER=postgres`. |
| Automated GCS backup upload, rotation & restore verification | Phase 6 / 8 | `DEFERRED` | Local checksummed backup (`POST /api/ledger/backup`) works; GCS upload is not yet wired in `server/ledgerStore.ts` (`GCS_BACKUP_BUCKET` is metadata-only). | GCS bucket, `@google-cloud/storage` or Cloud Scheduler job, IAM `roles/storage.objectUser` | **Tier 3 — Persistence & recovery** | Implement GCS upload/restore scripts, remove unused `STREAMSPLIT_BACKUP_BUCKET` alias from `deploy/cloudbuild.yaml`, and execute restore drill. |
| Graceful shutdown (`SIGTERM`/`SIGINT`), startup config/manifest parity & `.env.example` cleanup | Phase 8 / 10 | `DEFERRED` | Single-instance local dev/demo works cleanly; production Cloud Run templates have known mismatches (`maxScale: 5`, missing `STREAMSPLIT_SESSION_SECRET`, unused `STREAMSPLIT_ALLOW_LEDGER_CLEAR` / `APP_URL` env docs). | `server.ts`, `deploy/cloudrun-service.yaml`, `deploy/cloudbuild.yaml`, `.env.example` | **Tier 4 — Reliability & operational readiness** | Add `SIGTERM` handler draining locks, fix Cloud Run manifests (`maxScale: 1` for JSON or PostgreSQL cutover + `STREAMSPLIT_SESSION_SECRET` Secret Manager mount), and align `.env.example`. |
| Cloud Run deployment, Secret Manager, CI/CD & Cloud Billing budget alerts | Phase 4 / 10 | `BLOCKED` | Deployment and GCP billing setup are explicitly out of scope for this consolidation and require project-owner GCP IAM/Billing access. | GCP project owner access, Secret Manager, Artifact Registry, Cloud Billing | **Tier 4 — Reliability & operational readiness** | Resolve manifest mismatches above, configure Secret Manager & `deploy/billing-budget.json`, and run staged staging → production rollout. |
| End-to-end automated UI tests (Playwright) & security penetration verification | Phase 9 | `DEFERRED` | Backend integration suites (11+ suites) already cover auth, RBAC, tenancy, idempotency, and waterfall math; headless browser E2E is deferred post-submission. | Playwright/Chromium test harness | **Tier 4 — Reliability & operational readiness** | Add isolated E2E test suite running against ephemeral test DB & ledger headers. |
| External bank/payment rail integrations (Stripe Connect, ACH, wire APIs) | Post-MVP | `NOT APPLICABLE` (Submission) / `DEFERRED` | StreamSplit AI intentionally calculates payouts and tracks external settlement confirmations rather than moving money directly. | PCI/compliance review, payment rail credentials | **Tier 5 — Product enhancements** | Explicit product decision, compliance controls, and webhook settlement reconciliation design. |
| Phase 7B.2e — Targeted tenant-scoped PostgreSQL query optimisation | Phase 7B | `DEFERRED` | Only relevant after live PostgreSQL activation and multi-tenant volume growth. | Phase 7B.2d complete | **Tier 6 — Performance & scalability** | Benchmark real PostgreSQL latency on `readStateAsync()` / `transact()` and migrate hot endpoints to targeted indexed queries. |
| Distributed rate-limiting store (Redis / Memorystore) & multi-instance horizontal scaling | Phase 6 / 9 | `DEFERRED` | In-memory `createRateLimiter` is safe for single-instance demo; multi-instance scaling requires shared store + PostgreSQL. | Phase 7C complete + Redis/Memorystore | **Tier 6 — Performance & scalability** | Complete PostgreSQL cutover, replace in-memory rate-limit `Map` with shared store, then raise Cloud Run `maxScale`. |
| Performance, load & soak benchmarking | Phase 9 | `DEFERRED` | Not needed for low-concurrency submission demonstration. | Staging environment | **Tier 6 — Performance & scalability** | Execute load profiles against staging after Phase 8/7C. |
| Advanced analytics, multi-currency FX consolidation & custom report templates | Post-MVP | `DEFERRED` | Per-currency deterministic summaries, CSV export, and activity logs already cover core demo needs. | Verified FX rate source (if multi-currency aggregation added) | **Tier 7 — Optional UX & analytics** | Post-submission user feedback and explicit FX accounting rules. |

---

## 5. Priority-Ordered Post-Submission Backlog

Ordered strictly by risk and operational dependency:

### Tier 1 — Financial Correctness & Safety
1. **Multi-Page PDF Payout Statements:** Replace the 56-line single-page cap in `server/reportService.ts` (`buildPayoutStatementPdfBuffer`) with multi-page PDF pagination so large contracts can never silently truncate Section 4 (Cent Reconciliation Proof).
2. **Complete Token/Cost Accounting & Budget Circuit Breaker:** Record failed/empty Gemini calls in usage tracking, decouple cumulative daily/monthly totals from the 500-record rolling slice in `data/usage_metrics.json`, and add an optional hard daily/monthly spend guard.
3. **Controlled Live Gemini Regression Cadence:** Re-run `tests/phase3_adversarial.ts --live` and `tests/phase3_regression_safety.ts` strictly when compiler/auditor prompts, schemas, or Gemini model versions change.

### Tier 2 — Authentication & Security
4. **Step-Up Reauthentication Gate:** Wire `isSessionRecentlyReauthenticated()` (`server/authService.ts`) to high-sensitivity endpoints (payout confirmation, admin role/member changes) with a client reauthentication prompt.
5. **Firebase Identity Platform MFA (SMS / TOTP):** Upgrade Firebase Auth to Identity Platform (requires active Cloud Billing), implement client-side MFA enrollment/challenge UX, enable `STREAMSPLIT_FIREBASE_MFA_ENABLED="true"`, and verify enforcement.
6. **Privileged Firebase Admin IAM Mode:** Grant least-privilege `roles/firebaseauth.viewer` and `roles/firebaseauth.admin` to the dedicated `streamsplit-runner` Cloud Run service account and activate Firebase Admin session cookies / external refresh-token revocation.
7. **Legacy Auth Sunset:** Enable Firebase Email/Password sign-in, finish linking legacy local accounts, and set `STREAMSPLIT_AUTH_MIGRATION_WINDOW_ACTIVE="false"` and `STREAMSPLIT_ALLOW_LEGACY_LOCAL_AUTH="false"`.
8. **Enterprise OIDC / SSO:** Implement JWKS token verification in `server/auth/identityProvider.ts` when an enterprise IdP tenant is onboarded.

### Tier 3 — Persistence & Recovery
9. **Phase 7B.2d — Live PostgreSQL Integration:** Provision Cloud SQL / PostgreSQL, install `pg`, apply migrations `001`–`005`, and run live read/write/concurrency/error-mapping verification.
10. **Phase 7B.2f — PostgreSQL Audit-Ledger Migration:** Move `data/audit_ledger.json` into `audit_ledger_entries` with verified SHA-256 chain parity.
11. **Phase 7C — Data Migration & Storage Cutover:** Build and drill JSON → PostgreSQL migration with checksum parity and rollback before switching `STREAMSPLIT_STORAGE_PROVIDER=postgres`.
12. **Automated Off-Host Backups & Restore Drills:** Wire actual GCS bucket upload/retention for `GCS_BACKUP_BUCKET` (beyond local disk writes) and verify full restore procedures.

### Tier 4 — Reliability & Operational Readiness
13. **Deployment Manifest & Runtime Config Alignment:** Fix `deploy/cloudrun-service.yaml` and `deploy/cloudbuild.yaml` (`maxScale: 1` while on `json_file`, mount `STREAMSPLIT_SESSION_SECRET` from Secret Manager, remove unused `STREAMSPLIT_BACKUP_BUCKET`, align `STREAMSPLIT_BACKUP_DIR` / `STREAMSPLIT_PER_REQUEST_COST_ALERT_USD`, and clean up unused `.env.example` vars `APP_URL` / `STREAMSPLIT_ALLOW_LEDGER_CLEAR`).
14. **Graceful Shutdown & Enhanced Readiness Probes:** Add `SIGTERM`/`SIGINT` draining of in-flight locks and Python subprocesses, and deepen `/api/health` readiness checks.
15. **Cloud Run Staging/Production Release & Cloud Billing Alerts:** Configure Secret Manager, CI/CD test gates, Cloud Monitoring alerts, and `deploy/billing-budget.json`.
16. **Automated End-to-End UI & Security Validation (Phase 9):** Add headless browser E2E coverage across critical multi-tenant flows.

### Tier 5 — Product Enhancements
17. **External Payout Rail Integrations (Optional):** Evaluate read-only settlement verification or controlled payment-rail integrations (e.g., Stripe Connect / ACH export formats) if required post-pilot.
18. **Expanded Contract & Amendment Templates:** Add additional vetted studio/agency agreement templates and batch CSV revenue import.

### Tier 6 — Performance & Scalability
19. **Phase 7B.2e — Targeted Tenant-Scoped PostgreSQL Queries:** Optimise hot multi-tenant queries beyond contract lookups after live PostgreSQL profiling.
20. **Distributed Rate Limiter & Multi-Instance Scaling:** Replace in-memory `createRateLimiter` with a shared Redis/Memorystore backend after Phase 7C so Cloud Run can safely scale above `maxScale: 1`.
21. **Load & Soak Benchmarking:** Validate latency, memory stability, and Python worker throughput under staging load.

### Tier 7 — Optional UX & Analytics
22. **Advanced Reporting & Analytics:** Multi-period trend visualisations, custom statement branding, and optional multi-currency reporting once audited FX rules are defined.

---

## 6. Non-Negotiable Development Rules

1. **Preserve the existing architecture:** Keep deterministic Python `Decimal` math, `rules_hash` verification, SHA-256 audit chaining, contract approval gates, RBAC, and tenant isolation intact.
2. **Never weaken core guarantees:** Do not weaken financial integrity, auditability, authentication, or tenant isolation for convenience.
3. **Keep `json_file` active until cutover:** Do not switch from `json_file` to PostgreSQL until Phases 7B.2d, 7B.2f, and 7C are explicitly scheduled, executed, and verified.
4. **Enforce Gemini thinking caps:** Keep `gemini-4-neon` (compiler) and `gemini-4-hydrogen` (auditor) at `LOW` default and `MEDIUM` maximum; never allow `HIGH` or `XHIGH`.
5. **Protect production data:** Never modify `data/streamsplit_product_db.json` or `data/audit_ledger.json` during development, testing, or documentation work.
6. **No premature production-readiness claims:** Completing roadmap phases or single-instance demo checks does not establish production readiness; production release requires verified cloud, persistence, security, and recovery evidence.
7. **Cost and token discipline:** Keep implementation overhead, infrastructure spend, and Gemini API token usage low; avoid unnecessary live Gemini calls.
