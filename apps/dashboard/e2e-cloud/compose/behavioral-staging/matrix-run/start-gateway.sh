#!/usr/bin/env bash
set -euo pipefail
ROOT="${CLAWQL_REPO_ROOT:-$(cd "$(dirname "$0")/../../../../../.." && pwd)}"
RUNTIME_DIR="${CLAWQL_BEHAVIORAL_RUNTIME:-$ROOT/.behavioral-staging-runtime}"
HOME_DIR="${CLAWQL_HOME:-$RUNTIME_DIR/clawql-home}"
KEY="$(cat "$RUNTIME_DIR/conn.key")"
export NODE_ENV=production
export PORT=18080
export MCP_PORT=18080
export MCP_HOST=127.0.0.1
export CLAWQL_HOME="$HOME_DIR"
export CLAWQL_ERASURE_TOMBSTONES_PATH="${CLAWQL_ERASURE_TOMBSTONES_PATH:-$RUNTIME_DIR/erasure-tombstones.json}"
export CLAWQL_OBSIDIAN_VAULT_PATH="$HOME_DIR"
export CLAWQL_MCP_EVENTS_STORE_PATH="$RUNTIME_DIR/mcp-events/subscriptions.json"
export CLAWQL_MANAGED_MULTI_TENANT=1
export CLAWQL_RATE_LIMIT_HMAC_SECRET="${CLAWQL_RATE_LIMIT_HMAC_SECRET:-b8e7d6c5a4f39281706e5d4c3b2a1908b8e7d6c5a4f39281706e5d4c3b2a1908}"
export CLAWQL_CONNECTION_SECRETS_KEY="$KEY"
export CLAWQL_AUTH_MODE=apiKey
export CLAWQL_API_KEY="${CLAWQL_API_KEY:-staging-gateway-root-key}"
export VAULT_ADDR=http://127.0.0.1:18200
export VAULT_TOKEN=behavioral-staging-root
export NATS_URL=nats://127.0.0.1:15422
export CLAWQL_NATS_ALLOW_INSECURE=1
export CLAWQL_WORM_ENABLED=1
export CLAWQL_WORM_POSTGRES_URL=postgresql://clawql_worm_app:clawql_worm_app_pw@127.0.0.1:15432/clawql_staging
export CLAWQL_PENDING_DATABASE_URL=postgresql://clawql_pending_app:clawql_pending_app_pw@127.0.0.1:15432/clawql_staging
export CLAWQL_TIER="${CLAWQL_TIER:-standard}"
export CLAWQL_API_BASE_URL="${CLAWQL_API_BASE_URL:-http://127.0.0.1:18083}"
export CLAWQL_PROVIDER="${CLAWQL_PROVIDER:-default}"
export CLAWQL_MEMORY_INGEST_REQUIRES_APPROVAL="${CLAWQL_MEMORY_INGEST_REQUIRES_APPROVAL:-1}"
export CLAWQL_MCP_EVENTS_ALLOW_LOCALHOST="${CLAWQL_MCP_EVENTS_ALLOW_LOCALHOST:-1}"
export CLAWQL_MCP_TOOL_RATE_LIMIT_PER_MIN="${CLAWQL_MCP_TOOL_RATE_LIMIT_PER_MIN:-40}"
export CLAWQL_CATALOG_SQLITE_REBUILD=1
export CLAWQL_OAUTH_GOOGLE_TOKEN_URL=http://127.0.0.1:18084/token
export CLAWQL_OAUTH_SLACK_TOKEN_URL=http://127.0.0.1:18084/token
export CLAWQL_OAUTH_GOOGLE_CLIENT_ID=staging-google
export CLAWQL_OAUTH_GOOGLE_CLIENT_SECRET=staging-google-secret
export CLAWQL_OAUTH_SLACK_CLIENT_ID=staging-slack
export CLAWQL_OAUTH_SLACK_CLIENT_SECRET=staging-slack-secret
CLAWQL_PRICE_FILE="$(cd "$(dirname "$0")" && pwd)/stripe-prices.staging.json"
export CLAWQL_PRICE_FILE
cd "$ROOT"
exec node bin/clawql-mcp-http.mjs
