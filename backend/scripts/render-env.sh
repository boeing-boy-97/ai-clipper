#!/usr/bin/env bash
# Prints the environment-variable block for the Render web service (ai-clipper-api).
#
# Usage:
#   bash backend/scripts/render-env.sh <SUPABASE_URL> <SUPABASE_SERVICE_ROLE_KEY> <SUPABASE_ANON_KEY>
#
# The three random secrets (JWT_SECRET, WORKER_TOKEN, CREDENTIAL_ENCRYPTION_KEY)
# are generated fresh on every run. Copy the whole "KEY=value" output and paste
# it into Render -> service -> Environment (one key/value pair per entry),
# then Redeploy. If the worker/publisher services already use their own
# WORKER_TOKEN / CREDENTIAL_ENCRYPTION_KEY, replace the generated values with
# those instead so they match.
set -euo pipefail

if [ "$#" -lt 3 ]; then
  echo "usage: $0 <SUPABASE_URL> <SUPABASE_SERVICE_ROLE_KEY> <SUPABASE_ANON_KEY>" >&2
  exit 1
fi

SUPABASE_URL="$1"
SUPABASE_SERVICE_ROLE_KEY="$2"
SUPABASE_ANON_KEY="$3"

echo "# Paste into Render -> ai-clipper-api service -> Environment, then Redeploy:"
printf 'SUPABASE_URL=%s\n' "$SUPABASE_URL"
printf 'SUPABASE_SERVICE_ROLE_KEY=%s\n' "$SUPABASE_SERVICE_ROLE_KEY"
printf 'SUPABASE_ANON_KEY=%s\n' "$SUPABASE_ANON_KEY"
printf 'JWT_SECRET=%s\n' "$(openssl rand -hex 32)"
printf 'WORKER_TOKEN=%s\n' "$(openssl rand -hex 24)"
printf 'CREDENTIAL_ENCRYPTION_KEY=%s\n' "$(openssl rand -base64 32)"
