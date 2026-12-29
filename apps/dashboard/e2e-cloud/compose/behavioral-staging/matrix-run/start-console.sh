#!/usr/bin/env bash
set -euo pipefail
ROOT="${CLAWQL_REPO_ROOT:-$(cd "$(dirname "$0")/../../../../../.." && pwd)}"
MATRIX_DIR="$(cd "$(dirname "$0")" && pwd)"
RUNTIME_DIR="${CLAWQL_BEHAVIORAL_RUNTIME:-$ROOT/.behavioral-staging-runtime}"
HOME_DIR="${CLAWQL_HOME:-$RUNTIME_DIR/clawql-home}"
mkdir -p "$HOME_DIR/Memory" "$HOME_DIR/orgs/org-a" "$HOME_DIR/orgs/org-b"
KEY="$(cat "$RUNTIME_DIR/conn.key")"
STANDALONE="$ROOT/apps/dashboard/.next/standalone/apps/dashboard"
# Standalone needs static + public next to server.js
mkdir -p "$STANDALONE/.next"
if [ ! -d "$STANDALONE/.next/static" ]; then
  cp -a "$ROOT/apps/dashboard/.next/static" "$STANDALONE/.next/static"
fi
if [ -d "$ROOT/apps/dashboard/public" ] && [ ! -d "$STANDALONE/public" ]; then
  cp -a "$ROOT/apps/dashboard/public" "$STANDALONE/public"
fi
export NODE_ENV=production
export PORT=13040
export HOSTNAME=127.0.0.1
export CLAWQL_HOME="$HOME_DIR"
export CLAWQL_ERASURE_TOMBSTONES_PATH="${CLAWQL_ERASURE_TOMBSTONES_PATH:-$RUNTIME_DIR/erasure-tombstones.json}"
export CLAWQL_OBSIDIAN_VAULT_PATH="$HOME_DIR"
export CLAWQL_CONSOLE_SURFACE=managed
export NEXT_PUBLIC_CLAWQL_CONSOLE_SURFACE=managed
export CLAWQL_MANAGED_DATA_SOURCE=live
export CLAWQL_MANAGED_MULTI_TENANT=1
export CLAWQL_CREDITS_ENABLED=1
export CLAWQL_TEAM_INVITE_TTL_MS="${CLAWQL_TEAM_INVITE_TTL_MS:-60000}"
export CLAWQL_CONSOLE_ORIGIN=http://localhost:13040
export CLAWQL_PASSKEY_RP_ID=localhost
export CLAWQL_RATE_LIMIT_HMAC_SECRET="${CLAWQL_RATE_LIMIT_HMAC_SECRET:-b8e7d6c5a4f39281706e5d4c3b2a1908b8e7d6c5a4f39281706e5d4c3b2a1908}"
export CLAWQL_PUBLIC_GATEWAY_URL=http://127.0.0.1:18080
export NEXT_PUBLIC_CLAWQL_GATEWAY_URL=http://127.0.0.1:18080
export CLAWQL_MANAGED_GATEWAY_URL=http://127.0.0.1:18082
export CLAWQL_CLIENT_IP_SOURCE=none
export CLAWQL_SUPABASE_URL=http://127.0.0.1:54321
export CLAWQL_SUPABASE_ANON_KEY=staging-anon
export CLAWQL_SUPABASE_SERVICE_ROLE_KEY=staging-service-role
export CLAWQL_SUPABASE_JWT_SECRET=staging-jwt-secret-throwaway
export CLAWQL_SUPABASE_JWT_ISSUER=http://127.0.0.1:54321/auth/v1
export CLAWQL_PASSKEY_RECOVERY_HOLD_MS="${CLAWQL_PASSKEY_RECOVERY_HOLD_MS:-15000}"
export CLAWQL_SUPPORT_RECOVERY_TOKEN="${CLAWQL_SUPPORT_RECOVERY_TOKEN:-staging-support-recovery}"
export CLAWQL_ONCALL_WEBHOOK_URL="${CLAWQL_ONCALL_WEBHOOK_URL:-http://127.0.0.1:18087/oncall}"
export NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:54321
export NEXT_PUBLIC_SUPABASE_ANON_KEY=staging-anon
export CLAWQL_CONNECTION_SECRETS_KEY="$KEY"
export CLAWQL_WORM_ENABLED=1
export CLAWQL_WORM_POSTGRES_URL=postgresql://clawql_worm_app:clawql_worm_app_pw@127.0.0.1:15432/clawql_staging
export CLAWQL_PENDING_DATABASE_URL=postgresql://clawql_pending_app:clawql_pending_app_pw@127.0.0.1:15432/clawql_staging
export CLAWQL_PENDING_STORE=postgres
export VAULT_ADDR=http://127.0.0.1:18200
export VAULT_TOKEN=behavioral-staging-root
export NATS_URL=nats://127.0.0.1:15422
export CLAWQL_NATS_ALLOW_INSECURE=1
export STRIPE_SECRET_KEY=sk_test_throwaway
# The production console refuses STRIPE_API_BASE. The preload is the network stand-in.
export NODE_OPTIONS="--require $MATRIX_DIR/stripe-mock-preload.cjs"
export CLAWQL_STRIPE_CUSTOMER_ID=cus_test_org_a
export STRIPE_WEBHOOK_SECRET=whsec_throwaway
export CLAWQL_OAUTH_SLACK_CLIENT_ID=staging-slack
export CLAWQL_OAUTH_SLACK_CLIENT_SECRET=staging-slack-secret
export CLAWQL_OAUTH_SLACK_AUTH_URL=http://127.0.0.1:18084/authorize
export CLAWQL_OAUTH_SLACK_TOKEN_URL=http://127.0.0.1:18084/token
export CLAWQL_OAUTH_GOOGLE_CLIENT_ID=staging-google
export CLAWQL_OAUTH_GOOGLE_CLIENT_SECRET=staging-google-secret
export CLAWQL_OAUTH_GOOGLE_AUTH_URL=http://127.0.0.1:18084/authorize
export CLAWQL_OAUTH_GOOGLE_TOKEN_URL=http://127.0.0.1:18084/token
export DOCLING_BASE_URL=http://127.0.0.1:18190
export CLAWQL_PRICE_FILE="$MATRIX_DIR/stripe-prices.staging.json"
export NEXT_TELEMETRY_DISABLED=1
unset CLAWQL_E2E_HARNESS || true
unset CLAWQL_MANAGED_AUTH_MOCK || true
cd "$STANDALONE"
exec node server.js
