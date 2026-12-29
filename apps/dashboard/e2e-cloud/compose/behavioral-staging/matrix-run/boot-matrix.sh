#!/usr/bin/env bash
# Boot the throwaway behavioral stack for an on-demand matrix run.
# Pull-request CI keeps the infra smoke. The full matrix job calls this script
# on the nightly, dispatch, and release-candidate runs. Leaves processes running.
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
  if docker exec clawql-staging-postgres pg_isready -U clawql_owner -d clawql_staging >/dev/null 2>&1; then pg_ok=1; fi
  if curl -fsS http://127.0.0.1:18422/healthz >/dev/null 2>&1; then nats_ok=1; fi
  if curl -fsS http://127.0.0.1:18200/v1/sys/health >/dev/null 2>&1; then vault_ok=1; fi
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

# Vault -dev prints its unseal key once at start. VLT-17 seals and unseals with it.
docker logs clawql-staging-vault 2>&1 | sed -n 's/^Unseal Key: *//p' | tail -n 1 > "$RUNTIME/vault-unseal.key"
chmod 600 "$RUNTIME/vault-unseal.key"
if [[ ! -s "$RUNTIME/vault-unseal.key" ]]; then
  echo "WARNING: no Vault unseal key in the container log; VLT-17 will be blocked" >&2
fi

wait_http() {
  local name="$1"
  local url="$2"
  local code=""
  for _ in $(seq 1 90); do
    code="$(curl -sS -o /dev/null -w '%{http_code}' "$url" || true)"
    if [[ "$code" =~ ^[2345] ]]; then
      echo "$name ready ($code)"
      return 0
    fi
    sleep 2
  done
  echo "ERROR: $name not ready at $url (last $code)" >&2
  return 1
}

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

# The product price file has no paid plans yet, so checkout is closed. This
# throwaway file opens the pro and team plans the billing rows buy.
export CLAWQL_PRICE_FILE="$HERE/stripe-prices.staging.json"

echo "== mocks =="
start_bg idp node "$STAGING/sim/idp-stub.mjs"
start_bg stripe node "$STAGING/sim/stripe-mock.mjs"
start_bg oauth node "$STAGING/sim/oauth-mock.mjs"
start_bg provider node "$STAGING/sim/provider-mock.mjs"
start_bg inference-mock node "$STAGING/sim/inference-mock.mjs"
start_bg gateway-front node "$STAGING/sim/gateway-front.mjs"
start_bg docling node "$STAGING/sim/docling-mock.mjs"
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
  (cd "$ROOT" && npm run build --prefix apps/dashboard)
fi
if [[ ! -f "$ROOT/packages/clawql-inference/dist/index.js" ]]; then
  (cd "$ROOT" && npm run build -w clawql-inference)
fi
if [[ ! -f "$ROOT/dist/server-http.js" ]]; then
  (cd "$ROOT" && npm run build)
fi
if [[ ! -f "$ROOT/apps/www/out/index.html" ]]; then
  (cd "$ROOT/apps/www" && npm ci && npm run build)
fi

echo "== seed product orgs and sign-ins =="
wait_http idp http://127.0.0.1:54321/healthz
wait_http payments http://127.0.0.1:18086/healthz
CLAWQL_BEHAVIORAL_RUNTIME="$RUNTIME" node "$HERE/seed-product.mjs"

echo "== inference, console, gateway =="
set -a
# shellcheck disable=SC1091
source "$HERE/inference.env"
set +a
export CLAWQL_HOME="$RUNTIME/clawql-home"
# The product default is under the working directory, which would outlive this stack.
export CLAWQL_MCP_EVENTS_STORE_PATH="$RUNTIME/mcp-events/subscriptions.json"
start_bg inference node "$ROOT/packages/clawql-inference/bin/clawql-inference.mjs"
start_bg www node "$HERE/www-static.mjs"
start_bg console bash "$HERE/start-console.sh"
start_bg gateway bash "$HERE/start-gateway.sh"

echo "== wait for matrix services =="
wait_http stripe http://127.0.0.1:12111/healthz
wait_http oauth http://127.0.0.1:18084/healthz
wait_http provider http://127.0.0.1:18083/healthz
wait_http inference-mock http://127.0.0.1:18081/healthz
wait_http inference http://127.0.0.1:18085/healthz
wait_http gateway-front http://127.0.0.1:18082/
wait_http docling http://127.0.0.1:18190/health
wait_http oncall http://127.0.0.1:18087/oncall
wait_http www http://127.0.0.1:13001/healthz
wait_http console http://localhost:13040/
wait_http gateway http://127.0.0.1:18080/healthz

echo "boot-matrix ready"
echo "console http://localhost:13040"
echo "gateway http://127.0.0.1:18080"
echo "evidence $EVIDENCE"
echo "runtime $RUNTIME"
