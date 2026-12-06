# Roadmap after Milestone 1

Milestone 1 (this repo) is complete when one authorized video produces correctly rendered
vertical clips with captions, downloadable from a private bucket, by a user who only ever sees
their own data. That is done.

## Next, in the order that actually pays off
1. **Face-aware reframing.** MediaPipe/YOLO face detection per sampled frame → smooth `crop_bias`
   curve → feed the existing `crop_bias` argument. No renderer rewrite needed.
2. **Word-level karaoke captions.** Groq/OpenAI return word timings on `verbose_json`; emit one ASS
   event per word with the active word highlighted. Big perceived-quality jump for social.
3. **Editor timeline.** Drag trim handles on the existing `start_seconds`/`end_seconds` + SRT editor,
   then `POST /clips/:id/render`. Already supported by the API.
4. **Google Drive import.** `POST /sources/drive/connect` + `/import` are stubbed (501). Add OAuth,
   store the refresh token encrypted, reuse the upload completion path.
5. **Billing.** Stripe subscriptions + a `credits` column on `ac_profiles`; enforce in
   `createProcessJob` before inserting the row. `ac_usage_records` already tracks cost per job.
6. **Teams / workspaces.** Introduce `ac_workspaces` and swap the RLS predicate from `user_id = auth.uid()`
   to a membership check.
7. **Social publishing.** OAuth to YouTube Shorts / TikTok / Instagram Reels; the earlier
   `youtube_accounts` table in this Supabase project hints at that direction.
8. **Multi-speaker layouts.** Detect speaker turns from transcripts, switch between full-frame and
   stacked split-screen; renderer change only.
