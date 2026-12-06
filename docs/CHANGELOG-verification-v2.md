# Verification log — publishing & integrations increment

| Check | Result |
|---|---|
| 4 Supabase migrations applied (`integrations_publishing`, `…_rls`, `oauth_states`, + v1) | 22 `ac_*` tables |
| `scripts/smoke-test.sh` (pipeline/auth) | **24 passed, 0 failed** |
| `scripts/smoke-test-integrations.sh` | **29 passed, 0 failed** |
| `pytest publisher/tests` | **11 passed** |
| `pytest worker/tests` | **11 passed** |
| Node↔Python AES-GCM interop | verified both directions (Node encrypts → Python decrypts, and reverse) |
| backend / frontend typecheck + build | clean, 232 kB bundle |
| Secret-at-rest | asserted over PostgREST: stored value matches `v1:*`, never the plaintext key |

## Bugs found by testing and fixed
1. **Partial-index upsert failure.** Credentials use partial unique indexes
   (`WHERE scope='platform_owner'`), which Postgres refuses as an `ON CONFLICT` target, so
   `POST /integrations/credentials` 500'd. Replaced with an explicit find-then-update insert.
2. **Public OAuth router leaked auth routes.** `socialRoutes` was mounted outside
   `authenticate`, which would have exposed `/social/accounts`. Split into an authenticated
   router plus a `socialCallbackRoutes` router mounted separately, so callbacks keep working
   while account endpoints stay protected.
3. **Non-idempotent test.** The integration smoke test asserted "OAuth unconfigured" but a
   previous run had left a dummy app behind. The test now clears that state first.
4. **Python package shadowing.** `app/metadata/` (empty package) shadowed `app/metadata.py`,
   breaking imports; removed the stray directory.

## Deliberately not claimed
* Real YouTube/Instagram API handshakes — needs your approved Google/Meta apps and a test
  channel/professional account. Everything up to the platform boundary is exercised.
* TikTok/Facebook/LinkedIn adapters — registry + interface exist; no implementation yet.
* Automatic (no-review) publishing — schema supports it, approval remains required in code.
