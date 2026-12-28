#!/usr/bin/env bash
# Build production images and boot the launch-journey stack. Never sets the e2e harness.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../../../.." && pwd)"
JOURNEY="$(cd "$(dirname "$0")" && pwd)"
COMPOSE=(docker compose -f "${JOURNEY}/compose/docker-compose.yml")

if [[ "${CLAWQL_E2E_HARNESS:-}" == "1" || "${CLAWQL_MANAGED_AUTH_MOCK:-}" == "1" || "${CLAWQL_DESKTOP_MANAGED_FIXTURE:-}" == "1" ]]; then
  echo "boot.sh refuses harness / mock / fixture flags" >&2
  exit 1
fi

export CLAWQL_JOURNEY_CONSOLE_URL="${CLAWQL_JOURNEY_CONSOLE_URL:-http://127.0.0.1:23040}"
export CLAWQL_JOURNEY_GATEWAY_URL="${CLAWQL_JOURNEY_GATEWAY_URL:-http://127.0.0.1:28080}"
export CLAWQL_JOURNEY_CONSOLE_IMAGE="${CLAWQL_JOURNEY_CONSOLE_IMAGE:-clawql-dashboard:journey}"
export CLAWQL_JOURNEY_GATEWAY_IMAGE="${CLAWQL_JOURNEY_GATEWAY_IMAGE:-clawql-mcp:journey}"
export CLAWQL_JOURNEY_RUNNER_IMAGE="${CLAWQL_JOURNEY_RUNNER_IMAGE:-clawql-runner:journey}"
export CLAWQL_JOURNEY_FAKE_LOG_DIR="${CLAWQL_JOURNEY_FAKE_LOG_DIR:-${JOURNEY}/results/fakes}"
export CLAWQL_RATE_LIMIT_HMAC_SECRET="${CLAWQL_RATE_LIMIT_HMAC_SECRET:-9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c5b4a39281706f5e4d3c2b1a0}"
mkdir -p "${CLAWQL_JOURNEY_FAKE_LOG_DIR}" "${JOURNEY}/compose/tls"

if [[ ! -f "${JOURNEY}/compose/tls/cert.pem" || ! -f "${JOURNEY}/compose/tls/key.pem" ]] \
  || ! openssl x509 -in "${JOURNEY}/compose/tls/cert.pem" -noout -text 2>/dev/null | grep -q 'DNS:console-tls-ha'; then
  openssl req -x509 -newkey rsa:2048 -sha256 -days 2 -nodes \
    -keyout "${JOURNEY}/compose/tls/key.pem" \
    -out "${JOURNEY}/compose/tls/cert.pem" \
    -subj "/CN=console-tls" \
    -addext "subjectAltName=DNS:console-tls,DNS:console-tls-ha,DNS:localhost"
fi

if [[ "${CLAWQL_JOURNEY_SKIP_BUILD:-}" != "1" ]]; then
  docker build -f "${ROOT}/apps/dashboard/Dockerfile" -t "${CLAWQL_JOURNEY_CONSOLE_IMAGE}" "${ROOT}"
  docker build -f "${ROOT}/docker/Dockerfile" --target runtime -t "${CLAWQL_JOURNEY_GATEWAY_IMAGE}" "${ROOT}"
  docker build -f "${JOURNEY}/compose/Dockerfile.runner" -t "${CLAWQL_JOURNEY_RUNNER_IMAGE}" "${ROOT}"
fi

"${COMPOSE[@]}" up -d postgres nats vault model github google push
bash "${JOURNEY}/compose/seed-postgres.sh"

# Bootstrap Postgres JSON state schema (`clawql_state`, `clawql_audit_chain`,
# `clawql_document_jobs`, `clawql_document_staging`, `clawql_erasure_tombstones`,
# `clawql_rate_limits`, `clawql_preview_frames`) using the production image's
# `clawql-core` admin helper so two-console + two-gateway mode (step 20) and
# fail-closed audit injection (step 14) run against the canonical schema.
docker run --rm \
  --network clawql-launch-journey_default \
  -e CLAWQL_STATE_DATABASE_ADMIN_URL="postgresql://clawql_state_admin:clawql_state_admin_pw@postgres:5432/clawql_journey" \
  "${CLAWQL_JOURNEY_CONSOLE_IMAGE}" \
  node --input-type=module -e 'import { bootstrapStateSchemaAsAdmin } from "/packages/clawql-core/dist/index.js"; await bootstrapStateSchemaAsAdmin();'

if [[ "${CLAWQL_JOURNEY_DOCLING:-}" == "1" ]]; then
  export DOCLING_BASE_URL="${DOCLING_BASE_URL:-http://docling:5001}"
  "${COMPOSE[@]}" --profile docling up -d docling
fi

"${COMPOSE[@]}" up -d gateway console console-tls

echo "waiting for gateway ${CLAWQL_JOURNEY_GATEWAY_URL}"
gw_ready=0
for _ in $(seq 1 45); do
  gw_status="$(docker inspect -f '{{.State.Status}}' clawql-journey-gateway 2>/dev/null || true)"
  if [[ "${gw_status}" != "running" ]]; then
    echo "gateway container is ${gw_status:-missing}" >&2
    docker logs clawql-journey-gateway >&2 || true
    exit 1
  fi
  code="$(curl -s -o /dev/null -w '%{http_code}' -X POST "${CLAWQL_JOURNEY_GATEWAY_URL}/mcp" -H 'content-type: application/json' -d '{}' || true)"
  if [[ "${code}" =~ ^[12345] ]]; then
    gw_ready=1
    break
  fi
  sleep 2
done
if [[ "${gw_ready}" != "1" ]]; then
  echo "gateway did not become ready" >&2
  docker logs clawql-journey-gateway >&2 || true
  exit 1
fi

echo "waiting for console ${CLAWQL_JOURNEY_CONSOLE_URL}"
ready=0
for _ in $(seq 1 90); do
  code="$(curl -s -o /dev/null -w '%{http_code}' "${CLAWQL_JOURNEY_CONSOLE_URL}/" || true)"
  if [[ "${code}" =~ ^[2345] ]]; then
    ready=1
    break
  fi
  sleep 2
done
if [[ "${ready}" != "1" ]]; then
  echo "console did not become ready" >&2
  "${COMPOSE[@]}" ps || true
  docker logs clawql-journey-console || true
  exit 1
fi

tls_status="$(docker inspect -f '{{.State.Status}}' clawql-journey-console-tls 2>/dev/null || true)"
if [[ "${tls_status}" != "running" ]]; then
  echo "console TLS proxy is ${tls_status:-missing}" >&2
  docker logs clawql-journey-console-tls >&2 || true
  exit 1
fi

if docker inspect clawql-journey-console --format '{{json .Config.Env}}' | grep -q 'CLAWQL_E2E_HARNESS=1'; then
  echo "console container has CLAWQL_E2E_HARNESS=1" >&2
  exit 1
fi

CLAWQL_CONSOLE_ORIGIN="${CLAWQL_JOURNEY_CONSOLE_URL}" \
  bash "${ROOT}/apps/dashboard/e2e-cloud/compose/behavioral-staging/scripts/assert-e2e-404.sh"

echo "journey-boot-ok"
