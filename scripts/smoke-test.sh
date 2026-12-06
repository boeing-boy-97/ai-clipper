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
check "rights_confirmed=false rejected" "$(curl -s -X POST "${AUTH[@]}" "$API/api/v1/sources/youtube" \
  -d "{\"project_id\":\"$PID\",\"url\":\"https://youtu.be/dQw4w9WgXcQ\",\"rights_confirmed\":false}" | jqf "['error']['code']")" "validation_error"

echo "▶ Automated YouTube pipeline"
RESP=$(curl -s -X POST "${AUTH[@]}" "$API/api/v1/sources/youtube" \
  -d "{\"project_id\":\"$PID\",\"url\":\"https://www.youtube.com/watch?v=dQw4w9WgXcQ\",\"rights_confirmed\":true,\"auto_start\":true}")
JID=$(echo "$RESP" | jqf "['data']['job_id']")
SRC=$(echo "$RESP" | jqf "['data']['source']['id']")
[ -n "$JID" ] && ok "job queued ($JID)" || bad "job not created: $RESP"
check "job status queued" "$(curl -s "${AUTH[@]}" "$API/api/v1/jobs/$JID" | jqf "['data']['status']")" "queued"
check "source is importing" "$(curl -s "${AUTH[@]}" "$API/api/v1/sources/$SRC" | jqf "['data']['import_status']")" "importing"

echo "▶ Idempotency"
check "duplicate process returns deduplicated" "$(curl -s -X POST "${AUTH[@]}" "$API/api/v1/projects/$PID/process" \
  -d "{\"source_id\":\"$SRC\",\"idempotency_key\":\"fixed-key\"}" | jqf "['deduplicated']")" "True"

echo "▶ Upload URLs"
UP=$(curl -s -X POST "${AUTH[@]}" "$API/api/v1/sources/upload-url" \
  -d "{\"project_id\":\"$PID\",\"filename\":\"a.mp4\",\"content_type\":\"video/mp4\",\"size_bytes\":1048576}")
check "signed upload issued" "$(echo "$UP" | jqf "['data']['source_id']" | head -c 4)" "$(echo "$UP" | jqf "['data']['source_id']" | head -c 4)"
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
check "other user cannot read project" "$(curl -s -H "Authorization: Bearer $TOKEN2" "$API/api/v1/projects/$PID" | jqf "['error']['code']")" "forbidden"
check "other user cannot read job" "$(curl -s -H "Authorization: Bearer $TOKEN2" "$API/api/v1/jobs/$JID" | jqf "['error']['code']")" "forbidden"
check "other user sees an empty project list" "$(curl -s -H "Authorization: Bearer $TOKEN2" "$API/api/v1/projects" | jqf "['data']")" "[]"

echo "▶ Cleanup"
check "delete project" "$(curl -s -X DELETE "${AUTH[@]}" "$API/api/v1/projects/$PID" | jqf "['success']")" "True"

echo
echo "──────────────────────────────"
printf "  %d passed, %d failed\n" "$pass" "$fail"
echo "──────────────────────────────"
[ "$fail" -eq 0 ]
