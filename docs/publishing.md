# Publishing & integrations

## The two credential systems (they are not interchangeable)

| System | What it proves | Where it lives |
|---|---|---|
| **AI provider keys** (`ac_provider_credentials`) | "this app may call OpenAI/Gemini/Groq" | encrypted in Postgres, never leaves the server |
| **Social OAuth** (`ac_social_accounts` + `ac_oauth_tokens`) | "this user authorized this channel" | encrypted tokens, refreshed automatically |

A Gemini key cannot post to Instagram. A YouTube OAuth grant cannot transcribe audio.

## Provider keys: verify, encrypt, mask

1. `POST /integrations/credentials` (owner only) or `/credentials/personal` (BYOK).
2. The key is **verified with a live provider request** before anything is stored:
   `GET /v1/models` (OpenAI/Groq), `GET /v1beta/models` (Gemini), `GET /v1/models` (Anthropic).
   `401/403` → `invalid`, `429` → valid-but-exhausted, timeouts → retryable error.
3. Stored as `v1:<iv>:<tag>:<ciphertext>` (AES-256-GCM). The DB never holds plaintext.
4. Listing returns only `masked_hint` (`sk-not-…cdef`) plus status and last-verified time.
5. Rotation overwrites the ciphertext and resets status to `pending` until re-verified.

The publisher worker decrypts with the **same** envelope format (verified bidirectionally
in `publisher/tests`), so tokens are portable between the Node API and Python services.

## Credential priority (per job)

```
1. user's own key      — only if ac_profiles.byok_allowed = true AND status = 'valid'
2. platform-owner key  — enabled + valid
3. stop with a clear "configure this integration" error
```

The job records **which** source was used (`platform` / `user`) — never the secret — so
billing disputes and audits are answerable.

## YouTube connection

Scopes: `youtube.upload` + `youtube.readonly` (minimum for publishing).
Flow: `GET /social/youtube/connect` → Google consent (`access_type=offline`, so we get a
refresh token) → `/social/youtube/callback` → code exchanged → channel read from
`channels?mine=true` → account row + encrypted tokens → redirect to
`/social-accounts?connected=youtube`.

Publishing uses **resumable upload** in two phases (`start_upload` → `upload_bytes`).
A `308 Resume Incomplete` response carries the next byte offset, so a dropped connection
resumes instead of re-uploading a duplicate video.

## Instagram connection

Requires a **professional** account (Business/Creator) linked to a Facebook Page —
personal accounts cannot use the publishing API. The flow:
1. `dialog/oauth` with `instagram_basic`, `instagram_content_publish`, `pages_show_list`,
   `pages_read_engagement`, `business_management`.
2. Code → short-lived token → `fb_exchange_token` for a ~60-day long-lived token.
3. `me/accounts?fields=instagram_business_account` → the IG id (this is what we publish to).
4. If no professional account exists, we return an actionable error instead of failing silently.

Publishing is 4 steps and **only step 4 counts as published**:
```
POST /{ig-id}/media            → container id
GET  /{container}?fields=status_code   → poll until FINISHED (≤5 min)
POST /{ig-id}/media_publish    → media id
GET  /{media-id}?fields=permalink      → public URL
```
If the container is still transcoding when the tick ends, the job stays `publishing`
with its container id — it is *not* marked published and *not* re-created.

## Duplicate prevention (the part that protects customers)

* `idempotency_key = sha256(clip_id:account_id:status:scheduled_at)` + a UNIQUE index.
* A job with `external_post_id` set is never sent to the platform again.
* Only explicitly retryable error codes are retried (`app/retry.py`); unknown errors
  are treated as fatal, because a blind retry is how people get double-posted.
* Claims use a lease (`locked_by`, `lease_expires_at`), so N publisher instances are safe.

## Scheduling

`release_due()` promotes `scheduled` → `queued` when `scheduled_at <= now()`, then the
publisher claims and sends. All of this is in Postgres, so nothing depends on a browser
tab or an in-memory timer. `runPublisherTick()` is also exposed at `POST /publishing/tick`
for a Railway cron, guarded by `WORKER_TOKEN`.

## Approval modes

Manual is the default and the only mode enabled today: jobs are created as
`pending_approval` and nothing leaves the server until `POST /publishing/jobs/:id/approve`
(or `/bulk-approve`). `ac_automation_workflows.auto_publish` exists in the schema for the
opt-in auto mode, but the approval step is deliberately still required in code until you
add per-account consent screens.

## What is NOT verified yet

Real YouTube/Instagram API calls need your approved developer apps. The flows, adapters,
state machine, encryption and error handling were exercised against the live backend with
fixtures and a dummy OAuth client; the platform handshakes need your client IDs and a
test channel/professional account.
