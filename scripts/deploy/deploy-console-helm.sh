#!/usr/bin/env bash
# Deploy the Ontologiql console (dashboard) and gateway (clawql-mcp) together via
# Helm by immutable image digests, wait for both rollouts, verify both live
# Deployment digests and health endpoints, and automatically roll back to the
# previous deployed Helm revision on any failure.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
CHART_DIR="${CHART_DIR:-${ROOT}/manifests/charts/clawql-mcp}"

DEPLOY_ENV="${DEPLOY_ENV:-}"
DASHBOARD_IMAGE_NAME="${DASHBOARD_IMAGE_NAME:-ghcr.io/danielsmithdevelopment/clawql-dashboard}"
DEPLOY_DIGEST="${DEPLOY_DIGEST:-${CONSOLE_DIGEST:-}}"
GATEWAY_IMAGE_NAME="${GATEWAY_IMAGE_NAME:-ghcr.io/danielsmithdevelopment/clawql-mcp}"
GATEWAY_DIGEST="${GATEWAY_DIGEST:-}"
BACKUP_IMAGE_NAME="${BACKUP_IMAGE_NAME:-ghcr.io/danielsmithdevelopment/clawql-backup}"
BACKUP_DIGEST="${BACKUP_DIGEST:-}"
HELM_RELEASE="${HELM_RELEASE:-clawql}"
KUBE_NAMESPACE="${KUBE_NAMESPACE:-clawql}"
DASHBOARD_DEPLOYMENT="${DASHBOARD_DEPLOYMENT:-}"
DASHBOARD_SERVICE="${DASHBOARD_SERVICE:-}"
GATEWAY_DEPLOYMENT="${GATEWAY_DEPLOYMENT:-}"
GATEWAY_SERVICE="${GATEWAY_SERVICE:-}"
CONSOLE_URL="${CONSOLE_URL:-}"
GATEWAY_URL="${GATEWAY_URL:-}"
ROLLOUT_TIMEOUT="${ROLLOUT_TIMEOUT:-5m}"
HEALTH_RETRY_ATTEMPTS="${HEALTH_RETRY_ATTEMPTS:-12}"
HEALTH_RETRY_SLEEP_SEC="${HEALTH_RETRY_SLEEP_SEC:-5}"
PORT_FORWARD_PORT="${PORT_FORWARD_PORT:-13040}"
GATEWAY_PORT_FORWARD_PORT="${GATEWAY_PORT_FORWARD_PORT:-18080}"
PORT_FORWARD_SLEEP_SEC="${PORT_FORWARD_SLEEP_SEC:-2}"

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "::error::Required command not found: $1" >&2
    exit 1
  fi
}

require_cmd helm
require_cmd kubectl
require_cmd curl
require_cmd python3
require_cmd base64

if [[ "${DEPLOY_ENV}" != "staging" && "${DEPLOY_ENV}" != "production" ]]; then
  echo "::error::DEPLOY_ENV must be 'staging' or 'production' (got '${DEPLOY_ENV}')" >&2
  exit 1
fi

if [[ ! "${DEPLOY_DIGEST}" =~ ^sha256:[0-9a-f]{64}$ ]]; then
  echo "::error::DEPLOY_DIGEST must match ^sha256:[0-9a-f]{64}$" >&2
  exit 1
fi

if [[ ! "${GATEWAY_DIGEST}" =~ ^sha256:[0-9a-f]{64}$ ]]; then
  echo "::error::GATEWAY_DIGEST must match ^sha256:[0-9a-f]{64}$" >&2
  exit 1
fi

if [[ -n "${BACKUP_DIGEST}" && ! "${BACKUP_DIGEST}" =~ ^sha256:[0-9a-f]{64}$ ]]; then
  echo "::error::BACKUP_DIGEST must match ^sha256:[0-9a-f]{64}$" >&2
  exit 1
fi

if [[ ! "${BACKUP_IMAGE_NAME}" =~ ^[a-z0-9./_-]+$ ]]; then
  echo "::error::BACKUP_IMAGE_NAME contains invalid characters" >&2
  exit 1
fi

if [[ ! "${DASHBOARD_IMAGE_NAME}" =~ ^[a-z0-9./_-]+$ ]]; then
  echo "::error::DASHBOARD_IMAGE_NAME contains invalid characters" >&2
  exit 1
fi

if [[ ! "${GATEWAY_IMAGE_NAME}" =~ ^[a-z0-9./_-]+$ ]]; then
  echo "::error::GATEWAY_IMAGE_NAME contains invalid characters" >&2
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

if [[ ! "${ROLLOUT_TIMEOUT}" =~ ^[0-9]+[smh]$ ]]; then
  echo "::error::ROLLOUT_TIMEOUT must match ^[0-9]+[smh]$ (got '${ROLLOUT_TIMEOUT}')" >&2
  exit 1
fi

if [[ ! "${HEALTH_RETRY_ATTEMPTS}" =~ ^[1-9][0-9]*$ ]]; then
  echo "::error::HEALTH_RETRY_ATTEMPTS must be a positive integer" >&2
  exit 1
fi

if [[ ! "${HEALTH_RETRY_SLEEP_SEC}" =~ ^[0-9]+$ ]]; then
  echo "::error::HEALTH_RETRY_SLEEP_SEC must be a non-negative integer" >&2
  exit 1
fi

if [[ ! "${PORT_FORWARD_PORT}" =~ ^[1-9][0-9]*$ ]]; then
  echo "::error::PORT_FORWARD_PORT must be a positive integer" >&2
  exit 1
fi

if [[ ! "${GATEWAY_PORT_FORWARD_PORT}" =~ ^[1-9][0-9]*$ ]]; then
  echo "::error::GATEWAY_PORT_FORWARD_PORT must be a positive integer" >&2
  exit 1
fi

if [[ ! "${PORT_FORWARD_SLEEP_SEC}" =~ ^[0-9]+$ ]]; then
  echo "::error::PORT_FORWARD_SLEEP_SEC must be a non-negative integer" >&2
  exit 1
fi

if [[ -n "${CONSOLE_URL}" && ! "${CONSOLE_URL}" =~ ^https?://[^[:space:]]+$ ]]; then
  echo "::error::CONSOLE_URL must start with http:// or https:// without whitespace" >&2
  exit 1
fi

if [[ -n "${GATEWAY_URL}" && ! "${GATEWAY_URL}" =~ ^https?://[^[:space:]]+$ ]]; then
  echo "::error::GATEWAY_URL must start with http:// or https:// without whitespace" >&2
  exit 1
fi

if [[ -z "${KUBECONFIG_B64:-}" ]]; then
  echo "::error::KUBECONFIG_B64 secret is not configured in the '${DEPLOY_ENV}' GitHub environment" >&2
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

KUBECONFIG_FILE="${TMP_DIR}/kubeconfig"
printf '%s' "${KUBECONFIG_B64}" | base64 -d >"${KUBECONFIG_FILE}"
chmod 600 "${KUBECONFIG_FILE}"
export KUBECONFIG="${KUBECONFIG_FILE}"

EXPECTED_CONSOLE_IMAGE="${DASHBOARD_IMAGE_NAME}@${DEPLOY_DIGEST}"
EXPECTED_GATEWAY_IMAGE="${GATEWAY_IMAGE_NAME}@${GATEWAY_DIGEST}"

PREV_REVISION=""
if helm status "${HELM_RELEASE}" -n "${KUBE_NAMESPACE}" >/dev/null 2>&1; then
  PREV_REVISION="$(
    helm history "${HELM_RELEASE}" -n "${KUBE_NAMESPACE}" --max 20 -o json | python3 -c '
import json, sys
rows = json.load(sys.stdin)
deployed = [r["revision"] for r in rows if r.get("status") == "deployed"]
print(deployed[-1] if deployed else "")
'
  )"
fi

echo "Target environment: ${DEPLOY_ENV}"
echo "Helm release: ${HELM_RELEASE} (namespace: ${KUBE_NAMESPACE})"
echo "Target console image: ${EXPECTED_CONSOLE_IMAGE}"
echo "Target gateway image: ${EXPECTED_GATEWAY_IMAGE}"
echo "Previous deployed revision: ${PREV_REVISION:-none}"

rollback_release() {
  local reason="$1"
  echo "::error::${DEPLOY_ENV} deploy failed (${reason})" >&2
  if [[ "${PREV_REVISION}" =~ ^[0-9]+$ ]]; then
    echo "Rolling back Helm release ${HELM_RELEASE} in ${KUBE_NAMESPACE} to revision ${PREV_REVISION}..." >&2
    if helm rollback "${HELM_RELEASE}" "${PREV_REVISION}" -n "${KUBE_NAMESPACE}" --wait --timeout "${ROLLOUT_TIMEOUT}"; then
      if [[ -n "${DASHBOARD_DEPLOYMENT}" ]]; then
        kubectl rollout status "deployment/${DASHBOARD_DEPLOYMENT}" -n "${KUBE_NAMESPACE}" --timeout="${ROLLOUT_TIMEOUT}" || true
      fi
      if [[ -n "${GATEWAY_DEPLOYMENT}" ]]; then
        kubectl rollout status "deployment/${GATEWAY_DEPLOYMENT}" -n "${KUBE_NAMESPACE}" --timeout="${ROLLOUT_TIMEOUT}" || true
      fi
      echo "Rollback to revision ${PREV_REVISION} completed." >&2
    else
      echo "::error::Automatic rollback to revision ${PREV_REVISION} failed; inspect cluster immediately." >&2
    fi
  else
    echo "::error::No previous deployed Helm revision exists for ${HELM_RELEASE} in ${KUBE_NAMESPACE}; cannot roll back automatically." >&2
  fi
}

ENV_VALUES_FILE=""
if [[ -n "${HELM_VALUES_B64:-}" ]]; then
  ENV_VALUES_FILE="${TMP_DIR}/values-env.yaml"
  printf '%s' "${HELM_VALUES_B64}" | base64 -d >"${ENV_VALUES_FILE}"
  chmod 600 "${ENV_VALUES_FILE}"
elif [[ -n "${HELM_VALUES_YAML:-}" ]]; then
  ENV_VALUES_FILE="${TMP_DIR}/values-env.yaml"
  printf '%s\n' "${HELM_VALUES_YAML}" >"${ENV_VALUES_FILE}"
  chmod 600 "${ENV_VALUES_FILE}"
fi

BASE_VALUES_FILE="${CHART_DIR}/values-managed-${DEPLOY_ENV}.yaml"
if [[ ! -f "${BASE_VALUES_FILE}" ]]; then
  echo "::error::Missing base Helm values file for ${DEPLOY_ENV}: ${BASE_VALUES_FILE}" >&2
  exit 1
fi

HELM_ARGS=()
if [[ -n "${ENV_VALUES_FILE}" ]]; then
  HELM_ARGS=(
    upgrade --install "${HELM_RELEASE}" "${CHART_DIR}"
    --namespace "${KUBE_NAMESPACE}"
    --create-namespace
    -f "${BASE_VALUES_FILE}"
    -f "${ENV_VALUES_FILE}"
  )
elif [[ -n "${PREV_REVISION}" ]]; then
  HELM_ARGS=(
    upgrade "${HELM_RELEASE}" "${CHART_DIR}"
    --namespace "${KUBE_NAMESPACE}"
    --reuse-values
  )
else
  echo "::error::No existing Helm release '${HELM_RELEASE}' in '${KUBE_NAMESPACE}' and neither HELM_VALUES_YAML nor HELM_VALUES_B64 is set." >&2
  exit 1
fi

# Without a digest the backup CronJob falls back to an image tag that no workflow publishes,
# so scheduled backups would silently stop. Helm resolves the value so the merge matches the upgrade.
backups_enabled() {
  local probe_chart="${TMP_DIR}/backups-probe"
  local -a probe_values
  if [[ -n "${ENV_VALUES_FILE}" ]]; then
    probe_values=(-f "${CHART_DIR}/values.yaml" -f "${BASE_VALUES_FILE}" -f "${ENV_VALUES_FILE}")
  else
    helm get values "${HELM_RELEASE}" -n "${KUBE_NAMESPACE}" --all -o yaml >"${TMP_DIR}/values-release.yaml" || return 1
    probe_values=(-f "${TMP_DIR}/values-release.yaml")
  fi
  mkdir -p "${probe_chart}/templates"
  printf 'apiVersion: v2\nname: backups-probe\nversion: 0.0.0\n' >"${probe_chart}/Chart.yaml"
  printf '%s\n' 'backupsEnabled: {{ if (.Values.backups | default dict).enabled }}true{{ else }}false{{ end }}' \
    >"${probe_chart}/templates/probe.yaml"
  helm template backups-probe "${probe_chart}" "${probe_values[@]}" | sed -n 's/^backupsEnabled: //p'
}

if [[ -z "${BACKUP_DIGEST}" ]]; then
  BACKUPS_ENABLED="$(backups_enabled)" || BACKUPS_ENABLED=""
  case "${BACKUPS_ENABLED}" in
    false) ;;
    true)
      echo "::error::Backups are enabled in the ${DEPLOY_ENV} Helm values, but no backup image digest was given. Nothing was deployed to ${DEPLOY_ENV}. Run the workflow again with backup_image_digest=sha256:... from the same release as the console and gateway digests." >&2
      exit 1
      ;;
    *)
      echo "::error::Could not tell whether backups are enabled in the ${DEPLOY_ENV} Helm values, and no backup image digest was given. Nothing was deployed to ${DEPLOY_ENV}." >&2
      exit 1
      ;;
  esac
fi

HELM_ARGS+=(
  --set-string "dashboard.image.repository=${DASHBOARD_IMAGE_NAME}"
  --set-string "dashboard.image.digest=${DEPLOY_DIGEST}"
  --set-string "image.repository=${GATEWAY_IMAGE_NAME}"
  --set-string "image.digest=${GATEWAY_DIGEST}"
  --set "dashboard.enabled=true"
  --set "dashboard.allowSync=false"
  --wait
  --timeout "${ROLLOUT_TIMEOUT}"
)
if [[ -n "${BACKUP_DIGEST}" ]]; then
  HELM_ARGS+=(
    --set-string "backups.image.repository=${BACKUP_IMAGE_NAME}"
    --set-string "backups.image.digest=${BACKUP_DIGEST}"
  )
fi

if ! helm "${HELM_ARGS[@]}"; then
  rollback_release "helm upgrade failed"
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
  rollback_release "could not locate dashboard Deployment for release ${HELM_RELEASE}"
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
  rollback_release "could not locate gateway Deployment for release ${HELM_RELEASE}"
  exit 1
fi

if ! kubectl rollout status "deployment/${DASHBOARD_DEPLOYMENT}" -n "${KUBE_NAMESPACE}" --timeout="${ROLLOUT_TIMEOUT}"; then
  rollback_release "kubectl rollout status failed for console deployment/${DASHBOARD_DEPLOYMENT}"
  exit 1
fi

if ! kubectl rollout status "deployment/${GATEWAY_DEPLOYMENT}" -n "${KUBE_NAMESPACE}" --timeout="${ROLLOUT_TIMEOUT}"; then
  rollback_release "kubectl rollout status failed for gateway deployment/${GATEWAY_DEPLOYMENT}"
  exit 1
fi

ACTUAL_CONSOLE_IMAGE="$(
  kubectl get deployment "${DASHBOARD_DEPLOYMENT}" -n "${KUBE_NAMESPACE}" \
    -o jsonpath='{.spec.template.spec.containers[?(@.name=="dashboard")].image}'
)"
if [[ "${ACTUAL_CONSOLE_IMAGE}" != "${EXPECTED_CONSOLE_IMAGE}" ]]; then
  rollback_release "deployed console image mismatch: expected '${EXPECTED_CONSOLE_IMAGE}', got '${ACTUAL_CONSOLE_IMAGE}'"
  exit 1
fi
echo "Verified console Deployment ${DASHBOARD_DEPLOYMENT} image: ${ACTUAL_CONSOLE_IMAGE}"

ACTUAL_GATEWAY_IMAGE="$(
  kubectl get deployment "${GATEWAY_DEPLOYMENT}" -n "${KUBE_NAMESPACE}" \
    -o jsonpath='{.spec.template.spec.containers[0].image}'
)"
if [[ "${ACTUAL_GATEWAY_IMAGE}" != "${EXPECTED_GATEWAY_IMAGE}" ]]; then
  rollback_release "deployed gateway image mismatch: expected '${EXPECTED_GATEWAY_IMAGE}', got '${ACTUAL_GATEWAY_IMAGE}'"
  exit 1
fi
echo "Verified gateway Deployment ${GATEWAY_DEPLOYMENT} image: ${ACTUAL_GATEWAY_IMAGE}"

PROBE_BASE_URL="${CONSOLE_URL%/}"
if [[ -z "${PROBE_BASE_URL}" ]]; then
  if [[ -z "${DASHBOARD_SERVICE}" ]]; then
    DASHBOARD_SERVICE="$(
      kubectl get service -n "${KUBE_NAMESPACE}" \
        -l "app.kubernetes.io/instance=${HELM_RELEASE},app.kubernetes.io/component=dashboard" \
        -o jsonpath='{.items[0].metadata.name}'
    )"
  fi
  if [[ -z "${DASHBOARD_SERVICE}" ]]; then
    rollback_release "CONSOLE_URL is unset and could not locate dashboard Service"
    exit 1
  fi
  kubectl port-forward -n "${KUBE_NAMESPACE}" "svc/${DASHBOARD_SERVICE}" "${PORT_FORWARD_PORT}:3040" \
    >"${TMP_DIR}/console-port-forward.log" 2>&1 &
  CONSOLE_PF_PID=$!
  PROBE_BASE_URL="http://127.0.0.1:${PORT_FORWARD_PORT}"
  if (( PORT_FORWARD_SLEEP_SEC > 0 )); then
    sleep "${PORT_FORWARD_SLEEP_SEC}"
  fi
fi

GATEWAY_PROBE_BASE_URL="${GATEWAY_URL%/}"
if [[ -z "${GATEWAY_PROBE_BASE_URL}" ]]; then
  if [[ -z "${GATEWAY_SERVICE}" ]]; then
    GATEWAY_SERVICE="$(
      kubectl get service -n "${KUBE_NAMESPACE}" \
        -l "app.kubernetes.io/name=clawql-mcp,app.kubernetes.io/instance=${HELM_RELEASE},!app.kubernetes.io/component" \
        -o jsonpath='{.items[0].metadata.name}'
    )"
  fi
  if [[ -z "${GATEWAY_SERVICE}" ]]; then
    rollback_release "GATEWAY_URL is unset and could not locate gateway Service"
    exit 1
  fi
  kubectl port-forward -n "${KUBE_NAMESPACE}" "svc/${GATEWAY_SERVICE}" "${GATEWAY_PORT_FORWARD_PORT}:http" \
    >"${TMP_DIR}/gateway-port-forward.log" 2>&1 &
  GATEWAY_PF_PID=$!
  GATEWAY_PROBE_BASE_URL="http://127.0.0.1:${GATEWAY_PORT_FORWARD_PORT}"
  if (( PORT_FORWARD_SLEEP_SEC > 0 )); then
    sleep "${PORT_FORWARD_SLEEP_SEC}"
  fi
fi

check_health_once() {
  local health_body="${TMP_DIR}/health.json"
  local status_body="${TMP_DIR}/status.json"
  local e2e_body="${TMP_DIR}/e2e.txt"
  local gateway_body="${TMP_DIR}/gateway-healthz.json"
  local health_code status_code e2e_code gateway_code

  health_code="$(curl -sS --max-time 10 -o "${health_body}" -w '%{http_code}' "${PROBE_BASE_URL}/api/healthz" || echo "000")"
  if [[ "${health_code}" != "200" ]]; then
    echo "Health check: GET /api/healthz returned HTTP ${health_code}" >&2
    return 1
  fi

  # Self-hosted diagnostics name server folders and run kubectl; hosted must not serve them.
  local closed_path closed_code
  for closed_path in /api/k8s/health /api/runtime/dashboard; do
    closed_code="$(curl -sS --max-time 10 -o /dev/null -w '%{http_code}' "${PROBE_BASE_URL}${closed_path}" || echo "000")"
    if [[ "${closed_code}" != "404" ]]; then
      echo "Health check: expected GET ${closed_path} to return 404 on a managed console, got HTTP ${closed_code}" >&2
      return 1
    fi
  done

  # 403 means Kubernetes secret sync is off. 401 would mean it is on and waiting for a token.
  closed_code="$(curl -sS --max-time 10 -o /dev/null -w '%{http_code}' "${PROBE_BASE_URL}/api/k8s/secret-env" || echo "000")"
  if [[ "${closed_code}" != "403" ]]; then
    echo "Health check: expected GET /api/k8s/secret-env to return 403 (sync disabled) on a managed console, got HTTP ${closed_code}" >&2
    return 1
  fi

  status_code="$(curl -sS --max-time 10 -o "${status_body}" -w '%{http_code}' "${PROBE_BASE_URL}/api/status" || echo "000")"
  if [[ "${status_code}" != "200" ]]; then
    echo "Health check: GET /api/status returned HTTP ${status_code}" >&2
    return 1
  fi
  if ! python3 - "${status_body}" <<'PY'
import json, sys
data = json.load(open(sys.argv[1], encoding="utf-8"))
if data.get("console") is not True or data.get("ok") is not True:
    print(f"Expected /api/status console=true and ok=true, got {data!r}", file=sys.stderr)
    sys.exit(1)
PY
  then
    return 1
  fi

  local e2e_path
  for e2e_path in /api/e2e/control /api/e2e/reset /api/e2e/scenario /api/e2e/audit; do
    e2e_code="$(curl -sS --max-time 10 -o "${e2e_body}" -w '%{http_code}' "${PROBE_BASE_URL}${e2e_path}" || echo "000")"
    if [[ "${e2e_code}" != "404" ]]; then
      echo "Health check: expected GET ${e2e_path} to return 404, got HTTP ${e2e_code}" >&2
      return 1
    fi
  done

  gateway_code="$(curl -sS --max-time 10 -o "${gateway_body}" -w '%{http_code}' "${GATEWAY_PROBE_BASE_URL}/healthz" || echo "000")"
  if [[ "${gateway_code}" != "200" ]]; then
    echo "Health check: GET ${GATEWAY_PROBE_BASE_URL}/healthz returned HTTP ${gateway_code}" >&2
    return 1
  fi
  if ! python3 - "${gateway_body}" <<'PY'
import json, sys
data = json.load(open(sys.argv[1], encoding="utf-8"))
if data.get("status") != "ok":
    print(f"Expected gateway /healthz status='ok', got {data!r}", file=sys.stderr)
    sys.exit(1)
PY
  then
    return 1
  fi

  return 0
}

health_ok=0
for attempt in $(seq 1 "${HEALTH_RETRY_ATTEMPTS}"); do
  echo "Health check attempt ${attempt}/${HEALTH_RETRY_ATTEMPTS} against console ${PROBE_BASE_URL} and gateway ${GATEWAY_PROBE_BASE_URL}..."
  if check_health_once; then
    health_ok=1
    break
  fi
  if (( attempt < HEALTH_RETRY_ATTEMPTS )) && (( HEALTH_RETRY_SLEEP_SEC > 0 )); then
    sleep "${HEALTH_RETRY_SLEEP_SEC}"
  fi
done

if [[ "${health_ok}" != "1" ]]; then
  rollback_release "post-deploy health checks failed against console ${PROBE_BASE_URL} / gateway ${GATEWAY_PROBE_BASE_URL}"
  exit 1
fi

echo "OK: ${DEPLOY_ENV} deploy verified (console=${EXPECTED_CONSOLE_IMAGE}, gateway=${EXPECTED_GATEWAY_IMAGE})"

if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
  {
    echo "### Console + gateway deploy (${DEPLOY_ENV})"
    echo ""
    echo "- **Console image:** \`${EXPECTED_CONSOLE_IMAGE}\`"
    echo "- **Gateway image:** \`${EXPECTED_GATEWAY_IMAGE}\`"
    echo "- **Release:** \`${HELM_RELEASE}\` in namespace \`${KUBE_NAMESPACE}\`"
    echo "- **Base values:** \`$(basename "${BASE_VALUES_FILE}")\`"
    echo "- **Deployments:** \`${DASHBOARD_DEPLOYMENT}\`, \`${GATEWAY_DEPLOYMENT}\`"
    echo "- **Health checks:** console \`/api/healthz\` (200), \`/api/k8s/health\` and \`/api/runtime/dashboard\` (404), \`/api/k8s/secret-env\` (403, sync disabled), \`/api/status\` (200, \`console: true\`, \`ok: true\`), \`/api/e2e/{control,reset,scenario,audit}\` (404); gateway \`/healthz\` (200, \`status: ok\`)"
  } >>"${GITHUB_STEP_SUMMARY}"
fi
