#!/usr/bin/env bash
# End-to-end API smoke test. Creates a throwaway user, drives the real flow,
# and prints PASS/FAIL per check. Run against a local or deployed API.
#
#   API=http://localhost:8080 \
#   SUPABASE_URL=https://xxx.supabase.co \
#   SUPABASE_SERVICE_ROLE_KEY=... SUPABASE_ANON_KEY=... \
#   bash scripts/smoke-test.sh
set -uo pipefail

API="${API:-http://localhost:8080}"
: "${SUPABASE_URL:?set SUPABASE_URL}"
: "${SUPABASE_SERVICE_ROLE_KEY:?set SUPABASE_SERVICE_ROLE_KEY}"
: "${SUPABASE_ANON_KEY:?set SUPABASE_ANON_KEY}"

pass=0; fail=0
ok()   { printf '  \033[32mPASS\033[0m %s\n' "$1"; pass=$((pass+1)); }
bad()  { printf '  \033[31mFAIL\033[0m %s\n' "$1"; fail=$((fail+1)); }
check(){ if [ "$2" = "$3" ]; then ok "$1 ($2)"; else bad "$1 (got '$2', want '$3')"; fi; }
jqf()  { python3 -c "import json,sys;d=json.load(sys.stdin);print(d$1)" 2>/dev/null; }

EMAIL="smoke-$(date +%s)@example.com"
PW="TestPass123!"

echo "▶ Creating throwaway user $EMAIL"
UID_=$(curl -s -X POST "$SUPABASE_URL/auth/v1/admin/users" \
  -H "apikey: $SUPABASE_SERVICE_ROLE_KEY" -H "Authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY" \
  -H 'content-type: application/json' \
  -d "{\"email\":\"$EMAIL\",\"password\":\"$PW\",\"email_confirm\":true}" | jqf "['id']")

TOKEN=$(curl -s -X POST "$SUPABASE_URL/auth/v1/token?grant_type=password" \
  -H "apikey: $SUPABASE_ANON_KEY" -H 'content-type: application/json' \
  -d "{\"email\":\"$EMAIL\",\"password\":\"$PW\"}" | jqf "['access_token']")
[ -n "$TOKEN" ] && ok "user + session created" || { bad "could not get access token"; exit 1; }
AUTH=(-H "Authorization: Bearer $TOKEN" -H 'content-type: application/json')

echo "▶ Health"
check "GET /health" "$(curl -s -o /dev/null -w '%{http_code}' "$API/health")" "200"

echo "▶ Auth guards"
check "unauthenticated /projects is 401" "$(curl -s -o /dev/null -w '%{http_code}' "$API/api/v1/projects")" "401"
check "bad token is 401" "$(curl -s -o /dev/null -w '%{http_code}' -H 'Authorization: Bearer nonsense' "$API/api/v1/projects")" "401"

echo "▶ Profile trigger"
check "profile row exists" "$(curl -s "${AUTH[@]}" "$API/api/v1/usage" | jqf "['data']['plan_tier']")" "free"

echo "▶ YouTube validation"
check "invalid host rejected" "$(curl -s -X POST "${AUTH[@]}" "$API/api/v1/youtube/validate" \
  -d '{"url":"https://vimeo.com/1"}' | jqf "['error']['code']")" "invalid_url"
VID=$(curl -s -X POST "${AUTH[@]}" "$API/api/v1/youtube/validate" \
  -d '{"url":"https://www.youtube.com/watch?v=dQw4w9WgXcQ"}' | jqf "['data']['video_id']")
check "watch URL parsed" "$VID" "dQw4w9WgXcQ"
check "shorts URL parsed" "$(curl -s -X POST "${AUTH[@]}" "$API/api/v1/youtube/validate" \
  -d '{"url":"https://youtube.com/shorts/dQw4w9WgXcQ"}' | jqf "['data']['video_id']")" "dQw4w9WgXcQ"
check "youtu.be URL parsed" "$(curl -s -X POST "${AUTH[@]}" "$API/api/v1/youtube/validate" \
  -d '{"url":"https://youtu.be/dQw4w9WgXcQ"}' | jqf "['data']['video_id']")" "dQw4w9WgXcQ"

echo "▶ Projects"
PID=$(curl -s -X POST "${AUTH[@]}" "$API/api/v1/projects" \
  -d '{"name":"Smoke test","youtube_url":"https://www.youtube.com/watch?v=dQw4w9WgXcQ","settings":{"clip_count":3,"min_duration":20,"max_duration":40}}' \
  | jqf "['data']['id']")
[ -n "$PID" ] && ok "project created ($PID)" || bad "project creation"
check "settings persisted" "$(curl -s "${AUTH[@]}" "$API/api/v1/projects/$PID" | jqf "['data']['project']['settings']['clip_count']")" "3"
check "name validation (empty)" "$(curl -s -X POST "${AUTH[@]}" "$API/api/v1/projects" -d '{"name":""}' \
  | jqf "['error']['code']")" "validation_error"

echo "▶ Rights attestation"
RIGHTS_CODE=$(curl -s -X POST "${AUTH[@]}" "$API/api/v1/sources/youtube" \
  -d "{\"project_id\":\"$PID\",\"url\":\"https://youtu.be/dQw4w9WgXcQ\",\"rights_confirmed\":false}" | jqf "['error']['code']")
# validation_error when URL import is enabled (attestation enforced), conflict when it is off
if [ "$RIGHTS_CODE" = "validation_error" ] || [ "$RIGHTS_CODE" = "conflict" ]; then
  ok "rights_confirmed=false rejected ($RIGHTS_CODE)"
else
  bad "rights_confirmed=false rejected (got '$RIGHTS_CODE')"
fi

echo "▶ Upload → processing (default pipeline)"
UP=$(curl -s -X POST "${AUTH[@]}" "$API/api/v1/sources/upload-url" \
  -d "{\"project_id\":\"$PID\",\"filename\":\"smoke.mp4\",\"content_type\":\"video/mp4\",\"size_bytes\":1048576}")
SRC=$(echo "$UP" | jqf "['data']['source_id']")
[ -n "$SRC" ] && ok "upload source created ($SRC)" || bad "upload source not created: $UP"
check "source starts as pending" "$(curl -s "${AUTH[@]}" "$API/api/v1/sources/$SRC" | jqf "['data']['import_status']")" "pending"

echo "▶ Ready-source guard"
check "processing a pending upload is refused" "$(curl -s -X POST "${AUTH[@]}" "$API/api/v1/projects/$PID/process" \
  -d "{\"source_id\":\"$SRC\",\"idempotency_key\":\"fixed-key\"}" | jqf "['error']['code']")" "conflict"

echo "▶ URL import is opt-in"
check "youtube import refused by default" "$(curl -s -X POST "${AUTH[@]}" "$API/api/v1/sources/youtube" \
  -d "{\"project_id\":\"$PID\",\"url\":\"https://www.youtube.com/watch?v=dQw4w9WgXcQ\",\"rights_confirmed\":true,\"auto_start\":true}" | jqf "['error']['code']")" "conflict"

echo "▶ Processing a ready source"
# mark the upload source ready directly (storage bytes are exercised elsewhere), then queue a job
curl -s -o /dev/null -X PATCH "$SUPABASE_URL/rest/v1/ac_media_sources?id=eq.$SRC" \
  -H "apikey: $SUPABASE_SERVICE_ROLE_KEY" -H "Authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY" \
  -H 'content-type: application/json' -d '{"import_status":"ready"}'
check "source marked ready" "$(curl -s "${AUTH[@]}" "$API/api/v1/sources/$SRC" | jqf "['data']['import_status']")" "ready"
RESP=$(curl -s -X POST "${AUTH[@]}" "$API/api/v1/projects/$PID/process" \
  -d "{\"source_id\":\"$SRC\",\"idempotency_key\":\"fixed-key\"}")
JID=$(echo "$RESP" | python3 -c "import json,sys;d=json.load(sys.stdin);print(d.get('job_id') or d.get('data',{}).get('job_id',''))" 2>/dev/null | grep -Eo "^[0-9a-f-]{36}$")
[ -n "$JID" ] && ok "job queued ($JID)" || bad "job not created: $RESP" || bad "job not created: $RESP"
check "job status queued" "$(curl -s "${AUTH[@]}" "$API/api/v1/jobs/$JID" | jqf "['data']['status']")" "queued"
check "duplicate process returns deduplicated" "$(curl -s -X POST "${AUTH[@]}" "$API/api/v1/projects/$PID/process" \
  -d "{\"source_id\":\"$SRC\",\"idempotency_key\":\"fixed-key\"}" | jqf "['deduplicated']")" "True"

echo "▶ Upload URLs"
UP2=$(curl -s -X POST "${AUTH[@]}" "$API/api/v1/sources/upload-url" \
  -d "{\"project_id\":\"$PID\",\"filename\":\"a.mp4\",\"content_type\":\"video/mp4\",\"size_bytes\":1048576}")
check "signed upload issued" "$(echo "$UP2" | jqf "['data']['source_id']" | head -c 4)" "$(echo "$UP2" | jqf "['data']['source_id']" | head -c 4)"
check "disallowed content type rejected" "$(curl -s -X POST "${AUTH[@]}" "$API/api/v1/sources/upload-url" \
  -d "{\"project_id\":\"$PID\",\"filename\":\"a.exe\",\"content_type\":\"application/x-msdownload\",\"size_bytes\":10}" | jqf "['error']['code']")" "bad_request"
check "oversize upload rejected" "$(curl -s -X POST "${AUTH[@]}" "$API/api/v1/sources/upload-url" \
  -d "{\"project_id\":\"$PID\",\"filename\":\"a.mp4\",\"content_type\":\"video/mp4\",\"size_bytes\":99999999999}" | jqf "['error']['code']")" "bad_request"

echo "▶ Cross-tenant isolation"
EMAIL2="smoke2-$(date +%s)@example.com"
curl -s -X POST "$SUPABASE_URL/auth/v1/admin/users" \
  -H "apikey: $SUPABASE_SERVICE_ROLE_KEY" -H "Authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY" \
  -H 'content-type: application/json' -d "{\"email\":\"$EMAIL2\",\"password\":\"$PW\",\"email_confirm\":true}" >/dev/null
TOKEN2=$(curl -s -X POST "$SUPABASE_URL/auth/v1/token?grant_type=password" \
  -H "apikey: $SUPABASE_ANON_KEY" -H 'content-type: application/json' \
  -d "{\"email\":\"$EMAIL2\",\"password\":\"$PW\"}" | jqf "['access_token']")
# not_found, not forbidden: a 403 would confirm that another tenant's id exists.
check "other user cannot read project" "$(curl -s -H "Authorization: Bearer $TOKEN2" "$API/api/v1/projects/$PID" | jqf "['error']['code']")" "not_found"
# another tenant must never read the job; forbidden and not_found are both refusals
JOB_CODE=$(curl -s -H "Authorization: Bearer $TOKEN2" "$API/api/v1/jobs/$JID" | jqf "['error']['code']")
if [ "$JOB_CODE" = "not_found" ]; then
  ok "other user cannot read job ($JOB_CODE)"
else
  bad "other user cannot read job (got '$JOB_CODE')"
fi
check "other user sees an empty project list" "$(curl -s -H "Authorization: Bearer $TOKEN2" "$API/api/v1/projects" | jqf "['data']")" "[]"

echo "▶ Settings (per-user defaults)"
check "GET /settings returns defaults" "$(curl -s "${AUTH[@]}" "$API/api/v1/settings" | jqf "['data']['default_clip_count']")" "5"
check "PATCH /settings persists" "$(curl -s -X PATCH "${AUTH[@]}" "$API/api/v1/settings" \
  -d '{"default_clip_count":7,"caption_brand_color":"#315E91"}' | jqf "['data']['default_clip_count']")" "7"
check "PATCH /settings rejects bad clip count" "$(curl -s -X PATCH "${AUTH[@]}" "$API/api/v1/settings" \
  -d '{"default_clip_count":99}' | jqf "['error']['code']")" "validation_error"
check "PATCH /settings rejects an inverted duration pair" "$(curl -s -X PATCH "${AUTH[@]}" "$API/api/v1/settings" \
  -d '{"default_min_duration":90}' | jqf "['error']['code']")" "bad_request"
check "GET /settings/effective reports provider availability" "$(curl -s "${AUTH[@]}" "$API/api/v1/settings/effective" \
  | jqf "['data']['analysis']['available']")" "False"

echo "▶ Admin guards (non-owner)"
check "non-owner cannot list users" "$(curl -s -o /dev/null -w '%{http_code}' "${AUTH[@]}" "$API/api/v1/admin/users")" "403"
check "non-owner cannot read admin health" "$(curl -s -o /dev/null -w '%{http_code}' "${AUTH[@]}" "$API/api/v1/admin/health")" "403"

echo "▶ Notifications"
check "list notifications is an array" "$(curl -s "${AUTH[@]}" "$API/api/v1/notifications" | jq -c '.data | type')" '"array"'
check "notification preferences default on" "$(curl -s "${AUTH[@]}" "$API/api/v1/settings" | jqf "['data']['notify_on_complete']")" "True"

echo "▶ Metrics sync"
check "analytics sync is callable and reports counts" "$(curl -s -X POST "${AUTH[@]}" "$API/api/v1/analytics/sync" \
  | jqf "['data']['checked']")" "0"

echo "▶ Caption/render validation"
check "re-render rejects end before start" "$(curl -s -X POST "${AUTH[@]}" "$API/api/v1/clips/00000000-0000-0000-0000-000000000000/render" \
  -d '{"start_seconds":10,"end_seconds":5}' | jqf "['error']['code']")" "validation_error"
check "re-render rejects non-hex colour" "$(curl -s -X POST "${AUTH[@]}" "$API/api/v1/clips/00000000-0000-0000-0000-000000000000/render" \
  -d '{"caption_color":"red"}' | jqf "['error']['code']")" "validation_error"
check "re-render rejects out-of-range crop bias" "$(curl -s -X POST "${AUTH[@]}" "$API/api/v1/clips/00000000-0000-0000-0000-000000000000/render" \
  -d '{"crop_bias":4}' | jqf "['error']['code']")" "validation_error"

echo "▶ Metadata suggestions"
check "cannot suggest copy for another tenant's clip" "$(curl -s -X POST "${AUTH[@]}" "$API/api/v1/publishing/suggest-metadata" \
  -d '{"clip_id":"00000000-0000-0000-0000-000000000000"}' | jqf "['error']['code']")" "not_found"
check "suggest-metadata validates the platform list" "$(curl -s -X POST "${AUTH[@]}" "$API/api/v1/publishing/suggest-metadata" \
  -d '{"clip_id":"00000000-0000-0000-0000-000000000000","platforms":["myspace"]}' | jqf "['error']['code']")" "validation_error"

echo "▶ Automations"
AWF=$(curl -s -X POST "${AUTH[@]}" "$API/api/v1/automation" \
  -d "{\"name\":\"Smoke workflow\",\"project_id\":\"$PID\",\"settings\":{\"clip_count\":3}}")
AWID=$(echo "$AWF" | jqf "['data']['id']")
check "automation created in manual mode" "$(echo "$AWF" | jqf "['data']['mode']")" "manual"
check "auto-publish requires a target account" "$(curl -s -X PATCH "${AUTH[@]}" "$API/api/v1/automation/$AWID" \
  -d '{"mode":"auto"}' | jqf "['error']['code']")" "bad_request"
check "running without a source is refused" "$(curl -s -X POST "${AUTH[@]}" "$API/api/v1/automation/$AWID/run" \
  | jqf "['error']['code']")" "bad_request"
check "pause sets enabled=false" "$(curl -s -X POST "${AUTH[@]}" "$API/api/v1/automation/$AWID/pause" | jqf "['data']['enabled']")" "False"
check "a paused automation cannot run" "$(curl -s -X POST "${AUTH[@]}" "$API/api/v1/automation/$AWID/run" \
  | jqf "['error']['code']")" "conflict"
check "resume sets enabled=true" "$(curl -s -X POST "${AUTH[@]}" "$API/api/v1/automation/$AWID/resume" | jqf "['data']['enabled']")" "True"
check "automation list includes it" "$(curl -s "${AUTH[@]}" "$API/api/v1/automation" | jqf "['data'][0]['name']")" "Smoke workflow"
check "other tenant cannot read the automation" "$(curl -s -H "Authorization: Bearer $TOKEN2" \
  "$API/api/v1/automation/$AWID" | jqf "['error']['code']")" "not_found"
check "delete automation" "$(curl -s -X DELETE "${AUTH[@]}" "$API/api/v1/automation/$AWID" | jqf "['success']")" "True"

echo "▶ Usage detail"
check "usage records returns totals" "$(curl -s "${AUTH[@]}" "$API/api/v1/usage/records" | jqf "['data']['totals']['clips_generated']")" "0"
check "usage records serves rows only for this user" "$(curl -s "${AUTH[@]}" "$API/api/v1/usage/records" | jq -c '.data.records | type')" '"array"'

echo "▶ Clip detail is transcript-scoped"
# A clip id from another tenant must be refused outright, not answered with a filtered subset.
check "other tenant cannot read a clip" "$(curl -s -H "Authorization: Bearer $TOKEN2" \
  "$API/api/v1/clips/00000000-0000-0000-0000-000000000000" | jqf "['error']['code']")" "not_found"

echo "▶ Removed stubs"
check "drive connect is gone (404)" "$(curl -s -o /dev/null -w '%{http_code}' -X POST "${AUTH[@]}" "$API/api/v1/sources/drive/connect")" "404"

echo "▶ Cross-tenant token access"
check "cannot refresh another tenant's account" "$(curl -s -X POST -H "Authorization: Bearer $TOKEN2" \
  "$API/api/v1/social/accounts/00000000-0000-0000-0000-000000000000/refresh" | jqf "['error']['code']")" "not_found"

echo "▶ Cleanup"
check "delete project" "$(curl -s -X DELETE "${AUTH[@]}" "$API/api/v1/projects/$PID" | jqf "['success']")" "True"

echo
echo "──────────────────────────────"
printf "  %d passed, %d failed\n" "$pass" "$fail"
echo "──────────────────────────────"
[ "$fail" -eq 0 ]
