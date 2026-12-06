# Verification log (what was actually run, not claimed)

| Check | Result |
|---|---|
| Supabase migrations applied to `autoclipper` | 10 `ac_*` tables + RLS + private `ac-media` bucket |
| `npx tsc --noEmit` (backend) | clean |
| `npx tsc --noEmit` (frontend) | clean |
| `vite build` (frontend) | 202 kB bundle, built in 1.5 s |
| `pytest` (worker) | 11 passed |
| `scripts/smoke-test.sh` against live Supabase + local API | **24 passed, 0 failed** |
| FFmpeg render 9:16 / 1:1 / 16:9 | 1080x1920, 1080x1080, 1920x1080 all validated by ffprobe |
| Burned-in captions | visually confirmed; overflow bug found and fixed via `chars_per_line()` |

## Bugs found by testing and fixed
1. **YouTube auto-start deadlock** — the source was created as `importing`, but the job guard required
   `ready`, so every automated job 409'd. Source is now `ready` at creation and the worker owns the import.
2. **Idempotency ordering** — the "already processing" check ran *after* the readiness check, so a
   double-click during import returned a conflict instead of the existing job. Reordered.
3. **Node 20 + supabase-js crash** — realtime client requires WebSocket; added a `ws` polyfill so the
   API boots on Node 20 Railway images.
4. **Subtitle overflow** — a fixed 42-char wrap spilled text outside a 1080-wide frame. Now computed
   from frame width and font size per render.

## Not run here (needs your keys)
* Live transcription (Groq/OpenAI) and Gemini moment detection — no keys in the sandbox; the pipeline
  has a heuristic fallback so the job still completes without them.
* A real YouTube download end-to-end (yt-dlp works but a full 1-hour job was out of scope for the sandbox).
* R2 driver (Supabase Storage driver was exercised instead; both share the same signed-URL interface).
