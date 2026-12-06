#!/usr/bin/env bash
#
# Cross-tenant isolation suite.
#
# Creates two independent tenants, gives tenant A a full set of resources (project, source, clip,
# job, social account, publishing job, automation, run, credential), then attempts every tenant-B
# read and write against A's ids. Each attempt must be refused.
#
# Two properties matter and both are asserted:
#   1. It must fail. Any 2xx is a cross-tenant leak.
#   2. It must fail with `not_found` where the handler distinguishes, so ids cannot be enumerated
#      by comparing 403 (exists, not yours) with 404 (does not exist).
#
# Run with the API up and backend/.env sourced:
#   set -a; . backend/.env; set +a; bash scripts/smoke-test-tenant-isolation.sh
set -uo pipefail

API="${API_URL:-http://localhost:8080}"
: "${SUPABASE_URL:?source backend/.env first}"
: "${SUPABASE_ANON_KEY:?}"
: "${SUPABASE_SERVICE_ROLE_KEY:?}"
PW="TestPass123!"
PASS=0; FAIL=0
ok()   { PASS=$((PASS+1)); printf "  \033[32mPASS\033[0m %s\n" "$1"; }
bad()  { FAIL=$((FAIL+1)); printf "  \033[31mFAIL\033[0m %s\n" "$1"; }
jqf()  { python3 -c "import json,sys;d=json.load(sys.stdin);print(d$1)" 2>/dev/null; }

# A refusal is any 4xx that is not an auth failure; not_found is preferred.
expect_refused() {
  local body="$1" code="$2" label="$3"
  if [ "$(echo "$body" | jqf "['success']")" = "False" ]; then
    local err; err=$(echo "$body" | jqf "['error']['code']")
    if [ "$err" = "$code" ]; then ok "$label → $err"; else bad "$label → expected $code, got $err"; fi
  else
    bad "$label → LEAK: request succeeded"
  fi
}

make_user() {
  local email="$1"
  local uid
  uid=$(curl -s -X POST "$SUPABASE_URL/auth/v1/admin/users" \
    -H "apikey: $SUPABASE_SERVICE_ROLE_KEY" -H "Authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY" \
    -H 'content-type: application/json' \
    -d "{\"email\":\"$email\",\"password\":\"$PW\",\"email_confirm\":true}" | jqf "['id']")
  local tok
  tok=$(curl -s -X POST "$SUPABASE_URL/auth/v1/token?grant_type=password" \
    -H "apikey: $SUPABASE_ANON_KEY" -H 'content-type: application/json' \
    -d "{\"email\":\"$email\",\"password\":\"$PW\"}" | jqf "['access_token']")
  echo "$uid|$tok"
}

sql_patch() {  # table, filter, json
  curl -s -X PATCH "$SUPABASE_URL/rest/v1/$1?$2" \
    -H "apikey: $SUPABASE_SERVICE_ROLE_KEY" -H "Authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY" \
    -H 'content-type: application/json' -H 'Prefer: return=minimal' -d "$3" >/dev/null
}

TS=$(date +%s)
echo "▶ Two tenants"
A_RAW=$(make_user "iso-a-$TS@example.com"); A_UID="${A_RAW%%|*}"; A_TOK="${A_RAW##*|}"
B_RAW=$(make_user "iso-b-$TS@example.com"); B_UID="${B_RAW%%|*}"; B_TOK="${B_RAW##*|}"
[ -n "$A_UID" ] && [ -n "$B_UID" ] && ok "two isolated tenants created" || { echo "cannot create users"; exit 1; }

AH=(-H "Authorization: Bearer $A_TOK" -H 'content-type: application/json')
BH=(-H "Authorization: Bearer $B_TOK" -H 'content-type: application/json')

echo "▶ Tenant A builds a full resource set"
PID=$(curl -s "${AH[@]}" -X POST "$API/api/v1/projects" -d '{"name":"Isolation A"}' | jqf "['data']['id']")
SID=$(curl -s "${AH[@]}" -X POST "$API/api/v1/sources/upload-url" \
  -d "{\"project_id\":\"$PID\",\"filename\":\"a.mp4\",\"content_type\":\"video/mp4\",\"size_bytes\":1000}" | jqf "['data']['source_id']")
sql_patch ac_media_sources "id=eq.$SID" '{"import_status":"ready"}'

# A completed job + clip, so the clip and publishing paths have something real to protect.
JID=$(curl -s "$SUPABASE_URL/rest/v1/ac_jobs" -H "apikey: $SUPABASE_SERVICE_ROLE_KEY" \
  -H "Authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY" -H 'content-type: application/json' \
  -H 'Prefer: return=representation' \
  -d "{\"project_id\":\"$PID\",\"user_id\":\"$A_UID\",\"source_id\":\"$SID\",\"kind\":\"process\",\"status\":\"completed\",\"stage\":\"completed\",\"progress\":100}" | jqf "[0]['id']")
CID=$(curl -s "$SUPABASE_URL/rest/v1/ac_clips" -H "apikey: $SUPABASE_SERVICE_ROLE_KEY" \
  -H "Authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY" -H 'content-type: application/json' \
  -H 'Prefer: return=representation' \
  -d "{\"project_id\":\"$PID\",\"user_id\":\"$A_UID\",\"job_id\":\"$JID\",\"title\":\"Tenant A clip\",\"start_seconds\":0,\"end_seconds\":30,\"duration_seconds\":30,\"aspect_ratio\":\"9:16\",\"status\":\"completed\",\"object_key\":\"users/$A_UID/a.mp4\"}" | jqf "[0]['id']")
ACID=$(curl -s "$SUPABASE_URL/rest/v1/ac_social_accounts" -H "apikey: $SUPABASE_SERVICE_ROLE_KEY" \
  -H "Authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY" -H 'content-type: application/json' \
  -H 'Prefer: return=representation' \
  -d "{\"user_id\":\"$A_UID\",\"platform\":\"youtube\",\"external_account_id\":\"UC_iso_a\",\"display_name\":\"A channel\",\"status\":\"connected\",\"publishing_enabled\":true}" | jqf "[0]['id']")
PUBID=$(curl -s "${AH[@]}" -X POST "$API/api/v1/publishing/jobs" \
  -d "{\"clip_ids\":[\"$CID\"],\"social_account_ids\":[\"$ACID\"],\"when\":\"now\"}" | jqf "['data'][0]['id']")
WFID=$(curl -s "${AH[@]}" -X POST "$API/api/v1/automation" \
  -d "{\"name\":\"Isolation workflow\",\"project_id\":\"$PID\",\"source_id\":\"$SID\"}" | jqf "['data']['id']")
RID=$(curl -s "$SUPABASE_URL/rest/v1/ac_workflow_runs" -H "apikey: $SUPABASE_SERVICE_ROLE_KEY" \
  -H "Authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY" -H 'content-type: application/json' \
  -H 'Prefer: return=representation' \
  -d "{\"workflow_id\":\"$WFID\",\"project_id\":\"$PID\",\"status\":\"completed\"}" | jqf "[0]['id']")

for pair in "project:$PID" "source:$SID" "job:$JID" "clip:$CID" "account:$ACID" "publishing:$PUBID" "automation:$WFID" "run:$RID"; do
  [ -n "${pair#*:}" ] && ok "created ${pair%%:*}" || bad "could not create ${pair%%:*}"
done

echo "▶ Tenant B reads Tenant A's resources (all must be refused)"
expect_refused "$(curl -s "${BH[@]}" "$API/api/v1/projects/$PID")" not_found "GET project"
expect_refused "$(curl -s "${BH[@]}" "$API/api/v1/sources/$SID")" not_found "GET source"
expect_refused "$(curl -s "${BH[@]}" "$API/api/v1/jobs/$JID")" not_found "GET job"
expect_refused "$(curl -s "${BH[@]}" "$API/api/v1/clips/$CID")" not_found "GET clip"
expect_refused "$(curl -s "${BH[@]}" "$API/api/v1/clips/$CID/download")" not_found "GET clip download"
expect_refused "$(curl -s "${BH[@]}" "$API/api/v1/publishing/jobs/$PUBID")" not_found "GET publishing job"
expect_refused "$(curl -s "${BH[@]}" "$API/api/v1/automation/$WFID")" not_found "GET automation"
expect_refused "$(curl -s "${BH[@]}" "$API/api/v1/automation/runs/$RID")" not_found "GET automation run"
expect_refused "$(curl -s "${BH[@]}" "$API/api/v1/social/accounts/$ACID/token-debug")" not_found "GET token metadata"

echo "▶ Tenant B writes to Tenant A's resources (all must be refused)"
expect_refused "$(curl -s "${BH[@]}" -X PATCH "$API/api/v1/clips/$CID" -d '{"title":"hijacked"}')" not_found "PATCH clip"
expect_refused "$(curl -s "${BH[@]}" -X DELETE "$API/api/v1/clips/$CID")" not_found "DELETE clip"
expect_refused "$(curl -s "${BH[@]}" -X POST "$API/api/v1/clips/$CID/render" -d '{}')" not_found "POST clip render"
expect_refused "$(curl -s "${BH[@]}" -X PATCH "$API/api/v1/projects/$PID" -d '{"name":"hijacked"}')" not_found "PATCH project"
expect_refused "$(curl -s "${BH[@]}" -X DELETE "$API/api/v1/projects/$PID")" not_found "DELETE project"
expect_refused "$(curl -s "${BH[@]}" -X POST "$API/api/v1/publishing/jobs/$PUBID/approve" -d '{}')" not_found "POST approve"
expect_refused "$(curl -s "${BH[@]}" -X POST "$API/api/v1/publishing/jobs/$PUBID/retry" -d '{}')" not_found "POST retry"
expect_refused "$(curl -s "${BH[@]}" -X POST "$API/api/v1/automation/$WFID/run")" not_found "POST automation run"
expect_refused "$(curl -s "${BH[@]}" -X DELETE "$API/api/v1/automation/$WFID")" not_found "DELETE automation"
expect_refused "$(curl -s "${BH[@]}" -X POST "$API/api/v1/social/accounts/$ACID/refresh")" not_found "POST token refresh"
expect_refused "$(curl -s "${BH[@]}" -X DELETE "$API/api/v1/social/accounts/$ACID")" not_found "DELETE social account"

echo "▶ Tenant B cannot publish Tenant A's clip to its own account (mixed-tenant request)"
B_ACID=$(curl -s "$SUPABASE_URL/rest/v1/ac_social_accounts" -H "apikey: $SUPABASE_SERVICE_ROLE_KEY" \
  -H "Authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY" -H 'content-type: application/json' \
  -H 'Prefer: return=representation' \
  -d "{\"user_id\":\"$B_UID\",\"platform\":\"youtube\",\"external_account_id\":\"UC_iso_b\",\"display_name\":\"B channel\",\"status\":\"connected\",\"publishing_enabled\":true}" | jqf "[0]['id']")
expect_refused "$(curl -s "${BH[@]}" -X POST "$API/api/v1/publishing/jobs" -d "{\"clip_ids\":[\"$CID\"],\"social_account_ids\":[\"$B_ACID\"]}")" not_found "publish A's clip via B's account"
expect_refused "$(curl -s "${AH[@]}" -X POST "$API/api/v1/publishing/jobs" -d "{\"clip_ids\":[\"$CID\"],\"social_account_ids\":[\"$B_ACID\"]}")" not_found "publish via an account it does not own"

echo "▶ Lists are tenant-scoped"
check_empty() {
  local body="$1" label="$2"
  if [ "$(echo "$body" | jqf "['data']")" = "[]" ]; then ok "$label is empty for tenant B"; else bad "$label leaked rows to tenant B"; fi
}
check_empty "$(curl -s "${BH[@]}" "$API/api/v1/projects")" "project list"
check_empty "$(curl -s "${BH[@]}" "$API/api/v1/automation")" "automation list"
check_empty "$(curl -s "${BH[@]}" "$API/api/v1/publishing/jobs")" "publishing list"
# Tenant B has its own account by this point, so assert the specific foreign id is absent rather
# than expecting an empty list.
if curl -s "${BH[@]}" "$API/api/v1/social/accounts" | grep -q "$ACID"; then
  bad "social account list leaked tenant A's account"
else
  ok "social account list excludes tenant A's account"
fi

echo "▶ Cleanup"
for t in "ac_workflow_runs:workflow_id=eq.$WFID" "ac_automation_workflows:id=eq.$WFID" \
         "ac_publishing_jobs:id=eq.$PUBID" "ac_social_accounts:id=in.($ACID,$B_ACID)" \
         "ac_clips:id=eq.$CID" "ac_jobs:id=eq.$JID" "ac_media_sources:id=eq.$SID" \
         "ac_projects:id=eq.$PID"; do
  sql_patch "${t%%:*}" "${t#*:}" '{}' 2>/dev/null
done
for t in "ac_automation_workflows:user_id=eq.$A_UID" "ac_projects:user_id=eq.$A_UID" "ac_social_accounts:user_id=eq.$B_UID" "ac_clips:user_id=eq.$A_UID" "ac_jobs:user_id=eq.$A_UID" "ac_media_sources:user_id=eq.$A_UID"; do
  curl -s -X DELETE "$SUPABASE_URL/rest/v1/${t%%:*}?${t#*:}" -H "apikey: $SUPABASE_SERVICE_ROLE_KEY" \
    -H "Authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY" -H 'Prefer: return=minimal' >/dev/null
done
ok "fixtures removed"

echo
echo "──────────────────────────────"
printf "  %d passed, %d failed\n" "$PASS" "$FAIL"
echo "──────────────────────────────"
[ "$FAIL" -eq 0 ]
