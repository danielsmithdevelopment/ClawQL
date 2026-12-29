#!/usr/bin/env bash
# T30b staging smoke & security gate executed after staging deploy and before
# production promotion approval.
#
# Verifies on the live cluster:
#   1. Console and gateway Deployments run the exact verified sha256 digests.
#   2. Neither Deployment sets CLAWQL_E2E_HARNESS, CLAWQL_MANAGED_AUTH_MOCK,
#      CLAWQL_DESKTOP_MANAGED_FIXTURE, or CLAWQL_NATS_ALLOW_INSECURE, and the
#      console enforces CLAWQL_MANAGED_MULTI_TENANT=1 and sync disabled.
#   3. Console GET /, GET /api/healthz (200), GET /api/k8s/health and
#      /api/runtime/dashboard (404), GET /api/k8s/secret-env (403, sync disabled),
#      GET /api/status (200, console=true, ok=true),
#      GET /api/e2e/{control,reset,scenario,audit} (all 404), and
#      unauthenticated POST /api/managed/agent-chat (401).
#   4. Gateway GET /healthz (200, status=ok) and POST /mcp reachable (<500).
#   5. Optional T41 legacy-host check when CHECK_LEGACY_HOST=1.
set -euo pipefail

DEPLOY_ENV="${DEPLOY_ENV:-staging}"
DASHBOARD_IMAGE_NAME="${DASHBOARD_IMAGE_NAME:-ghcr.io/danielsmithdevelopment/clawql-dashboard}"
DEPLOY_DIGEST="${DEPLOY_DIGEST:-${CONSOLE_DIGEST:-}}"
GATEWAY_IMAGE_NAME="${GATEWAY_IMAGE_NAME:-ghcr.io/danielsmithdevelopment/clawql-mcp}"
GATEWAY_DIGEST="${GATEWAY_DIGEST:-}"
HELM_RELEASE="${HELM_RELEASE:-clawql}"
KUBE_NAMESPACE="${KUBE_NAMESPACE:-clawql}"
DASHBOARD_DEPLOYMENT="${DASHBOARD_DEPLOYMENT:-}"
DASHBOARD_SERVICE="${DASHBOARD_SERVICE:-}"
GATEWAY_DEPLOYMENT="${GATEWAY_DEPLOYMENT:-}"
GATEWAY_SERVICE="${GATEWAY_SERVICE:-}"
CONSOLE_URL="${CONSOLE_URL:-}"
GATEWAY_URL="${GATEWAY_URL:-}"
PORT_FORWARD_PORT="${PORT_FORWARD_PORT:-13041}"
GATEWAY_PORT_FORWARD_PORT="${GATEWAY_PORT_FORWARD_PORT:-18081}"
PORT_FORWARD_SLEEP_SEC="${PORT_FORWARD_SLEEP_SEC:-2}"
CHECK_LEGACY_HOST="${CHECK_LEGACY_HOST:-0}"
LEGACY_CLOUD_HOST="${LEGACY_CLOUD_HOST:-cloud.clawql.com}"
EXPECTED_CLOUD_ORIGIN="${EXPECTED_CLOUD_ORIGIN:-https://cloud.ontologiql.com}"

for cmd in kubectl curl python3 base64; do
  if ! command -v "${cmd}" >/dev/null 2>&1; then
    echo "::error::Required command not found: ${cmd}" >&2
    exit 1
  fi
done

if [[ ! "${DEPLOY_DIGEST}" =~ ^sha256:[0-9a-f]{64}$ ]]; then
  echo "::error::DEPLOY_DIGEST must match ^sha256:[0-9a-f]{64}$" >&2
  exit 1
fi

if [[ ! "${GATEWAY_DIGEST}" =~ ^sha256:[0-9a-f]{64}$ ]]; then
  echo "::error::GATEWAY_DIGEST must match ^sha256:[0-9a-f]{64}$" >&2
  exit 1
fi

if [[ ! "${HELM_RELEASE}" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?$ ]]; then
  echo "::error::HELM_RELEASE must be a valid DNS label" >&2
  exit 1
fi

if [[ ! "${KUBE_NAMESPACE}" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?$ ]]; then
  echo "::error::KUBE_NAMESPACE must be a valid DNS label" >&2
  exit 1
fi

if [[ ! "${PORT_FORWARD_PORT}" =~ ^[1-9][0-9]*$ || ! "${GATEWAY_PORT_FORWARD_PORT}" =~ ^[1-9][0-9]*$ ]]; then
  echo "::error::Port-forward ports must be positive integers" >&2
  exit 1
fi

if [[ ! "${PORT_FORWARD_SLEEP_SEC}" =~ ^[0-9]+$ ]]; then
  echo "::error::PORT_FORWARD_SLEEP_SEC must be a non-negative integer" >&2
  exit 1
fi

TMP_DIR="$(mktemp -d)"
CONSOLE_PF_PID=""
GATEWAY_PF_PID=""
cleanup() {
  if [[ -n "${CONSOLE_PF_PID}" ]]; then
    kill "${CONSOLE_PF_PID}" >/dev/null 2>&1 || true
    wait "${CONSOLE_PF_PID}" >/dev/null 2>&1 || true
  fi
  if [[ -n "${GATEWAY_PF_PID}" ]]; then
    kill "${GATEWAY_PF_PID}" >/dev/null 2>&1 || true
    wait "${GATEWAY_PF_PID}" >/dev/null 2>&1 || true
  fi
  rm -rf "${TMP_DIR}"
}
trap cleanup EXIT

if [[ -n "${KUBECONFIG_B64:-}" ]]; then
  KUBECONFIG_FILE="${TMP_DIR}/kubeconfig"
  printf '%s' "${KUBECONFIG_B64}" | base64 -d >"${KUBECONFIG_FILE}"
  chmod 600 "${KUBECONFIG_FILE}"
  export KUBECONFIG="${KUBECONFIG_FILE}"
elif [[ -z "${KUBECONFIG:-}" ]]; then
  echo "::error::Either KUBECONFIG_B64 or KUBECONFIG must be set" >&2
  exit 1
fi

if [[ -z "${DASHBOARD_DEPLOYMENT}" ]]; then
  DASHBOARD_DEPLOYMENT="$(
    kubectl get deployment -n "${KUBE_NAMESPACE}" \
      -l "app.kubernetes.io/instance=${HELM_RELEASE},app.kubernetes.io/component=dashboard" \
      -o jsonpath='{.items[0].metadata.name}'
  )"
fi
if [[ -z "${DASHBOARD_DEPLOYMENT}" ]]; then
  echo "::error::Could not locate dashboard Deployment for release ${HELM_RELEASE} in ${KUBE_NAMESPACE}" >&2
  exit 1
fi

if [[ -z "${GATEWAY_DEPLOYMENT}" ]]; then
  GATEWAY_DEPLOYMENT="$(
    kubectl get deployment -n "${KUBE_NAMESPACE}" \
      -l "app.kubernetes.io/name=clawql-mcp,app.kubernetes.io/instance=${HELM_RELEASE},!app.kubernetes.io/component" \
      -o jsonpath='{.items[0].metadata.name}'
  )"
fi
if [[ -z "${GATEWAY_DEPLOYMENT}" ]]; then
  echo "::error::Could not locate gateway Deployment for release ${HELM_RELEASE} in ${KUBE_NAMESPACE}" >&2
  exit 1
fi

EXPECTED_CONSOLE_IMAGE="${DASHBOARD_IMAGE_NAME}@${DEPLOY_DIGEST}"
EXPECTED_GATEWAY_IMAGE="${GATEWAY_IMAGE_NAME}@${GATEWAY_DIGEST}"

CONSOLE_DEP_JSON="${TMP_DIR}/console-deployment.json"
GATEWAY_DEP_JSON="${TMP_DIR}/gateway-deployment.json"
kubectl get deployment "${DASHBOARD_DEPLOYMENT}" -n "${KUBE_NAMESPACE}" -o json >"${CONSOLE_DEP_JSON}"
kubectl get deployment "${GATEWAY_DEPLOYMENT}" -n "${KUBE_NAMESPACE}" -o json >"${GATEWAY_DEP_JSON}"

python3 - "${CONSOLE_DEP_JSON}" "${GATEWAY_DEP_JSON}" "${EXPECTED_CONSOLE_IMAGE}" "${EXPECTED_GATEWAY_IMAGE}" <<'PY'
import json, sys

console_doc = json.load(open(sys.argv[1], encoding="utf-8"))
gateway_doc = json.load(open(sys.argv[2], encoding="utf-8"))
expected_console = sys.argv[3]
expected_gateway = sys.argv[4]

forbidden_envs = {
    "CLAWQL_E2E_HARNESS",
    "CLAWQL_MANAGED_AUTH_MOCK",
    "CLAWQL_DESKTOP_MANAGED_FIXTURE",
    "CLAWQL_NATS_ALLOW_INSECURE",
}

def inspect_workload(label, doc, expected_image, container_name=None):
    containers = ((doc.get("spec") or {}).get("template") or {}).get("spec", {}).get("containers") or []
    target = None
    if container_name:
        for c in containers:
            if c.get("name") == container_name:
                target = c
                break
    if target is None and containers:
        target = containers[0]
    if target is None:
        raise SystemExit(f"{label} Deployment has no containers")
    actual_image = target.get("image", "")
    if actual_image != expected_image:
        raise SystemExit(f"{label} image mismatch: expected {expected_image!r}, got {actual_image!r}")
    env_map = {}
    for c in containers:
        for item in c.get("env") or []:
            name = item.get("name")
            if not name:
                continue
            env_map[name] = item.get("value", "")
            if name in forbidden_envs:
                val = str(item.get("value", "")).strip().lower()
                if val not in ("", "0", "false", "no", "off") or "valueFrom" in item:
                    raise SystemExit(f"{label} Deployment has forbidden env {name}={val!r}")
    return env_map

console_env = inspect_workload("console", console_doc, expected_console, "dashboard")
inspect_workload("gateway", gateway_doc, expected_gateway)

if console_env.get("CLAWQL_MANAGED_MULTI_TENANT") != "1":
    raise SystemExit("console Deployment missing CLAWQL_MANAGED_MULTI_TENANT=1")
if console_env.get("CLAWQL_DASHBOARD_ALLOW_K8S_SYNC") != "0":
    raise SystemExit("console Deployment missing CLAWQL_DASHBOARD_ALLOW_K8S_SYNC=0")

print(f"OK: live Deployment digests and security env verified ({expected_console}, {expected_gateway})")
PY

PROBE_CONSOLE_URL="${CONSOLE_URL%/}"
if [[ -z "${PROBE_CONSOLE_URL}" ]]; then
  if [[ -z "${DASHBOARD_SERVICE}" ]]; then
    DASHBOARD_SERVICE="$(
      kubectl get service -n "${KUBE_NAMESPACE}" \
        -l "app.kubernetes.io/instance=${HELM_RELEASE},app.kubernetes.io/component=dashboard" \
        -o jsonpath='{.items[0].metadata.name}'
    )"
  fi
  if [[ -z "${DASHBOARD_SERVICE}" ]]; then
    echo "::error::CONSOLE_URL is unset and could not locate dashboard Service" >&2
    exit 1
  fi
  kubectl port-forward -n "${KUBE_NAMESPACE}" "svc/${DASHBOARD_SERVICE}" "${PORT_FORWARD_PORT}:3040" \
    >"${TMP_DIR}/console-pf.log" 2>&1 &
  CONSOLE_PF_PID=$!
  PROBE_CONSOLE_URL="http://127.0.0.1:${PORT_FORWARD_PORT}"
  if (( PORT_FORWARD_SLEEP_SEC > 0 )); then
    sleep "${PORT_FORWARD_SLEEP_SEC}"
  fi
fi

PROBE_GATEWAY_URL="${GATEWAY_URL%/}"
if [[ -z "${PROBE_GATEWAY_URL}" ]]; then
  if [[ -z "${GATEWAY_SERVICE}" ]]; then
    GATEWAY_SERVICE="$(
      kubectl get service -n "${KUBE_NAMESPACE}" \
        -l "app.kubernetes.io/name=clawql-mcp,app.kubernetes.io/instance=${HELM_RELEASE},!app.kubernetes.io/component" \
        -o jsonpath='{.items[0].metadata.name}'
    )"
  fi
  if [[ -z "${GATEWAY_SERVICE}" ]]; then
    echo "::error::GATEWAY_URL is unset and could not locate gateway Service" >&2
    exit 1
  fi
  kubectl port-forward -n "${KUBE_NAMESPACE}" "svc/${GATEWAY_SERVICE}" "${GATEWAY_PORT_FORWARD_PORT}:http" \
    >"${TMP_DIR}/gateway-pf.log" 2>&1 &
  GATEWAY_PF_PID=$!
  PROBE_GATEWAY_URL="http://127.0.0.1:${GATEWAY_PORT_FORWARD_PORT}"
  if (( PORT_FORWARD_SLEEP_SEC > 0 )); then
    sleep "${PORT_FORWARD_SLEEP_SEC}"
  fi
fi

# 1. Home page reachable (<500)
home_code="$(curl -sS --max-time 10 -o /dev/null -w '%{http_code}' "${PROBE_CONSOLE_URL}/" || echo "000")"
if [[ ! "${home_code}" =~ ^[234][0-9]{2}$ ]]; then
  echo "::error::Console GET / returned HTTP ${home_code}" >&2
  exit 1
fi
echo "OK: console GET / -> HTTP ${home_code}"

# 2. Console liveness is up, self-hosted diagnostics are closed, Kubernetes secret sync is off
expect_console_code() {
  local path="$1" expected="$2" code
  code="$(curl -sS --max-time 10 -o /dev/null -w '%{http_code}' "${PROBE_CONSOLE_URL}${path}" || echo "000")"
  if [[ "${code}" != "${expected}" ]]; then
    echo "::error::Expected console GET ${path} to return ${expected}, got HTTP ${code}" >&2
    exit 1
  fi
  echo "OK: console GET ${path} -> ${expected}"
}
expect_console_code /api/healthz 200
expect_console_code /api/k8s/health 404
expect_console_code /api/runtime/dashboard 404
expect_console_code /api/k8s/secret-env 403

# 3. Console /api/status -> 200 with console: true, ok: true
status_body="${TMP_DIR}/status.json"
status_code="$(curl -sS --max-time 10 -o "${status_body}" -w '%{http_code}' "${PROBE_CONSOLE_URL}/api/status" || echo "000")"
if [[ "${status_code}" != "200" ]]; then
  echo "::error::Console GET /api/status returned HTTP ${status_code}" >&2
  exit 1
fi
python3 - "${status_body}" <<'PY'
import json, sys
data = json.load(open(sys.argv[1], encoding="utf-8"))
if data.get("console") is not True or data.get("ok") is not True:
    raise SystemExit(f"Expected console=true and ok=true, got {data!r}")
PY
echo "OK: console GET /api/status -> 200 (console=true, ok=true)"

# 4. All /api/e2e/* paths must return 404 (harness compiled out)
for path in /api/e2e/control /api/e2e/reset /api/e2e/scenario /api/e2e/audit; do
  code="$(curl -sS --max-time 10 -o /dev/null -w '%{http_code}' "${PROBE_CONSOLE_URL}${path}" || echo "000")"
  if [[ "${code}" != "404" ]]; then
    echo "::error::Expected GET ${path} to return 404 on production image, got HTTP ${code}" >&2
    exit 1
  fi
done
echo "OK: /api/e2e/{control,reset,scenario,audit} all returned 404"

# 5. Unauthenticated mutating managed endpoint must fail closed with 401/403
chat_code="$(curl -sS --max-time 10 -o /dev/null -w '%{http_code}' -X POST \
  -H 'content-type: application/json' \
  -d '{"prompt":"unauthenticated smoke check"}' \
  "${PROBE_CONSOLE_URL}/api/managed/agent-chat" || echo "000")"
if [[ "${chat_code}" != "401" && "${chat_code}" != "403" ]]; then
  echo "::error::Expected unauthenticated POST /api/managed/agent-chat to return 401 or 403, got HTTP ${chat_code}" >&2
  exit 1
fi
echo "OK: unauthenticated POST /api/managed/agent-chat refused (HTTP ${chat_code})"

# 6. Gateway /healthz -> 200 with status: ok
gw_body="${TMP_DIR}/gw-healthz.json"
gw_code="$(curl -sS --max-time 10 -o "${gw_body}" -w '%{http_code}' "${PROBE_GATEWAY_URL}/healthz" || echo "000")"
if [[ "${gw_code}" != "200" ]]; then
  echo "::error::Gateway GET /healthz returned HTTP ${gw_code}" >&2
  exit 1
fi
python3 - "${gw_body}" <<'PY'
import json, sys
data = json.load(open(sys.argv[1], encoding="utf-8"))
if data.get("status") != "ok":
    raise SystemExit(f"Expected gateway /healthz status='ok', got {data!r}")
PY
echo "OK: gateway GET /healthz -> 200 (status=ok)"

# 7. Gateway /mcp reachable (<500)
mcp_code="$(curl -sS --max-time 10 -o /dev/null -w '%{http_code}' -X POST \
  -H 'content-type: application/json' \
  -d '{}' \
  "${PROBE_GATEWAY_URL}/mcp" || echo "000")"
if [[ ! "${mcp_code}" =~ ^[234][0-9]{2}$ ]]; then
  echo "::error::Gateway POST /mcp returned HTTP ${mcp_code}" >&2
  exit 1
fi
echo "OK: gateway POST /mcp -> HTTP ${mcp_code}"

# 8. Optional T41 legacy-host behavior check (308 on pages, 410 on /api/* and /mcp)
if [[ "${CHECK_LEGACY_HOST}" == "1" ]]; then
  hdr_page="${TMP_DIR}/legacy-page.hdr"
  page_code="$(curl -sS --max-time 10 -D "${hdr_page}" -o /dev/null -w '%{http_code}' \
    -H "Host: ${LEGACY_CLOUD_HOST}" "${PROBE_CONSOLE_URL}/login" || echo "000")"
  if [[ "${page_code}" != "308" ]] || ! grep -qiE "^location:[[:space:]]*${EXPECTED_CLOUD_ORIGIN}/login" "${hdr_page}"; then
    echo "::error::Expected Host: ${LEGACY_CLOUD_HOST} GET /login -> 308 ${EXPECTED_CLOUD_ORIGIN}/login, got HTTP ${page_code}" >&2
    exit 1
  fi
  for api_path in /api/managed/status /mcp; do
    hdr_api="${TMP_DIR}/legacy-api.hdr"
    api_code="$(curl -sS --max-time 10 -D "${hdr_api}" -o /dev/null -w '%{http_code}' \
      -H "Host: ${LEGACY_CLOUD_HOST}" "${PROBE_CONSOLE_URL}${api_path}" || echo "000")"
    if [[ "${api_code}" != "410" ]]; then
      echo "::error::Expected Host: ${LEGACY_CLOUD_HOST} GET ${api_path} -> 410 Gone, got HTTP ${api_code}" >&2
      exit 1
    fi
    if grep -qi '^location:' "${hdr_api}"; then
      echo "::error::Legacy ${api_path} returned Location redirect header (must never redirect API/MCP)" >&2
      exit 1
    fi
  done
  echo "OK: T41 legacy host ${LEGACY_CLOUD_HOST} (308 on pages, 410 without redirect on /api/* and /mcp)"
fi

echo "OK: ${DEPLOY_ENV} smoke gate passed"

if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
  {
    echo "### Staging smoke & security gate (${DEPLOY_ENV})"
    echo ""
    echo "- **Console digest verified:** \`${EXPECTED_CONSOLE_IMAGE}\`"
    echo "- **Gateway digest verified:** \`${EXPECTED_GATEWAY_IMAGE}\`"
    echo "- **Forbidden flags absent:** \`CLAWQL_E2E_HARNESS\`, \`CLAWQL_MANAGED_AUTH_MOCK\`, \`CLAWQL_DESKTOP_MANAGED_FIXTURE\`, \`CLAWQL_NATS_ALLOW_INSECURE\`"
    echo "- **Checks passed:** \`/\`, \`/api/healthz\`, \`/api/k8s/health\` and \`/api/runtime/dashboard\` (404), \`/api/k8s/secret-env\` (403), \`/api/status\`, \`/api/e2e/{control,reset,scenario,audit}\` (404), unauthenticated \`/api/managed/agent-chat\` (${chat_code}), gateway \`/healthz\` and \`/mcp\`"
  } >>"${GITHUB_STEP_SUMMARY}"
fi
