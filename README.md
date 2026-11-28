# StreamSplit AI

**A contract-to-math revenue engine.**

> **Core Principle:** **Gemini interprets. Python calculates. Auditor verifies.**

StreamSplit AI translates complex revenue-sharing contracts into structured, auditable waterfall rules graphs, enforces human review and cryptographic locking before execution, runs penny-exact Python `Decimal` payout calculations, and audits external settlement webhooks against deterministic expected payouts.

---

## The Problem

Creator-studio agreements, media distribution contracts, and SaaS reseller partnerships routinely combine:

- Layered platform and payment-processing fees with conflicting or implicit deduction order.
- Recoupable advances and carryover balances across reporting periods.
- Marginal tiered splits where clauses fail to specify whether thresholds apply to Gross or Net revenue.
- Subsequent amendments that partially supersede earlier percentages or caps.

Manual spreadsheet calculation across these clauses introduces rounding drift, silent misinterpretation of ambiguous language, unverified payouts, and poor auditability during settlement disputes. Conversely, delegating financial arithmetic directly to an LLM is unsafe because language models cannot guarantee exact decimal precision or deterministic cent conservation.

---

## The Solution

StreamSplit AI separates **legal interpretation** from **financial arithmetic** across a nine-stage verifiable workflow:

1. **Contract Upload or Text Input:** Upload PDF agreements (text extracted via `unpdf` or multimodal PDF analysis) or paste contract clauses.
2. **Gemini Contract Compiler (`gemini-4-neon`):** Extracts parties, fee priorities, recoupment caps, tiered splits, amendments, clause relationships, and per-rule explanations into a structured JSON schema.
3. **Structured Waterfall Rules Graph:** Canonical representation of execution order, threshold basis, bounds, shares, and source-clause citations.
4. **Validation & Ambiguity Detection (`server/ruleValidator.ts`):** Deterministically validates share sums, priority conflicts, amendment overrides, and missing Gross-vs-Net threshold bases, raising blocking ambiguities whenever human clarification is required.
5. **Human Approval Gate:** Reviewers (`ADMIN` or `REVIEWER` roles) resolve blocking ambiguities and explicitly approve the rules graph, locking a canonical SHA-256 `rules_hash`. Unapproved or ambiguous graphs are blocked from financial execution at both the API and Python engine layers.
6. **Python `Decimal` Calculation Engine (`engine/waterfall.py`):** Executes exact `decimal.Decimal` arithmetic with cent-level remainder conservation (`$0.00` discrepancy check) and verifies the locked `rules_hash`.
7. **What-If Simulator:** Runs non-persisted revenue, carryover, and amendment scenarios against the same Python `Decimal` engine before committing production settlements.
8. **Gemini Webhook Auditor (`gemini-4-hydrogen`):** Compares incoming settlement webhook payloads against deterministic Python expected payouts to explain variances, hidden fees, or threshold mismatches.
9. **Hash-Stamped Audit Ledger (`server/ledgerStore.ts`):** Records contract compilations, human approvals, payout calculations, and webhook audits in a SHA-256 hash-chained log with tamper detection and fail-closed corruption protection.

---

## Technical Architecture

### Implemented Components (Active in This Build)

- **Backend Server (`server.ts`, `server/`):** Node.js + Express + TypeScript (`tsx` in development) with request correlation (`X-Request-Id`), structured redacted JSON logging (`server/logger.ts`), security headers, process-local rate limiting, idempotency keys (`Idempotency-Key`), and per-contract serialization locks (`withContractLock`).
- **Deterministic Financial Engine (`engine/waterfall.py`, `server/pythonRunner.ts`):** Zero-dependency Python 3 (`decimal.Decimal`) subprocess invoked over stdin/stdout JSON with strict `rules_hash` and blocking-ambiguity enforcement.
- **Frontend SPA (`src/`):** React 19, TypeScript, Tailwind CSS v4, Vite 8 — includes Organisation Dashboard, Contracts Directory, Contract Compiler, Rules Graph Inspector, Version Diff Viewer, What-If Simulator, Webhook Auditor, Financial Reports (CSV export + single-page PDF statement), Audit Ledger & Token Usage monitor, and Organisation/RBAC Settings.
- **Multi-Tenant Workspace & Auth (`server/phase5Routes.ts`, `server/auth/phase7Routes.ts`, `server/authService.ts`):**
  - Organisations with backend-enforced RBAC (`ADMIN`, `FINANCE`, `REVIEWER`, `READ_ONLY`) and strict tenant isolation.
  - Firebase Authentication ID-token verification in zero-IAM public-key mode (`firebase-admin/auth` via Google public keys), paired with server-managed `HttpOnly; Secure; SameSite=None; Partitioned` session cookies, synchronizer CSRF + Origin checks, session listing/revocation, member suspension, and explicit legacy-to-Firebase account linking.
- **Active Local Persistence:** Atomic temp-rename JSON storage (`server/storage/jsonAdapter.ts`, `CURRENT_SCHEMA_VERSION = 5`) and SHA-256 hash-chained file-backed audit ledger (`server/ledgerStore.ts`).

### Prepared but Inactive / Planned Components

- **PostgreSQL Storage Adapter & SQL Migrations (Prepared, Inactive):** `server/storage/postgresAdapter.ts`, `server/storage/postgresErrorMapper.ts`, and `server/db/migrations/001`–`005` are implemented and verified with mocked PostgreSQL tests, and all server runtime callers use the async storage facade (Phase 7B.2c5). Live PostgreSQL activation (`pg` driver installation, Cloud SQL provisioning, audit-ledger DB migration, and data cutover) has **not** been executed.
- **Enterprise / Cloud Features (Deferred or Externally Blocked):** Firebase Identity Platform MFA (SMS/TOTP), privileged Firebase Admin IAM session cookies, Enterprise OIDC/SSO (`server/auth/identityProvider.ts` stub), automated GCS backup uploads, distributed rate limiting, and Cloud Run production deployment.

---

## Gemini Integration & Thinking Policy

StreamSplit AI uses the official `@google/genai` SDK (`^3.6.1`) exclusively on the backend server—API keys are never sent to the browser.

| Role | Model ID | Thinking Default | Thinking Max | Permitted Levels | Implementation |
|---|---|---|---|---|---|
| Contract Compiler | `gemini-4-neon` | `LOW` | `MEDIUM` | `LOW`, `MEDIUM` only | `server/geminiCompiler.ts` |
| Webhook Auditor | `gemini-4-hydrogen` | `LOW` | `MEDIUM` | `LOW`, `MEDIUM` only | `server/geminiAuditor.ts` |

- **Strict Cap Enforcement:** `config/models.json`, `server/config.ts` (`clampThinkingLevel()`), and `server/adaptiveThinking.ts` enforce `LOW` as default and `MEDIUM` as the hard ceiling. `HIGH` and `XHIGH` thinking levels are disabled across all code paths.
- **Adaptive Selection:** Standard contracts and routine matched webhooks run at `LOW`. Escalation to `MEDIUM` occurs only when defined complexity triggers are detected (e.g., multimodal PDFs, tiered brackets, recoupment caps, amendments, conflicts, or multi-party payout variances).
- **Token & Cost Accounting:** `server/tokenTracker.ts` tracks input, output, and thinking tokens per model using exact `BigInt` micro-USD arithmetic and exposes advisory budget alerts via `GET /api/usage` and `GET /api/health`.

---

## Installation & Local Development

### Prerequisites

- **Node.js** 22+ (with `npm` or `bun`)
- **Python 3** (3.11+ recommended; standard library only—no `pip` packages required)

### 1. Install Dependencies

```bash
npm install
```

### 2. Configure Environment Variables

Copy `.env.example` to `.env` (`.env` is gitignored):

```bash
cp .env.example .env
```

Edit `.env` locally:

- **`GEMINI_API_KEY` (Mandatory for live AI features):** Supply your Gemini API key locally in `.env` (never commit it). In cloud deployments, inject it via Google Cloud Secret Manager. Without this key, deterministic Python calculations, simulator, approval gates, reporting, and demo browsing still work, while live Gemini compilation/auditing calls return an error.
- **`NODE_ENV`:** Leave as `development` for local runs. Setting `NODE_ENV=production` requires a >=32-byte `STREAMSPLIT_SESSION_SECRET` (or privileged Firebase Admin mode) and disables standalone dev routes and legacy local auth.

### 3. Configure Firebase Client File (Required for Build; Optional for Local Demo Sign-In)

The frontend imports `firebase-applet-config.json` (gitignored so project-specific configs are not committed). Copy the placeholder template before building or starting the app:

```bash
cp firebase-applet-config.example.json firebase-applet-config.json
```

- **To test with local demo auth only:** Keeping the placeholder template allows `npm run build` and local workspace sign-in (`NODE_ENV=development`) to work cleanly.
- **To enable Firebase Google / Email sign-in:** Replace the placeholder values in `firebase-applet-config.json` with your own Firebase Web App configuration from the Firebase Console (never commit private Firebase service-account JSON keys to the repository).

### 4. Start the Local Server

```bash
npm run dev
```

The server starts on `http://localhost:3000` (Express backend + Vite frontend middleware).

### Useful Package Scripts

```bash
npm run lint          # TypeScript static check (tsc --noEmit)
npm run build         # Production frontend bundle (vite build)
npm test              # Deterministic Phase 3 adversarial scenarios (no live Gemini calls)
npm run test:phase5   # Multi-tenant RBAC, versioning, reports & isolation tests
npm run test:phase6   # Hardening, idempotency, locking & ledger policy tests
npm run test:phase7   # Auth, sessions, CSRF & account linking tests
```

---

## Running with Synthetic Demo Data

A clean, self-contained synthetic demo dataset is included under `data/demo/` (`data/demo/streamsplit_demo_db.json` and `data/demo/audit_ledger_demo.json`). It contains **only fictional accounts, organisations, contracts, and calculations**—no real user data, no active sessions, and no real credentials.

### Option A — Run Directly Against a Working Copy (Recommended)

Copy the synthetic demo files to your local ignored `data/` paths so the tracked demo fixtures remain unmodified:

```bash
cp data/demo/streamsplit_demo_db.json data/streamsplit_product_db.json
cp data/demo/audit_ledger_demo.json data/audit_ledger.json
npm run dev
```

### Option B — Point Environment Variables Directly at the Demo Files

```bash
STREAMSPLIT_PRODUCT_DB_FILE=./data/demo/streamsplit_demo_db.json \
STREAMSPLIT_LEDGER_FILE=./data/demo/audit_ledger_demo.json \
npm run dev
```

### Synthetic Demo Credentials (Local Development Demo Only)

| Role | Demo Email | Demo Password | Purpose |
|---|---|---|---|
| `ADMIN` | `demo.admin@northstar-demo.example` | `DemoAdmin2026!` | Full access: compile, approve, calculate payouts, manage members, export reports |
| `REVIEWER` | `demo.reviewer@northstar-demo.example` | `DemoReviewer2026!` | Review compiled rules graphs, resolve ambiguities, approve/reject contracts |

Included synthetic workspace (`Northstar Digital Studio (Demo Sandbox)`):
- **`SS-SAAS-002` (v1 & v2 Amended, `PROCESSED`):** Approved contract with a reconciled Python `Decimal` payout calculation linked to the SHA-256 audit ledger.
- **`SS-CREATOR-001` (v1, `NEEDS_REVIEW`):** Intentionally blocked on a Gross-vs-Net tier threshold ambiguity so you can test the human review and approval workflow immediately.

---

## Security & Known Limitations

Please review these explicit boundaries carefully:

- **Prototype Status:** StreamSplit AI is an engineering prototype and demonstration system, **not** a production-ready financial platform. It does not execute bank transfers, ACH payouts, or card disbursements.
- **Single-Instance JSON Storage Only:** The active `json_file` storage adapter (`data/streamsplit_product_db.json`), file-backed audit ledger (`data/audit_ledger.json`), file/contract locks, and rate-limiter buckets are process-local. They are suitable **only** for controlled single-instance demonstrations (`maxScale: 1`), not horizontal multi-instance scaling.
- **PostgreSQL Requires Live Validation:** Although PostgreSQL adapter code, error mapping, and SQL migrations `001`–`005` are prepared and tested offline with mocks, live Cloud SQL / PostgreSQL provisioning, migration execution, audit-ledger DB migration, and data cutover remain unexecuted.
- **Deployment Templates Not Ready As-Is:** Existing manifests under `deploy/` (`cloudrun-service.yaml`, `cloudbuild.yaml`, `billing-budget.json`) and `Dockerfile` are preliminary templates and **must not** be deployed unmodified (e.g., `maxScale: 5` conflicts with `json_file` storage, `STREAMSPLIT_SESSION_SECRET` is not yet wired in the Cloud Run templates, and `Dockerfile` requires updating to match the current directory layout and lockfile before container builds).
- **Single-Page PDF Statement Limit:** `server/reportService.ts` currently renders payout PDF statements on a single page (capped at 56 lines); very large contracts may truncate trailing sections in PDF format (CSV exports and JSON/UI views remain complete).
- **Production Operations Outstanding:** Live MFA (Identity Platform), privileged Firebase Admin IAM, automated off-host GCS backup uploads, graceful shutdown draining, centralized monitoring, and disaster recovery drills require completion and validation prior to any production deployment.

---

## Roadmap

See [`docs/ROADMAP.md`](docs/ROADMAP.md) for the consolidated phase status, deferred/blocked register, and 7-tier priority-ordered post-submission backlog:

- **Implemented & Verified Locally:** Phase 3 (Contract Compiler, Validator, Approval Gate, Python `Decimal` Engine, Webhook Auditor), Phase 4 local controls (LOW/MEDIUM adaptive thinking caps, micro-USD token tracker), Phase 5 (Multi-tenant SaaS workspace, RBAC, versioning/diff, reports), Phase 6 local hardening (idempotency, locks, SHA-256 ledger with fail-closed corruption protection), Phase 7 core auth (Firebase zero-IAM public-key verification, HttpOnly sessions, CSRF, account linking), and Phase 7B.2c5 (async storage migration gate).
- **Deferred / Blocked Post-Submission:** Multi-page PDF pagination, failed-call/non-truncating token accounting, step-up reauthentication gates, Identity Platform MFA, privileged Firebase Admin IAM, live PostgreSQL/Cloud SQL integration (`7B.2d`, `7B.2f`, `7C`), automated GCS backup uploads, and Phases 8–10 (reliability hardening, E2E/load testing, and controlled Cloud Run rollout).
