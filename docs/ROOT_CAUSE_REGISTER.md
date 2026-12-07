# ClipForgeAI — Root-Cause Register

Audited on branch `arena/7101ce26-ai-clipper` (base `b35965c4`), the deployed
ClipForgeAI repository `boeing-boy-97/ai-clipper`.

Status legend: **FIXED** (code change merged) · **BLOCKED** (requires external/environment action) · **DOCUMENTED** (known limitation, intentionally not faked).

---

## RCR-001 — Logged-in user bounced back to login ~2s after signing in

- **Category:** Authentication / failure classification
- **Severity:** P1 (core workflow failure)
- **Affected files:** `backend/src/config/supabase.ts`, `backend/src/middleware/authenticate.ts`, `frontend/src/services/api.ts`, `frontend/src/App.tsx`
- **Reproduction:** Log in with email/password or Google → app navigates to `/overview` → ~2s later user is returned to `/login`.
- **Actual behavior:** After a successful Firebase sign-in, the first authenticated API request returns HTTP 401. The frontend's 401 handler fires `onUnauthorized` → `signOut()` → `navigate("/login")`.
- **Expected behavior:** A valid session persists. If a backend dependency is down, the user sees a transient error, not a sign-out.
- **Root cause:** The running Render `ai-clipper-api` process holds a **stale `SUPABASE_SERVICE_ROLE_KEY`** (the same root cause behind `/api/ready` → 503). On every authenticated request, `authenticate → getUserFromToken`:
  1. `isFirebaseTokenIssuer` → `verifyFirebaseIdToken` **succeeds** (the Firebase token is valid).
  2. `resolveFirebaseUser` provisions/looks up the Supabase user via `supabaseAdmin.auth.admin.*`, which **fails** because the service key cannot reach Supabase.
  3. `getUserFromToken` returned `null` for *both* "invalid token" and "Supabase dependency down".
  4. `authenticate` mapped that `null` to **401 "Invalid or expired session"**.
  5. The frontend treats 401 as session expiry → signs the user out.

  The Firebase token was valid; only the Supabase dependency was down. Misclassifying a backend-dependency outage as an invalid session is a **failure-classification bug**, independent of the stale key.
- **Repair:** `getUserFromToken` now throws `serviceUnavailable` (503) when a Firebase token verifies but Supabase resolution/provisioning fails; a genuinely invalid/expired token still returns `null` → 401 (client still signs out correctly on real expiry). The frontend only treats 401 as session expiry, so a Supabase blip now surfaces as a transient error. Fail-closed: the user still cannot reach resources while Supabase is down.
- **Regression tests:** None automate this path (requires a real Supabase outage simulation). Typecheck + build pass.
- **Verification result:** Code fix **FIXED** (PR #24 merged). The *functional* restoration still requires the environment action in RCR-002.

## RCR-002 — `/api/ready` returns 503; authenticated requests fail (stale Supabase service key)

- **Category:** Infrastructure / environment
- **Severity:** P1 (core workflow failure)
- **Affected:** Render `ai-clipper-api` service environment
- **Reproduction:** `GET https://ai-clipper-nye3.onrender.com/api/ready` → 503. Backend `/health` → 200 (process alive).
- **Root cause:** The **running** Render process was started with a `SUPABASE_SERVICE_ROLE_KEY` that no longer reaches Supabase. Render **does not restart a service when environment variables are edited** — the running process keeps its original (stale) key in memory. The readiness probe (`checkSupabase`, which uses the same `supabaseAdmin` client) and `resolveFirebaseUser` both fail against this stale key.
- **Repair (environment, not code):** Restart the Render `ai-clipper-api` service so the (already-set) `SUPABASE_SERVICE_ROLE_KEY` takes effect. If 503 persists after restart, re-verify the key value in the Render service environment.
- **Status:** **BLOCKED** — requires the user to restart the Render service in the Render dashboard. Code cannot fix an in-memory stale env var.
- **Note:** The connector's `execute_query` succeeding does NOT prove the backend's key works — the connector authenticates with its own credentials.

## RCR-003 — `auth/internal-error` on sign-in (client cannot see the real reason)

- **Category:** Authentication / diagnostics
- **Severity:** P2
- **Affected files:** `frontend/src/services/authErrors.ts`, `backend/src/services/firebaseDiagnose.ts`, `backend/src/routes/diagnose.routes.ts`
- **Root cause:** The Firebase **Web** SDK hides the real server-side reason behind `auth/internal-error`; `error.message` is only `"Firebase: Error (auth/internal-error)"`. Client-side parsing cannot recover the cause, so the original mapping showed a generic, unactionable message.
- **Repair:** Added a backend diagnostic endpoint `GET /api/v1/diagnose/firebase?key=<webKey>` that probes the Firebase Identity Toolkit API directly (the backend already reaches `googleapis.com` for signing certs). It classifies the real cause (`keyExpired`, `usageLimits`, `apiKeyNotValid`, `operationNotAllowed`, `providerEnabled`) and returns a precise, actionable diagnosis. The frontend calls it lazily on `auth/internal-error` and displays the exact cause.
- **Evidence:** Live probe of `gen-lang-client-0791330230` returned `apiKeyValid: true`, `emailPasswordEnabled: true`, `signInProbe: INVALID_LOGIN_CREDENTIALS` → Email/Password **is** enabled and the API key is **valid**. The `auth/internal-error` is therefore NOT a disabled provider or a bad key; the most likely remaining cause is the Google OAuth client configuration.
- **Status:** **FIXED** (PRs #20–#22 merged). Diagnosis endpoint live and verified.

## RCR-004 — Google OAuth client configuration (likely remaining cause of Google sign-in `auth/internal-error`)

- **Category:** OAuth / external configuration
- **Severity:** P2
- **Root cause:** With Email/Password confirmed enabled and the API key confirmed valid (RCR-003 evidence), a Google-sign-in `auth/internal-error` most likely comes from the OAuth client: `VITE_FIREBASE_OAUTH_CLIENT_ID` not matching the Firebase project, missing authorized JavaScript origins (`https://ai-clipper-lime.vercel.app`), or the domain not listed under Firebase → Authentication → Settings → Authorized domains.
- **Repair:** User-side configuration in Google Cloud Console + Firebase Console. Not a code change.
- **Status:** **BLOCKED** — requires user action in the Google Cloud / Firebase consoles. Cannot be verified without a real browser OAuth flow (sandbox cannot reach the auth endpoint).

## RCR-005 — Google Drive import not implemented

- **Category:** Feature gap
- **Severity:** P3 (documented limitation)
- **Location:** `backend/src/routes/source.routes.ts:126` (NOTE comment).
- **Status:** **DOCUMENTED** — intentionally not implemented. No fake implementation added.

## RCR-006 — R2 prefix-listing not implemented

- **Category:** Storage
- **Severity:** P3 (documented limitation)
- **Location:** `backend/src/services/storageCleanupService.ts:131` (throws "prefix listing is not implemented for the r2 driver").
- **Status:** **DOCUMENTED** — requires `ListObjectsV2`. Intentionally not implemented; the Supabase driver's cleanup path is the supported one.

## RCR-007 — Publisher base adapter not implemented

- **Category:** Publishing
- **Severity:** P3 (documented limitation)
- **Location:** `publisher/app/adapters/base.py:42` (`raise NotImplementedError`).
- **Status:** **DOCUMENTED** — the publisher is a separate Python service on Railway; its base adapter is a stub. YouTube/Instagram adapters extend it where implemented.

## RCR-008 — Worker/publisher not deployed to Railway

- **Category:** Infrastructure
- **Severity:** P2
- **Status:** **BLOCKED** — the worker and publisher services have Railway config (`railway.json`, `Dockerfile`) but are not confirmed deployed/running. Background processing (transcription, rendering, publishing) depends on the worker being up. Cannot be verified without Railway access.

## RCR-009 — Repository name mismatch in audit brief

- **Category:** Repository identity
- **Severity:** Informational
- **Finding:** The audit brief names `boeing-boy-97/chipping-ai`, but the actual repository is `boeing-boy-97/ai-clipper` (remote verified). `chipping-ai` is not accessible to the integration. The deployed ClipForgeAI sites (`ai-clipper-lime.vercel.app`, `ai-clipper-nye3.onrender.com`) and the product all correspond to `ai-clipper`. The brief's repository name is a mismatch; all work proceeded on the verified `ai-clipper` repository.
- **Status:** **DOCUMENTED**.
