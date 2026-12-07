# ClipForge AI — Developer REST API & Webhooks

This guide covers programmatic access to ClipForge AI (`https://ai-clipper-nye3.onrender.com/api/v1`) using scoped API keys and HMAC-SHA256 signed webhooks.

A machine-readable **OpenAPI 3.1** JSON descriptor is served live at:

```http
GET /api/v1/developer/docs
```

## Authentication

All protected `/api/v1/*` routes accept **either**:

1. **Firebase ID token** (browser sessions): `Authorization: Bearer <firebase_jwt>`
2. **Scoped API key** (automation / scripts):
   - `x-api-key: cf_live_<48_hex_chars>`
   - or `Authorization: Bearer cf_live_<48_hex_chars>`

Create and revoke keys in **Integrations → Developer REST API keys** or via `POST /api/v1/developer/api-keys`.

- Only the **SHA-256 hash** is persisted in `public.ac_api_keys` (plaintext is shown once at creation).
- Direct database access to `key_hash` is revoked from `anon` and `authenticated` roles.
- Scopes:
  - `read`: permits `GET` / `HEAD` endpoints.
  - `write`: required for `POST`, `PATCH`, `PUT`, and `DELETE` endpoints.
- Suspended accounts are rejected across both session tokens and API keys (`HTTP 403`).

## Core Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` / `POST` | `/api/v1/projects` | List or create video projects |
| `POST` | `/api/v1/sources/upload-url` | Request signed PUT URL for direct upload |
| `POST` | `/api/v1/sources/complete-upload` | Confirm upload landed in private storage |
| `POST` | `/api/v1/sources/youtube` | Queue authorized YouTube import (`rights_confirmed: true`) |
| `GET` | `/api/v1/jobs` | List jobs (`?project_id=&status=&limit=`) |
| `GET` | `/api/v1/jobs/:id` | Check job stage, progress (`0..100`), error code |
| `GET` | `/api/v1/jobs/:id/events` | Stream real-time Server-Sent Events (SSE) progress |
| `POST` | `/api/v1/jobs/:id/cancel` | Cancel an active job |
| `POST` | `/api/v1/jobs/:id/retry` | Re-queue a failed or cancelled job |
| `GET` | `/api/v1/clips` | List clips across projects (`?project_id=&status=&limit=`) |
| `GET` | `/api/v1/clips/:id` | Get clip metadata, signed preview URL & word-level transcript |
| `PATCH` | `/api/v1/clips/:id` | Save trim, caption text, style, layout, hook overlay, or `edit_segments` |
| `POST` | `/api/v1/clips/:id/render` | Queue FFmpeg re-render with updated styling/jump cuts |
| `GET` | `/api/v1/clips/:id/download` | Generate short-lived signed MP4 download URL |
| `GET` / `POST` | `/api/v1/developer/api-keys` | List / create scoped API keys |
| `DELETE` | `/api/v1/developer/api-keys/:id` | Revoke an API key |
| `GET` / `POST` | `/api/v1/developer/webhooks` | List / register outbound webhooks |
| `PATCH` / `DELETE` | `/api/v1/developer/webhooks/:id` | Update, pause, resume, or delete webhook |
| `POST` | `/api/v1/developer/webhooks/:id/test` | Send signed test ping (`webhook.test`) |
| `GET` | `/api/v1/developer/webhooks/:id/deliveries` | Inspect recent delivery attempts & status codes |

## Outbound Webhooks

Supported events:

- `job.completed` — full video processing finished and clips uploaded
- `job.failed` — job reached terminal failure after retries
- `clip.rendered` — single-clip re-render completed (`version` incremented)
- `publish.completed` — approved social post uploaded via official API
- `publish.failed` — social publish reached terminal failure

### Security & Verification

- Production webhook targets **must use `https://`** and cannot resolve to `localhost`, loopback, RFC 1918 private networks, CGNAT, or cloud metadata IPs (`169.254.169.254`).
- Signing secrets (`whsec_...`) are encrypted at rest with **AES-256-GCM** using `CREDENTIAL_ENCRYPTION_KEY`.
- Each delivery includes:
  - `x-clipforge-event`: event name
  - `x-clipforge-delivery`: UUID delivery identifier
  - `x-clipforge-signature`: `t=<unix_seconds>,v1=<hex_hmac_sha256>`

Verify in Node.js:

```js
import crypto from "node:crypto";

export function verifySignature(secret, rawBody, header) {
  const m = /^t=(\d+),v1=([a-f0-9]{64})$/.exec(header || "");
  if (!m) return false;
  const expected = crypto.createHmac("sha256", secret).update(`${m[1]}.${rawBody}`).digest("hex");
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(m[2]));
}
```

## Optional Worker Flags

| Mode | Command | Description |
| --- | --- | --- |
| Persistent polling (default, Railway) | `python -m app.main` | Polls Postgres `ac_jobs` continuously, sends heartbeats |
| Preflight check | `python -m app.main --check` | Validates env vars, FFmpeg, Deno, Supabase & storage non-destructively |
| One-shot drain | `python -m app.main --drain [--max-jobs=20]` | Drains queued jobs, sends real heartbeats, exits cleanly |
| Optional OpenCV face tracking | `docker build --build-arg INSTALL_FACE_TRACKING=true ./worker` | Adds `opencv-python-headless` for Haar face tracking & dual-speaker split detection (recommended on ≥1 GB RAM hosts) |
