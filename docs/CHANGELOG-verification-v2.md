# Verification log — publishing & integrations increment

| Check | Result |
|---|---|
| 4 Supabase migrations applied (`integrations_publishing`, `…_rls`, `oauth_states`, + v1) | 22 `ac_*` tables |
| `scripts/smoke-test.sh` (upload pipeline/auth/ownership) | **28 passed, 0 failed** |
| `scripts/smoke-test-integrations.sh` | **29 passed, 0 failed** |
| `pytest publisher/tests` | **11 passed** |
| `pytest worker/tests` | **11 passed** |
| Node↔Python AES-GCM interop | verified both directions (Node encrypts → Python decrypts, and reverse) |
| backend / frontend typecheck + build | clean (frontend 265 kB JS, 52 kB CSS across per-feature sheets) |
| Visual pass (Playwright, 1440px + 390px) | 14 pages, no console/page errors, populated + empty + error states exercised |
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

## Visual redesign pass ("Professional Creator Studio")

| Check | Result |
|---|---|
| `npx tsc --noEmit` (frontend) | clean |
| `npm run build` (frontend) | ✓ 265 kB JS / 52 kB CSS, split across per-feature stylesheets |
| `npx tsc --noEmit` + `npm run build` (backend) | clean |
| Browser pass, desktop 1440×1000 | 12 routes, 0 page errors, 0 console errors other than blocked external thumbnails |
| Browser pass, mobile 390×844 | drawer nav, stacked toolbars, single-column cards |
| Demo flow | link → preview → settings → review → job → 5 clips → editor → save/re-render |
| `scripts/smoke-test.sh` after the change | **28 passed, 0 failed** |
| `scripts/smoke-test-integrations.sh` | **29 passed, 0 failed** |
| `pytest publisher/tests` · `pytest worker/tests` | 11 · 11 |

Fixes made in this pass:

1. **Demo pipeline never advanced.** A freshly queued job had `stage=queued`, which was not in the
   stage list, so the simulator jumped straight to `completed` and produced zero clips. Rewritten
   to advance one stage per tick with a re-entrancy guard; it now emits clips during `rendering`
   and completes after `uploading`.
2. **`YOUTUBE_DOWNLOAD_ENABLED` defaulted to true** in `backend/src/config/env.ts`, contradicting
   the documented rights policy. Now defaults to `false`; URL import returns `conflict` unless an
   operator explicitly opts in, and the upload → processing path is the default the smoke test drives.
3. **Mobile navigation was a scrolling strip.** Replaced with an off-canvas drawer plus scrim, and
   removed a duplicated `@media` block in `layout.css` that silently disabled the scrim.
4. **Clip thumbnails forced 9:16 and ballooned cards.** Capped preview height, added a light
   "no preview" placeholder (dark placeholders read as broken images), and tightened the clip grid.
5. **Overview/queue/calendar dead-ended in an error state in preview mode** even though only the
   analytics endpoints need the backend. Those pages now show a preview notice and their normal
   empty states.
6. **`GET /clips/:id` had no client method**, so the editor route could not load. Added `api.getClip`
   (live + demo) — the backend endpoint already existed.
