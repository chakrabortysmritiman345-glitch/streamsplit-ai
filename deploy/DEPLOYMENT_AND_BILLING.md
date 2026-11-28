# StreamSplit AI — Google Cloud Deployment & Billing Preparation Guide

This project is prepared for private or controlled deployment on **Google Cloud Run** without modifying deterministic Python `Decimal` math, `rules_hash` verification, or SHA-256 ledger chaining.

## 1. Required Google Cloud Services (APIs)

Enable these APIs in your target GCP project before deploying:

```bash
gcloud services enable \
  run.googleapis.com \
  artifactregistry.googleapis.com \
  cloudbuild.googleapis.com \
  secretmanager.googleapis.com \
  storage.googleapis.com \
  billingbudgets.googleapis.com \
  monitoring.googleapis.com \
  generativelanguage.googleapis.com
```

## 2. Billing, Budget & Cost-Alert Setup

1. Link an active Cloud Billing Account to the GCP project.
2. Customize `deploy/billing-budget.json` (`YOUR_GCP_PROJECT_NUMBER`, `YOUR_GCP_PROJECT_ID`, and notification channel ID).
3. Create the Cloud Billing Budget (50%, 80%, and 100% forecasted alerts):
   ```bash
   gcloud billing budgets create \
     --billing-account=YOUR_BILLING_ACCOUNT_ID \
     --display-name="StreamSplit AI Monthly Budget" \
     --budget-amount=25USD \
     --threshold-rule=percent=0.5 \
     --threshold-rule=percent=0.8 \
     --threshold-rule=percent=1.0,basis=forecasted-spend
   ```
4. Runtime request/daily/monthly USD alerts are additionally enforced in `server/tokenTracker.ts` via `GET /api/usage` and `GET /api/health`.

## 3. Secret Manager & Service Account (Least Privilege)

Never embed `GEMINI_API_KEY` in container images or frontend bundles:

```bash
gcloud iam service-accounts create streamsplit-runner \
  --display-name="StreamSplit AI Cloud Run Runtime"

printf '%s' "$GEMINI_API_KEY" | gcloud secrets create streamsplit-gemini-api-key \
  --data-file=-

gcloud secrets add-iam-policy-binding streamsplit-gemini-api-key \
  --member="serviceAccount:streamsplit-runner@YOUR_GCP_PROJECT_ID.iam.gserviceaccount.com" \
  --role="roles/secretmanager.secretAccessor"
```

## 4. Durable Audit Ledger Storage & Backups

Cloud Run container filesystems are ephemeral across restarts/revisions. StreamSplit AI mounts a **Cloud Storage FUSE volume** at `/mnt/streamsplit-data` (`STREAMSPLIT_DATA_DIR`) so `audit_ledger.json`, `usage_metrics.json`, and checksummed backup snapshots persist durably across revisions:

```bash
gcloud storage buckets create gs://YOUR_GCP_PROJECT_ID-streamsplit-data \
  --location=us-central1 --uniform-bucket-level-access

gcloud storage buckets create gs://YOUR_GCP_PROJECT_ID-streamsplit-backups \
  --location=us-central1 --uniform-bucket-level-access --versioning

gcloud storage buckets add-iam-policy-binding gs://YOUR_GCP_PROJECT_ID-streamsplit-data \
  --member="serviceAccount:streamsplit-runner@YOUR_GCP_PROJECT_ID.iam.gserviceaccount.com" \
  --role="roles/storage.objectUser"
```

Note: Keep `min-instances: 0` or `max-instances: 1` when using file-backed JSON over GCS FUSE if concurrent writers could race, or configure periodic snapshots via `POST /api/ledger/backup`.

## 5. Phase 6 Backend Hardening, Session Secrets & PostgreSQL Migration Readiness

1. **Persistent Session Signing Secret**:
   Configure `STREAMSPLIT_SESSION_SECRET` in Google Secret Manager (at least 32 random bytes hex/base64) for production Cloud Run deployments so user sessions survive container restarts and horizontal scaling. Never commit or place signing secrets in `.env.example` or client bundles.
2. **Production Audit Ledger Lockout**:
   When `NODE_ENV=production`, `POST /api/ledger/clear` returns `403 LEDGER_CLEAR_DISABLED` by default. Leave `STREAMSPLIT_ALLOW_LEDGER_CLEAR="false"` in production.
3. **PostgreSQL / Cloud SQL Migration Readiness (Deferred — Later List)**:
   - `json_file` remains the active/default storage provider and PostgreSQL remains **inactive** (`pg` driver not installed).
   - Versioned SQL schemas (`001`–`005`, `CURRENT_SCHEMA_VERSION = 5`) are prepared under `server/db/migrations/` and async storage caller migration passed verification at **Phase 7B.2c5**.
   - Live PostgreSQL integration (`7B.2d`), optional tenant query optimisation (`7B.2e`), PostgreSQL audit-ledger migration (`7B.2f`), and final cutover verification (`7C`) are tracked as deferred items in [`docs/ROADMAP.md`](../docs/ROADMAP.md) alongside the preliminary scopes for **Phases 8, 9, and 10**.

## 6. Build & Deploy to Cloud Run (Manual Operator Action)

```bash
gcloud artifacts repositories create streamsplit \
  --repository-format=docker --location=us-central1

gcloud builds submit --config=deploy/cloudbuild.yaml .
```

The provided `deploy/cloudrun-service.yaml` and `deploy/cloudbuild.yaml` default to `--no-allow-unauthenticated` and `internal-and-cloud-load-balancing` so the service is not exposed publicly without explicit operator action.

## 7. Phase 7: Production Authentication, Firebase IAM Permissions & MFA Readiness

StreamSplit AI uses **Firebase Authentication** as its primary production identity provider paired with **server-managed HttpOnly session cookies** (`streamsplit_sid`, `HttpOnly; Secure; SameSite=None; Partitioned; Path=/`), CSRF token & Origin validation, and server-side session revocation (`db.auth_sessions`).

### 7.1 Zero-IAM Mode (Active by Default)
- Backend Firebase ID token verification uses `verifyIdToken(idToken, false)` via Google's public JWK certificates and the configured `projectId` (`firebase-applet-config.json`).
- **No privileged GCP IAM role is required** for this mode. Session expiration, CSRF protection, and immediate revocation (`POST /api/auth/logout`, `POST /api/auth/sessions/revoke-all`) are enforced by StreamSplit's backend session store.

### 7.2 Required IAM Roles for Privileged Firebase Admin Operations
Before enabling `STREAMSPLIT_FIREBASE_ADMIN_PRIVILEGED_MODE="true"` or `STREAMSPLIT_FIREBASE_ADMIN_SESSION_COOKIES="true"`, a project Owner/IAM Admin on the target GCP project (e.g. `geminisprints26blr-3842`) must grant the following least-privilege IAM roles to the **dedicated Cloud Run runtime service account** (`streamsplit-runner@YOUR_GCP_PROJECT_ID.iam.gserviceaccount.com`):

| Capability | Firebase Admin Method(s) | Minimum GCP IAM Role |
|---|---|---|
| Standard ID token signature & expiry verification | `verifyIdToken(token, false)` | **None required** (uses public Google keys) |
| Server-side token revocation checks | `verifyIdToken(token, true)`, `verifySessionCookie(cookie, true)` | `roles/firebaseauth.viewer` (`firebaseauth.users.get`) |
| Firebase Admin session cookie creation & external refresh-token revocation | `createSessionCookie()`, `revokeRefreshTokens()`, `getUser()` | `roles/firebaseauth.admin` |
| Custom token minting (optional, not used by default) | `createCustomToken()` | `roles/iam.serviceAccountTokenCreator` (`iam.serviceAccounts.signBlob`) |

> **Security Note (Preview vs. Published Service Account):** Do not grant `roles/firebaseauth.admin` broadly unless you understand which service account is bound. The AI Studio preview sandbox runs under a shared preview runtime account; for production Cloud Run, always grant IAM roles exclusively to your dedicated `streamsplit-runner@<PROJECT_ID>.iam.gserviceaccount.com` service account.

### 7.3 Firebase Console Prerequisites (Email/Password & MFA)
1. **Google Sign-In**: Provisioned automatically with Firebase Auth.
2. **Email/Password Sign-In & Password Reset**: Enable *Email/Password* under *Firebase Console → Authentication → Sign-in method*.
3. **Multi-Factor Authentication (SMS / TOTP)**:
   - Upgrade Authentication to **Identity Platform** in the Firebase/GCP Console (requires active Cloud Billing on the project).
   - Enable SMS and/or TOTP second-factor authentication in Identity Platform settings.
   - Once enabled, set `STREAMSPLIT_FIREBASE_MFA_ENABLED="true"` on the server so the workspace reports `mfa_provider_ready: true`.

### 7.4 Controlled Migration of Existing Local Users
1. Apply database migration `server/db/migrations/003_phase7_auth_identity.sql` (automatic for JSON storage `v2 -> v3`).
2. During the controlled migration window, set `STREAMSPLIT_AUTH_MIGRATION_WINDOW_ACTIVE="true"`.
3. Existing users sign in with Firebase Auth; StreamSplit detects the existing email and returns `409 ACCOUNT_LINK_REQUIRED` (never auto-merging accounts solely by email).
4. Users confirm ownership once via `POST /api/auth/migration/link-firebase` (using their existing workspace password or an active authenticated session), preserving their internal `USR-*` ID, organisation memberships, roles, contracts, and audit history.
5. Once an account is linked (`MIGRATED_FIREBASE`) or has `mfa_enrolled: true`, legacy local password login is permanently blocked (`403 LEGACY_LOGIN_DISABLED_FOR_ACCOUNT`) to prevent MFA bypass.
6. After migration completes, set `STREAMSPLIT_AUTH_MIGRATION_WINDOW_ACTIVE="false"` and keep `STREAMSPLIT_ALLOW_LEGACY_LOCAL_AUTH="false"`.
