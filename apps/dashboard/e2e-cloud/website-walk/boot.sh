#!/usr/bin/env bash
# Start the production images for the website walk. Reuses the launch journey's stack.
set -euo pipefail

WALK="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "${WALK}/../../../.." && pwd)"
JOURNEY="${WALK}/../journey"
AUTH_ENV="${JOURNEY}/results/.supabase-auth.env"
WALK_ENV="${WALK}/results/.walk.env"

export CLAWQL_JOURNEY_CONSOLE_IMAGE="${CLAWQL_JOURNEY_CONSOLE_IMAGE:-clawql-dashboard:journey}"
export CLAWQL_JOURNEY_GATEWAY_IMAGE="${CLAWQL_JOURNEY_GATEWAY_IMAGE:-clawql-mcp:journey}"
if [[ "${CLAWQL_JOURNEY_SKIP_BUILD:-}" != "1" ]]; then
  docker build -f "${ROOT}/apps/dashboard/Dockerfile" -t "${CLAWQL_JOURNEY_CONSOLE_IMAGE}" "${ROOT}"
  docker build -f "${ROOT}/docker/Dockerfile" --target runtime -t "${CLAWQL_JOURNEY_GATEWAY_IMAGE}" "${ROOT}"
fi

# The walk has no paired computer, so the journey's runner image is not built.
CLAWQL_JOURNEY_SKIP_BUILD=1 CLAWQL_JOURNEY_DOCLING=1 bash "${JOURNEY}/boot.sh"

if [[ ! -f "${WALK_ENV}" ]]; then
  (umask 077 && printf 'CLAWQL_WALK_PROVISION_TOKEN=%s\n' "$(openssl rand -hex 32)" >"${WALK_ENV}")
fi

COMPOSE=(docker compose --env-file "${AUTH_ENV}" --env-file "${WALK_ENV}"
  -f "${JOURNEY}/compose/docker-compose.yml" -f "${WALK}/compose/docker-compose.walk.yml" --profile docling)
"${COMPOSE[@]}" up -d --wait --wait-timeout 180 gotrue supabase-auth model docling gateway console

wait_for() {
  for _ in $(seq 1 90); do
    if [[ "$(curl -s -o /dev/null -w '%{http_code}' "$2" || true)" == "$3" ]]; then return 0; fi
    sleep 2
  done
  echo "$1 did not become ready" >&2
  "${COMPOSE[@]}" logs --tail 60 "$1" >&2 || true
  exit 1
}
wait_for supabase-auth http://127.0.0.1:29999/auth/v1/health 200
wait_for gateway http://127.0.0.1:28080/payments/checkout/options 401
wait_for console http://127.0.0.1:23040/login 200

echo "website-walk-boot-ok"
