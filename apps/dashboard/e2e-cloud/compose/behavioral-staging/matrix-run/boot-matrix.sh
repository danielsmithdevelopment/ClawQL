#!/usr/bin/env bash
# Boot the throwaway behavioral stack for an on-demand matrix run.
# Does not run on pull-request CI. Leaves processes running.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
STAGING="$(cd "$HERE/.." && pwd)"
ROOT="${CLAWQL_REPO_ROOT:-$(cd "$HERE/../../../../../.." && pwd)}"
RUNTIME="${CLAWQL_BEHAVIORAL_RUNTIME:-$ROOT/.behavioral-staging-runtime}"
EVIDENCE="${CLAWQL_BEHAVIORAL_EVIDENCE:-$ROOT/.behavioral-staging-evidence}"
COMPOSE="$STAGING/docker-compose.yml"

mkdir -p "$RUNTIME/clawql-home/Memory" "$RUNTIME/clawql-home/orgs/org-a" "$RUNTIME/clawql-home/orgs/org-b" "$EVIDENCE" "$RUNTIME/logs"
if [[ ! -f "$RUNTIME/conn.key" ]]; then
  openssl rand -hex 32 > "$RUNTIME/conn.key"
  chmod 600 "$RUNTIME/conn.key"
fi

echo "== compose infra =="
docker compose -f "$COMPOSE" up -d postgres nats vault
for _ in $(seq 1 60); do
  pg_ok=0; nats_ok=0; vault_ok=0
  docker exec clawql-staging-postgres pg_isready -U clawql_owner -d clawql_staging >/dev/null 2>&1 && pg_ok=1 || true
  curl -fsS http://127.0.0.1:18422/healthz >/dev/null 2>&1 && nats_ok=1 || true
  curl -fsS http://127.0.0.1:18200/v1/sys/health >/dev/null 2>&1 && vault_ok=1 || true
  if [[ "$pg_ok" == 1 && "$nats_ok" == 1 && "$vault_ok" == 1 ]]; then
    break
  fi
  sleep 2
done
docker exec clawql-staging-postgres pg_isready -U clawql_owner -d clawql_staging >/dev/null
curl -fsS http://127.0.0.1:18422/healthz >/dev/null
curl -fsS http://127.0.0.1:18200/v1/sys/health >/dev/null

echo "== seed =="
bash "$STAGING/scripts/seed-postgres.sh"
bash "$STAGING/scripts/seed-vault.sh"
CLAWQL_STAGING_EVIDENCE_DIR="$EVIDENCE" node "$STAGING/scripts/seed-orgs.mjs"

start_bg() {
  local name="$1"
  shift
  if [[ -f "$RUNTIME/$name.pid" ]] && kill -0 "$(cat "$RUNTIME/$name.pid")" 2>/dev/null; then
    echo "$name already running"
    return
  fi
  nohup "$@" >> "$RUNTIME/logs/$name.log" 2>&1 &
  echo $! > "$RUNTIME/$name.pid"
  echo "started $name pid $(cat "$RUNTIME/$name.pid")"
}

echo "== mocks =="
start_bg idp node "$STAGING/sim/idp-stub.mjs"
start_bg supabase-stub node "$HERE/supabase-stub.mjs"
start_bg stripe node "$STAGING/sim/stripe-mock.mjs"
start_bg oauth node "$STAGING/sim/oauth-mock.mjs"
start_bg provider node "$STAGING/sim/provider-mock.mjs"
start_bg inference-mock node "$STAGING/sim/inference-mock.mjs"
start_bg gateway-front node "$STAGING/sim/gateway-front.mjs"
start_bg oncall node "$HERE/oncall-sink.mjs"
VAULT_ADDR=http://127.0.0.1:18200 \
VAULT_TOKEN=behavioral-staging-root \
STRIPE_SECRET_KEY=sk_test_throwaway \
STRIPE_API_BASE=http://127.0.0.1:12111 \
STRIPE_WEBHOOK_SECRET=whsec_throwaway \
CLAWQL_CREDITS_ENABLED=1 \
CLAWQL_HOME="$RUNTIME/clawql-home" \
CLAWQL_PAYMENTS_PORT=18086 \
  start_bg payments node "$STAGING/sim/payments-cpc.mjs"

echo "== build console and packages if needed =="
if [[ ! -f "$ROOT/apps/dashboard/.next/standalone/apps/dashboard/server.js" ]]; then
  (cd "$ROOT" && npm run build -w clawql-dashboard)
fi
if [[ ! -f "$ROOT/packages/clawql-inference/dist/index.js" ]]; then
  (cd "$ROOT" && npm run build -w clawql-inference)
fi
if [[ ! -f "$ROOT/dist/server.js" && ! -f "$ROOT/bin/clawql-mcp-http.mjs" ]]; then
  (cd "$ROOT" && npm run build)
fi

echo "== inference, console, gateway =="
set -a
# shellcheck disable=SC1091
source "$HERE/inference.env"
set +a
export CLAWQL_HOME="$RUNTIME/clawql-home"
start_bg inference node "$ROOT/packages/clawql-inference/bin/clawql-inference.mjs"
start_bg console bash "$HERE/start-console.sh"
start_bg gateway bash "$HERE/start-gateway.sh"

echo "boot-matrix ready"
echo "console http://127.0.0.1:13040"
echo "gateway http://127.0.0.1:18080"
echo "evidence $EVIDENCE"
echo "runtime $RUNTIME"
