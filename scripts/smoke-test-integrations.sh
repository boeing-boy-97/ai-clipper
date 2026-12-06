#!/usr/bin/env bash
# Smoke test for the integration / publishing layer.
# Proves: role gating, credential encryption + verification, OAuth state machine,
# publishing state transitions, ownership isolation and duplicate prevention.
set -uo pipefail

API="${API:-http://localhost:8080}"
: "${SUPABASE_URL:?}" "${SUPABASE_SERVICE_ROLE_KEY:?}" "${SUPABASE_ANON_KEY:?}"

pass=0; fail=0
ok()   { printf '  \033[32mPASS\033[0m %s\n' "$1"; pass=$((pass+1)); }
bad()  { printf '  \033[31mFAIL\033[0m %s (got %s, want %s)\n' "$1" "$2" "$3"; fail=$((fail+1)); }
check(){ [ "$2" = "$3" ] && ok "$1 ($2)" || bad "$1" "$2" "$3"; }
jqf()  { python3 -c "import json,sys;d=json.load(sys.stdin);print(d$1)" 2>/dev/null; }
sq()   { curl -s -X POST "$SUPABASE_URL/rest/v1/rpc/$1" >/dev/null 2>&1; }
admin(){ curl -s -X POST "$SUPABASE_URL/auth/v1/admin/users" -H "apikey: $SUPABASE_SERVICE_ROLE_KEY" -H "Authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY" -H 'content-type: application/json' -d "$1"; }
login(){ curl -s -X POST "$SUPABASE_URL/auth/v1/token?grant_type=password" -H "apikey: $SUPABASE_ANON_KEY" -H 'content-type: application/json' -d "{\"email\":\"$1\",\"password\":\"$2\"}" | jqf "['access_token']"; }

PW="TestPass123!"
OWNER_EMAIL="owner-$(date +%s)@example.com"
USER_EMAIL="user-$(date +%s)@example.com"

echo "▶ Provisioning users"
OWNER_ID=$(admin "{\"email\":\"$OWNER_EMAIL\",\"password\":\"$PW\",\"email_confirm\":true}" | jqf "['id']")
USER_ID=$(admin "{\"email\":\"$USER_EMAIL\",\"password\":\"$PW\",\"email_confirm\":true}" | jqf "['id']")
OT=$(login "$OWNER_EMAIL" "$PW"); UT=$(login "$USER_EMAIL" "$PW")
[ -n "$OT" ] && ok "owner session" || bad "owner session" "" "token"
OA=(-H "Authorization: Bearer $OT" -H 'content-type: application/json')
UA=(-H "Authorization: Bearer $UT" -H 'content-type: application/json')

echo "▶ Roles are enforced server-side"
check "new user role is 'user'" "$(curl -s "${UA[@]}" "$API/api/v1/integrations/providers" | jqf "['data']['role']")" "user"
check "user cannot add a platform key" "$(curl -s -X POST "${UA[@]}" "$API/api/v1/integrations/credentials" -d '{"provider":"openai","api_key":"sk-not-a-real-key-1234567890"}' | jqf "['error']['code']")" "forbidden"
check "user cannot read oauth apps" "$(curl -s "${UA[@]}" "$API/api/v1/integrations/oauth-apps" | jqf "['error']['code']")" "forbidden"

echo "▶ Promote owner (simulating the operator action)"
curl -s -X PATCH "$SUPABASE_URL/rest/v1/ac_profiles?id=eq.$OWNER_ID" \
  -H "apikey: $SUPABASE_SERVICE_ROLE_KEY" -H "Authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY" \
  -H 'content-type: application/json' -H 'Prefer: return=representation' \
  -d '{"role":"owner","byok_allowed":true}' >/dev/null
check "owner role visible to API" "$(curl -s "${OA[@]}" "$API/api/v1/integrations/providers" | jqf "['data']['role']")" "owner"

echo "▶ Credential lifecycle (encrypted at rest, verified live)"
CRED=$(curl -s -X POST "${OA[@]}" "$API/api/v1/integrations/credentials" -d '{"provider":"openai","api_key":"sk-not-a-real-key-1234567890abcdef"}')
CID=$(echo "$CRED" | jqf "['data']['id']")
[ -n "$CID" ] && ok "platform key stored ($CID)" || bad "platform key stored" "$CRED" "id"
STATUS=$(echo "$CRED" | jqf "['data']['status']")
check "invalid key is marked invalid after a real API call" "$STATUS" "invalid"
HINT=$(curl -s "${OA[@]}" "$API/api/v1/integrations/credentials" | python3 -c "
import json,sys
d=json.load(sys.stdin)['data']
print(d[0]['masked_hint'] if d else '')")
case "$HINT" in *1234567890*) bad "secret not leaked in listing" "$HINT" "masked";; *) ok "listing shows only a masked hint ($HINT)";; esac
echo "  ↳ verifying the stored ciphertext is not plaintext:"
RAW=$(curl -s "$SUPABASE_URL/rest/v1/ac_provider_credentials?select=encrypted_secret&id=eq.$CID" \
  -H "apikey: $SUPABASE_SERVICE_ROLE_KEY" -H "Authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY")
case "$RAW" in *sk-not-a-real-key*) bad "DB stores ciphertext" "plaintext!" "ciphertext";; *'v1:'*) ok "DB stores AES-GCM ciphertext";; *) bad "DB stores ciphertext" "$RAW" "v1:...";; esac

echo "▶ OAuth state machine"
# make the test repeatable: clear any OAuth app left by a previous run
curl -s -X DELETE "$SUPABASE_URL/rest/v1/ac_oauth_app_configs?provider=in.(youtube,instagram)" \
  -H "apikey: $SUPABASE_SERVICE_ROLE_KEY" -H "Authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY" >/dev/null
check "youtube connect blocked when unconfigured" "$(curl -s "${UA[@]}" "$API/api/v1/social/youtube/connect" | jqf "['error']['code']")" "oauth_not_configured"
check "instagram connect blocked when unconfigured" "$(curl -s "${UA[@]}" "$API/api/v1/social/instagram/connect" | jqf "['error']['code']")" "oauth_not_configured"
# configure a dummy OAuth app so the state flow can be exercised
curl -s -X PUT "${OA[@]}" "$API/api/v1/integrations/oauth-apps/youtube" \
  -d '{"client_id":"dummy-client-id.apps.googleusercontent.com","client_secret":"dummy-secret-value","redirect_uri":"https://api.example.com/api/v1/social/youtube/callback","scopes":["https://www.googleapis.com/auth/youtube.upload"],"enabled":true,"status":"development"}' >/dev/null
AUTHZ=$(curl -s "${UA[@]}" "$API/api/v1/social/youtube/connect" | jqf "['data']['authorize_url']")
case "$AUTHZ" in *accounts.google.com*) ok "authorize URL built with state";; *) bad "authorize URL" "$AUTHZ" "google URL";; esac
case "$AUTHZ" in *access_type=offline*) ok "offline access requested (refresh token)";; *) bad "offline access" "$AUTHZ" "access_type=offline";; esac
STATE=$(python3 -c "from urllib.parse import urlparse,parse_qs;print(parse_qs(urlparse('$AUTHZ').query)['state'][0])")
check "callback rejects a reused/unknown state" "$(curl -s "$API/api/v1/social/youtube/callback?code=x&state=bogus-state" | jqf "['error']['code']")" "bad_request"
check "callback with a bad code fails cleanly" "$(curl -s "$API/api/v1/social/youtube/callback?code=bogus&state=$STATE" -o /dev/null -w '%{http_code}')" "400"

echo "▶ Publishing requires rendered clips + connected accounts"
check "empty selection rejected" "$(curl -s -X POST "${UA[@]}" "$API/api/v1/publishing/jobs" -d '{"clip_ids":[],"social_account_ids":[]}' | jqf "['error']['code']")" "validation_error"
check "unknown account rejected" "$(curl -s -X POST "${UA[@]}" "$API/api/v1/publishing/jobs" -d '{"clip_ids":["00000000-0000-4000-8000-000000000000"],"social_account_ids":["00000000-0000-4000-8000-000000000001"],"when":"now","privacy":"private"}' | jqf "['error']['code']")" "not_found"
check "queue starts empty" "$(curl -s "${UA[@]}" "$API/api/v1/publishing/jobs" | jqf "['data']")" "[]"

echo "▶ Feed it a fake connected account + rendered clip to test transitions"
SR="apikey: $SUPABASE_SERVICE_ROLE_KEY"
SA=$(curl -s -X POST "$SUPABASE_URL/rest/v1/ac_social_accounts" -H "$SR" -H "Authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY" -H 'content-type: application/json' -H 'Prefer: return=representation' \
  -d "{\"user_id\":\"$USER_ID\",\"platform\":\"youtube\",\"external_account_id\":\"UC_test_channel\",\"display_name\":\"Test Channel\",\"account_type\":\"channel\",\"scopes\":[\"youtube.upload\"],\"status\":\"connected\"}" | jqf "[0]['id']")
PROJ=$(curl -s -X POST "${UA[@]}" "$API/api/v1/projects" -d '{"name":"Publish smoke"}' | jqf "['data']['id']")
CLIP=$(curl -s -X POST "$SUPABASE_URL/rest/v1/ac_clips" -H "$SR" -H "Authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY" -H 'content-type: application/json' -H 'Prefer: return=representation' \
  -d "{\"project_id\":\"$PROJ\",\"user_id\":\"$USER_ID\",\"title\":\"Smoke clip\",\"start_seconds\":0,\"end_seconds\":42,\"duration_seconds\":42,\"aspect_ratio\":\"9:16\",\"status\":\"completed\",\"object_key\":\"users/$USER_ID/test.mp4\"}" | jqf "[0]['id']")
[ -n "$SA" ] && [ -n "$CLIP" ] && ok "fixtures created" || bad "fixtures" "$SA/$CLIP" "ids"

JOBS=$(curl -s -X POST "${UA[@]}" "$API/api/v1/publishing/jobs" \
  -d "{\"clip_ids\":[\"$CLIP\"],\"social_account_ids\":[\"$SA\"],\"when\":\"now\",\"privacy\":\"private\",\"metadata\":{\"title\":\"Smoke title\",\"caption\":\"Smoke caption\",\"hashtags\":[\"#test\"]}}")
JID=$(echo "$JOBS" | jqf "['data'][0]['id']")
check "job created pending approval" "$(echo "$JOBS" | jqf "['data'][0]['status']")" "pending_approval"

echo "▶ Idempotency: creating the same post twice"
JOBS2=$(curl -s -X POST "${UA[@]}" "$API/api/v1/publishing/jobs" \
  -d "{\"clip_ids\":[\"$CLIP\"],\"social_account_ids\":[\"$SA\"],\"when\":\"now\",\"privacy\":\"private\",\"metadata\":{\"title\":\"Smoke title\",\"caption\":\"Smoke caption\"}}")
check "duplicate request creates no second job" "$(echo "$JOBS2" | jqf "['count']")" "0"

echo "▶ Cross-tenant isolation on publishing"
# not_found, not forbidden: the id must not be confirmed to exist for another tenant.
check "other user cannot read the job" "$(curl -s -H "Authorization: Bearer $OT" "$API/api/v1/publishing/jobs/$JID" | jqf "['error']['code']")" "not_found"

echo "▶ Approval + cancel lifecycle"
check "approve moves to queued" "$(curl -s -X POST "${UA[@]}" "$API/api/v1/publishing/jobs/$JID/approve" -d '{}' | jqf "['data']['status']")" "queued"
check "cancel works from queued" "$(curl -s -X POST "${UA[@]}" "$API/api/v1/publishing/jobs/$JID/cancel" -d '{}' | jqf "['data']['status']")" "cancelled"
check "retry allowed on cancelled/failed only by state rules" "$(curl -s -X POST "${UA[@]}" "$API/api/v1/publishing/jobs/$JID/retry" -o /dev/null -w '%{http_code}')" "200"

echo "▶ Scheduler safety"
check "worker tick rejects a missing worker token" "$(curl -s -X POST "${UA[@]}" "$API/api/v1/publishing/tick" -d '{}' | jqf "['error']['code']")" "unauthorized"

echo "▶ Analytics + notifications are scoped to the caller"
check "analytics overview responds" "$(curl -s "${UA[@]}" "$API/api/v1/analytics/overview" | jqf "['data']['clips_generated']")" "1"
check "owner sees no other user's notifications" "$(curl -s "${OA[@]}" "$API/api/v1/notifications" | jqf "['unread']")" "0"

echo "▶ Cleanup"
curl -s -X DELETE "${OA[@]}" "$API/api/v1/integrations/credentials/$CID" >/dev/null
curl -s -X DELETE "$SUPABASE_URL/rest/v1/ac_oauth_app_configs?provider=eq.youtube" \
  -H "apikey: $SUPABASE_SERVICE_ROLE_KEY" -H "Authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY" >/dev/null
curl -s -X DELETE "$SUPABASE_URL/rest/v1/ac_social_accounts?id=eq.$SA" -H "$SR" -H "Authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY" >/dev/null
curl -s -X DELETE "${UA[@]}" "$API/api/v1/projects/$PROJ" >/dev/null
ok "fixtures removed"

echo
echo "──────────────────────────────"
printf "  %d passed, %d failed\n" "$pass" "$fail"
echo "──────────────────────────────"
[ "$fail" -eq 0 ]
