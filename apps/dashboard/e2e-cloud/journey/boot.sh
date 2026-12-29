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
export CLAWQL_JOURNEY_SUPABASE_URL="${CLAWQL_JOURNEY_SUPABASE_URL:-http://127.0.0.1:29999}"
export CLAWQL_JOURNEY_CONTAINER_SUPABASE_URL="${CLAWQL_JOURNEY_CONTAINER_SUPABASE_URL:-http://supabase-auth:9999}"
export CLAWQL_JOURNEY_CONSOLE_IMAGE="${CLAWQL_JOURNEY_CONSOLE_IMAGE:-clawql-dashboard:journey}"
export CLAWQL_JOURNEY_GATEWAY_IMAGE="${CLAWQL_JOURNEY_GATEWAY_IMAGE:-clawql-mcp:journey}"
export CLAWQL_JOURNEY_RUNNER_IMAGE="${CLAWQL_JOURNEY_RUNNER_IMAGE:-clawql-runner:journey}"
export CLAWQL_JOURNEY_FAKE_LOG_DIR="${CLAWQL_JOURNEY_FAKE_LOG_DIR:-${JOURNEY}/results/fakes}"
export CLAWQL_RATE_LIMIT_HMAC_SECRET="${CLAWQL_RATE_LIMIT_HMAC_SECRET:-9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c5b4a39281706f5e4d3c2b1a0}"
mkdir -p "${CLAWQL_JOURNEY_FAKE_LOG_DIR}" "${JOURNEY}/compose/tls"

# Mint ephemeral local HS256 JWT credentials for the journey GoTrue container at runtime
# so no static tokens are ever committed to the repository.
AUTH_ENV_FILE="${JOURNEY}/results/.supabase-auth.env"
if [[ -z "${GOTRUE_JWT_SECRET:-}" || -z "${NEXT_PUBLIC_SUPABASE_ANON_KEY:-}" || -z "${CLAWQL_SUPABASE_SERVICE_ROLE_KEY:-}" ]]; then
  if [[ -f "${AUTH_ENV_FILE}" ]]; then
    # shellcheck disable=SC1090
    source "${AUTH_ENV_FILE}"
  fi
fi
if [[ -z "${GOTRUE_JWT_SECRET:-}" || -z "${NEXT_PUBLIC_SUPABASE_ANON_KEY:-}" || -z "${CLAWQL_SUPABASE_SERVICE_ROLE_KEY:-}" ]]; then
  # shellcheck disable=SC2016
  node --input-type=module -e '
    import { createHmac, randomBytes } from "node:crypto";
    import { writeFileSync } from "node:fs";
    const secret = randomBytes(32).toString("hex");
    const now = Math.floor(Date.now() / 1000);
    const exp = now + 86400 * 7;
    const sign = (role) => {
      const h = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
      const p = Buffer.from(JSON.stringify({ role, iss: "supabase", iat: now, exp })).toString("base64url");
      const s = createHmac("sha256", secret).update(`${h}.${p}`).digest("base64url");
      return `${h}.${p}.${s}`;
    };
    const out = [
      `GOTRUE_JWT_SECRET=${secret}`,
      `NEXT_PUBLIC_SUPABASE_ANON_KEY=${sign("anon")}`,
      `CLAWQL_SUPABASE_SERVICE_ROLE_KEY=${sign("service_role")}`,
    ].join("\n") + "\n";
    writeFileSync(process.argv[1], out, { mode: 0o600 });
  ' "${AUTH_ENV_FILE}"
  # shellcheck disable=SC1090
  source "${AUTH_ENV_FILE}"
fi
export GOTRUE_JWT_SECRET NEXT_PUBLIC_SUPABASE_ANON_KEY CLAWQL_SUPABASE_SERVICE_ROLE_KEY

if [[ ! -f "${JOURNEY}/compose/tls/cert.pem" || ! -f "${JOURNEY}/compose/tls/key.pem" ]] \
  || ! openssl x509 -in "${JOURNEY}/compose/tls/cert.pem" -noout -text 2>/dev/null | grep -q 'DNS:github.journey.local'; then
  openssl req -x509 -newkey rsa:2048 -sha256 -days 2 -nodes \
    -keyout "${JOURNEY}/compose/tls/key.pem" \
    -out "${JOURNEY}/compose/tls/cert.pem" \
    -subj "/CN=console-tls" \
    -addext "subjectAltName=DNS:console-tls,DNS:console-tls-ha,DNS:github.journey.local,DNS:localhost"
fi

if [[ "${CLAWQL_JOURNEY_SKIP_BUILD:-}" != "1" ]]; then
  # Build from a clean export of the commit, not the working tree, so the label is always true.
  BUILD_COMMIT="$(git -C "${ROOT}" rev-parse HEAD)"
  BUILD_CONTEXT="$(mktemp -d)"
  trap 'rm -rf "${BUILD_CONTEXT}"' EXIT
  git -C "${ROOT}" archive "${BUILD_COMMIT}" | tar -x -C "${BUILD_CONTEXT}"
  build_image() {
    docker build --label "org.opencontainers.image.revision=${BUILD_COMMIT}" "$@" "${BUILD_CONTEXT}"
  }
  echo "building journey images from ${BUILD_COMMIT}"
  build_image -f "${BUILD_CONTEXT}/apps/dashboard/Dockerfile" -t "${CLAWQL_JOURNEY_CONSOLE_IMAGE}"
  build_image -f "${BUILD_CONTEXT}/docker/Dockerfile" --target runtime -t "${CLAWQL_JOURNEY_GATEWAY_IMAGE}"
  build_image -f "${BUILD_CONTEXT}/apps/dashboard/e2e-cloud/journey/compose/Dockerfile.runner" -t "${CLAWQL_JOURNEY_RUNNER_IMAGE}"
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
  if ! grep -q '^DOCLING_BASE_URL=' "${AUTH_ENV_FILE}" 2>/dev/null; then
    printf 'DOCLING_BASE_URL=%s\n' "${DOCLING_BASE_URL}" >> "${AUTH_ENV_FILE}"
  fi
  "${COMPOSE[@]}" --profile docling up -d docling
fi

"${COMPOSE[@]}" up -d gotrue supabase-auth

echo "waiting for local Supabase Auth ${CLAWQL_JOURNEY_SUPABASE_URL}/auth/v1/health"
auth_ready=0
for _ in $(seq 1 45); do
  code="$(curl -s -o /dev/null -w '%{http_code}' "${CLAWQL_JOURNEY_SUPABASE_URL}/auth/v1/health" || true)"
  if [[ "${code}" == "200" ]]; then
    auth_ready=1
    break
  fi
  sleep 1
done
if [[ "${auth_ready}" != "1" ]]; then
  echo "local Supabase Auth (GoTrue) did not become ready" >&2
  docker logs clawql-journey-gotrue >&2 || true
  docker logs clawql-journey-supabase-auth >&2 || true
  exit 1
fi

# Initialize the shared journey-home volume with production UID 1000:1000 ownership
# and non-world-writable permissions (both console and gateway run as UID 1000).
docker run --rm -u 0 \
  -v clawql-launch-journey_journey-home:/data/clawql \
  node:22-alpine sh -c 'mkdir -p /data/clawql/orgs && chown -R 1000:1000 /data/clawql && chmod 0750 /data/clawql /data/clawql/orgs'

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
