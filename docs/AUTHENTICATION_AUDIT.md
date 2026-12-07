# ClipForgeAI — Authentication Audit

Repository: `boeing-boy-97/ai-clipper` · Branch: `arena/7101ce26-ai-clipper` · Base: `b35965c4`

## 1. Architecture

- **Identity provider:** Firebase Auth (project `gen-lang-client-0791330230`).
- **User store:** Supabase (`ac_auth_users`, `ac_profiles`, `ac_user_settings`).
- **Token model:** The browser holds a **Firebase ID token**. Every authenticated API request sends it as `Authorization: Bearer <firebase-id-token>`.
- **Backend verification:** `authenticate` middleware → `getUserFromToken` (`config/supabase.ts`):
  - `isFirebaseTokenIssuer` detects a Firebase token by its `iss` claim.
  - `verifyFirebaseIdToken` verifies RS256 signature against Google's public certs, checks `aud`/`iss`/`exp`/`iat`/`auth_time`.
  - `resolveFirebaseUser` provisions/looks up the matching Supabase user (`firebaseUidToUuid` → `getUserById`/`createUser`) and upserts profile + settings.
  - Non-Firebase tokens fall through to a Supabase access-token path (`supabaseAdmin.auth.getUser`).
- **Frontend session:** `AuthContext` exposes `{ email, loading, setEmail }`. `LazyAuthProvider` loads the Firebase chunk on idle (skipped entirely on the public landing page). Route guards redirect to `/login` when `!loading && !email`; already-authenticated users on `/login`/`/signup` are redirected to `/overview`.
- **Session-expiry recovery:** `api.ts` `request()` — on a 401 that carried a token, it force-refreshes the ID token (`tokenRefresher`) and retries once; only if the server still returns 401 does it fire `onUnauthorized` → `signOut()` → `/login`. A `resetSessionGuard()` call after sign-in clears the one-shot guard.

## 2. Registration

- Email validated client-side (`EMAIL` regex) and via Firebase (`auth/invalid-email`).
- Password policy: ≥ 8 chars client-side; Firebase `auth/weak-password` server-side.
- Duplicate accounts: Firebase `auth/email-already-in-use` mapped to a clear message.
- User creation → `createUserWithEmailAndPassword` → `updateProfile` (display name) → `sendEmailVerification` (best-effort) → `syncUserProfile` (Firestore) → `resetSessionGuard()`.
- **Email verification is NOT required to enter the app** — the backend provisions the Supabase user from the Firebase identity regardless of verification status. This is intentional (documented in `syncUserProfile`).
- Profile + settings upsert happens server-side on first authenticated request (`ensureProfileAndSettings`).

## 3. Login

- `signInWithEmailAndPassword` / `signInWithPopup(googleProvider)` → on success, `resetSessionGuard()` + profile sync.
- Invalid credentials: Firebase maps `auth/invalid-credential`, `auth/user-not-found`, `auth/wrong-password` → "Invalid email or password."
- Google sign-in uses `prompt: "select_account"`.

## 4. The reported "bounced back to login ~2s after sign-in" — root cause & fix

See **RCR-001** in `ROOT_CAUSE_REGISTER.md`. Summary:

- The running backend's `SUPABASE_SERVICE_ROLE_KEY` is stale (same cause as `/api/ready` → 503).
- `verifyFirebaseIdToken` **succeeds** (token valid), but `resolveFirebaseUser` fails (Supabase unreachable).
- `getUserFromToken` returned `null` for both "invalid token" and "Supabase down"; `authenticate` mapped it to **401**.
- Frontend 401 handler → `signOut` → `/login`.

**Fix (PR #24):** `getUserFromToken` now throws **503** (`serviceUnavailable`) when a Firebase token verifies but Supabase resolution fails; a genuinely invalid token still yields 401. The frontend only signs out on 401, so a Supabase outage now shows a transient error, not a sign-out. Fail-closed: no resource access while Supabase is down.

**Remaining action (environment):** Restart the Render `ai-clipper-api` service so the `SUPABASE_SERVICE_ROLE_KEY` takes effect. This is the actual functional fix; the code fix only corrects the failure classification.

## 5. Session persistence

- Firebase ID tokens are short-lived and refreshed automatically by the SDK; `refreshIdToken()` forces a fresh token.
- On page refresh: `LazyAuthProvider` re-initializes Firebase, `onAuthStateChanged` restores the session, and protected routes wait for `loading` to clear before gating. No flash of the login screen (loading block is shown).
- The `unauthorizedFired` one-shot guard prevents duplicate sign-outs from concurrent 401s.
- **Not verified end-to-end** in this environment (no browser; Supabase infra outage blocks authenticated requests). Code path reviewed and correct.

## 6. Google OAuth

- Client config comes from `VITE_FIREBASE_OAUTH_CLIENT_ID` (Vercel env), resolved in `firebase.ts`.
- Verified via the diagnostic probe (RCR-003): the Firebase web API key is valid and Email/Password is enabled. A Google-sign-in `auth/internal-error` therefore most likely stems from OAuth client configuration (authorized origins / authorized domains / client-ID match) — RCR-004.
- **Not verified** with a real browser OAuth flow (sandbox cannot reach the auth endpoint).

## 7. Token storage & security

- Tokens are held in the Firebase SDK's in-memory/local storage, sent as Bearer headers — never in URLs or cookies.
- No tokens are logged. `getUserFromToken` logs only UIDs and generic rejection reasons, never token values.
- `authenticate` enforces a suspension check (`ac_profiles.suspended_at`, cached 5s) on every request.

## 8. Status

| Area | Status | Evidence |
|---|---|---|
| Email/Password sign-in (Firebase) | WORKING | Diagnostic probe: `apiKeyValid: true`, `emailPasswordEnabled: true`, `signInProbe: INVALID_LOGIN_CREDENTIALS` |
| Token verification (backend) | WORKING (code) | `verifyFirebaseIdToken` path reviewed; builds pass |
| Session persistence | NOT VERIFIED | Requires browser + working Supabase (blocked by RCR-002) |
| 401-vs-503 classification | FIXED | PR #24 merged, backend redeployed |
| Google OAuth | NOT VERIFIED | Blocked on OAuth client config (RCR-004) |
| Supabase provisioning | BROKEN (env) | Stale service key; restart required (RCR-002) |
