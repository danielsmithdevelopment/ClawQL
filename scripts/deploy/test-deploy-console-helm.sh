#!/usr/bin/env bash
# Automated mock-helm/kubectl/HTTP tests for scripts/deploy/deploy-console-helm.sh:
# verifies staging vs production values selection, immutable digest deployment,
# /api/e2e/* 404 checks, and automatic helm rollback on every failure mode.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="${ROOT}/scripts/deploy/deploy-console-helm.sh"

TMP_DIR="$(mktemp -d)"
SERVER_PID=""
cleanup() {
  if [[ -n "${SERVER_PID}" ]]; then
    kill "${SERVER_PID}" >/dev/null 2>&1 || true
    wait "${SERVER_PID}" >/dev/null 2>&1 || true
  fi
  rm -rf "${TMP_DIR}"
}
trap cleanup EXIT

CONSOLE_DIGEST="sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
GATEWAY_DIGEST="sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
BACKUP_DIGEST="sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
KUBECONFIG_B64="$(printf 'apiVersion: v1\nkind: Config\n' | base64 | tr -d '\n')"
ENV_VALUES_B64="$(printf 'dashboard:\n  managed:\n    supabaseUrl: https://staging.supabase.test\n' | base64 | tr -d '\n')"

BACKUPS_ON_VALUES_B64="$(printf 'backups:\n  enabled: true\n' | base64 | tr -d '\n')"

REAL_HELM="$(command -v helm)" || {
  echo "FAIL: helm is required to resolve merged values" >&2
  exit 1
}
export REAL_HELM

MOCK_BIN="${TMP_DIR}/bin"
mkdir -p "${MOCK_BIN}"

cat >"${MOCK_BIN}/helm" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'helm %s\n' "$*" >>"${MOCK_LOG}"
case "${1:-}" in
  status)
    exit 0
    ;;
  history)
    printf '[{"revision":6,"status":"superseded"},{"revision":7,"status":"deployed"}]\n'
    ;;
  upgrade)
    if [[ "${MOCK_HELM_UPGRADE_FAIL:-0}" == "1" ]]; then
      echo "simulated helm upgrade failure" >&2
      exit 1
    fi
    exit 0
    ;;
  template)
    exec "${REAL_HELM}" "$@"
    ;;
  get)
    if [[ "${MOCK_HELM_GET_FAIL:-0}" == "1" ]]; then
      echo "simulated helm get values failure" >&2
      exit 1
    fi
    printf 'backups:\n  enabled: %s\n' "${MOCK_RELEASE_BACKUPS:-false}"
    ;;
  rollback)
    printf 'ROLLBACK:%s\n' "$*" >>"${MOCK_ROLLBACK_LOG}"
    exit 0
    ;;
  *)
    echo "unexpected helm subcommand: $*" >&2
    exit 1
    ;;
esac
EOF
chmod +x "${MOCK_BIN}/helm"

cat >"${MOCK_BIN}/kubectl" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'kubectl %s\n' "$*" >>"${MOCK_LOG}"
case "${1:-}" in
  get)
    if [[ "${2:-}" == "deployment" ]]; then
      if [[ "$*" == *"component=dashboard"* ]]; then
        printf 'clawql-dashboard'
      elif [[ "$*" == *"!app.kubernetes.io/component"* ]]; then
        printf 'clawql-mcp-http'
      elif [[ "${3:-}" == "clawql-dashboard" ]]; then
        printf '%s' "${MOCK_ACTUAL_CONSOLE_IMAGE}"
      elif [[ "${3:-}" == "clawql-mcp-http" ]]; then
        printf '%s' "${MOCK_ACTUAL_GATEWAY_IMAGE}"
      else
        echo "unexpected kubectl get deployment: $*" >&2
        exit 1
      fi
    else
      echo "unexpected kubectl get: $*" >&2
      exit 1
    fi
    ;;
  rollout)
    if [[ "${MOCK_ROLLOUT_FAIL:-0}" == "1" && "$*" == *"clawql-dashboard"* ]]; then
      if [[ ! -s "${MOCK_ROLLBACK_LOG}" ]]; then
        echo "simulated rollout failure" >&2
        exit 1
      fi
    fi
    exit 0
    ;;
  *)
    echo "unexpected kubectl subcommand: $*" >&2
    exit 1
    ;;
esac
EOF
chmod +x "${MOCK_BIN}/kubectl"

STATE_FILE="${TMP_DIR}/http-state.json"
PORT_FILE="${TMP_DIR}/http-port"
cat >"${STATE_FILE}" <<'JSON'
{
  "syncAllowed": false,
  "statusOk": true,
  "e2eControlCode": 404,
  "e2eResetCode": 404,
  "e2eScenarioCode": 404,
  "e2eAuditCode": 404,
  "gatewayCode": 200,
  "gatewayStatus": "ok"
}
JSON

python3 - "${STATE_FILE}" "${PORT_FILE}" <<'PY' &
import http.server, json, socketserver, sys

state_path = sys.argv[1]
port_path = sys.argv[2]

class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        pass
    def do_GET(self):
        cfg = json.load(open(state_path, encoding="utf-8"))
        if self.path == "/api/healthz":
            self.send_response(200)
            self.end_headers()
        elif self.path in ("/api/k8s/health", "/api/runtime/dashboard"):
            self.send_response(cfg.get("diagnosticsCode", 404))
            self.end_headers()
        elif self.path == "/api/k8s/secret-env":
            self.send_response(401 if cfg["syncAllowed"] else 403)
            self.end_headers()
        elif self.path == "/api/status":
            body = json.dumps({"console": True, "ok": cfg["statusOk"]}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(body)
        elif self.path == "/api/e2e/control":
            self.send_response(cfg["e2eControlCode"])
            self.end_headers()
        elif self.path == "/api/e2e/reset":
            self.send_response(cfg["e2eResetCode"])
            self.end_headers()
        elif self.path == "/api/e2e/scenario":
            self.send_response(cfg["e2eScenarioCode"])
            self.end_headers()
        elif self.path == "/api/e2e/audit":
            self.send_response(cfg["e2eAuditCode"])
            self.end_headers()
        elif self.path == "/healthz":
            body = json.dumps({"status": cfg["gatewayStatus"]}).encode()
            self.send_response(cfg["gatewayCode"])
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(body)
        else:
            self.send_response(404)
            self.end_headers()

with socketserver.TCPServer(("127.0.0.1", 0), Handler) as httpd:
    with open(port_path, "w", encoding="utf-8") as f:
        f.write(str(httpd.server_address[1]))
    httpd.serve_forever()
PY
SERVER_PID=$!

for _ in $(seq 1 50); do
  if [[ -s "${PORT_FILE}" ]]; then
    break
  fi
  sleep 0.1
done
PORT="$(cat "${PORT_FILE}")"
BASE_URL="http://127.0.0.1:${PORT}"

run_deploy() {
  local env_name="$1"
  local log_file="${TMP_DIR}/cmd.log"
  local rb_file="${TMP_DIR}/rb.log"
  local summary_file="${TMP_DIR}/summary.md"
  local actual_console="${MOCK_ACTUAL_CONSOLE_IMAGE:-ghcr.io/danielsmithdevelopment/clawql-dashboard@${CONSOLE_DIGEST}}"
  local actual_gateway="${MOCK_ACTUAL_GATEWAY_IMAGE:-ghcr.io/danielsmithdevelopment/clawql-mcp@${GATEWAY_DIGEST}}"
  : >"${log_file}"
  : >"${rb_file}"
  : >"${summary_file}"
  PATH="${MOCK_BIN}:${PATH}" \
    MOCK_LOG="${log_file}" \
    MOCK_ROLLBACK_LOG="${rb_file}" \
    MOCK_ACTUAL_CONSOLE_IMAGE="${actual_console}" \
    MOCK_ACTUAL_GATEWAY_IMAGE="${actual_gateway}" \
    MOCK_HELM_UPGRADE_FAIL="${MOCK_HELM_UPGRADE_FAIL:-0}" \
    MOCK_ROLLOUT_FAIL="${MOCK_ROLLOUT_FAIL:-0}" \
    DEPLOY_ENV="${env_name}" \
    DEPLOY_DIGEST="${CONSOLE_DIGEST}" \
    GATEWAY_DIGEST="${GATEWAY_DIGEST}" \
    BACKUP_DIGEST="${RUN_BACKUP_DIGEST-${BACKUP_DIGEST}}" \
    KUBECONFIG_B64="${KUBECONFIG_B64}" \
    HELM_VALUES_B64="${RUN_VALUES_B64-${ENV_VALUES_B64}}" \
    HELM_RELEASE="clawql" \
    KUBE_NAMESPACE="clawql-${env_name}" \
    CONSOLE_URL="${BASE_URL}" \
    GATEWAY_URL="${BASE_URL}" \
    HEALTH_RETRY_ATTEMPTS=1 \
    HEALTH_RETRY_SLEEP_SEC=0 \
    PORT_FORWARD_SLEEP_SEC=0 \
    GITHUB_STEP_SUMMARY="${summary_file}" \
    bash "${SCRIPT}"
}

# (a) Staging happy path selects values-managed-staging.yaml and succeeds with zero rollback
run_deploy staging
grep -q "values-managed-staging.yaml" "${TMP_DIR}/cmd.log"
grep -q "dashboard.image.digest=${CONSOLE_DIGEST}" "${TMP_DIR}/cmd.log"
grep -q "image.digest=${GATEWAY_DIGEST}" "${TMP_DIR}/cmd.log"
grep -q "backups.image.digest=${BACKUP_DIGEST}" "${TMP_DIR}/cmd.log"
if [[ -s "${TMP_DIR}/rb.log" ]]; then
  echo "FAIL: unexpected rollback on healthy staging deploy" >&2
  exit 1
fi
grep -q "values-managed-staging.yaml" "${TMP_DIR}/summary.md"
echo "OK: staging deploy selects values-managed-staging.yaml and passes health + /api/e2e/* 404"

# (b) Production happy path selects values-managed-production.yaml and succeeds
run_deploy production
grep -q "values-managed-production.yaml" "${TMP_DIR}/cmd.log"
if [[ -s "${TMP_DIR}/rb.log" ]]; then
  echo "FAIL: unexpected rollback on healthy production deploy" >&2
  exit 1
fi
echo "OK: production deploy selects values-managed-production.yaml and passes health + /api/e2e/* 404"

# (c) /api/e2e/control returning 200 triggers automatic helm rollback to revision 7
cat >"${STATE_FILE}" <<'JSON'
{
  "syncAllowed": false,
  "statusOk": true,
  "e2eControlCode": 200,
  "e2eResetCode": 404,
  "e2eScenarioCode": 404,
  "e2eAuditCode": 404,
  "gatewayCode": 200,
  "gatewayStatus": "ok"
}
JSON
if run_deploy production 2>"${TMP_DIR}/err.txt"; then
  echo "FAIL: expected non-404 /api/e2e/control to fail deploy" >&2
  exit 1
fi
grep -q "ROLLBACK:rollback clawql 7 -n clawql-production --wait --timeout 5m" "${TMP_DIR}/rb.log"
echo "OK: non-404 /api/e2e/control triggers automatic helm rollback to revision 7"

# (d) Kubernetes secret sync being enabled triggers automatic helm rollback
cat >"${STATE_FILE}" <<'JSON'
{
  "syncAllowed": true,
  "statusOk": true,
  "e2eControlCode": 404,
  "e2eResetCode": 404,
  "e2eScenarioCode": 404,
  "e2eAuditCode": 404,
  "gatewayCode": 200,
  "gatewayStatus": "ok"
}
JSON
if run_deploy production 2>"${TMP_DIR}/err.txt"; then
  echo "FAIL: expected syncAllowed=true to fail deploy" >&2
  exit 1
fi
grep -q "ROLLBACK:rollback clawql 7 -n clawql-production --wait --timeout 5m" "${TMP_DIR}/rb.log"
echo "OK: syncAllowed=true triggers automatic helm rollback"

# (d2) A managed console that still serves self-hosted diagnostics triggers rollback
cat >"${STATE_FILE}" <<'JSON'
{
  "syncAllowed": false,
  "diagnosticsCode": 200,
  "statusOk": true,
  "e2eControlCode": 404,
  "e2eResetCode": 404,
  "e2eScenarioCode": 404,
  "e2eAuditCode": 404,
  "gatewayCode": 200,
  "gatewayStatus": "ok"
}
JSON
if run_deploy production 2>"${TMP_DIR}/err.txt"; then
  echo "FAIL: expected reachable diagnostics to fail deploy" >&2
  exit 1
fi
grep -q "ROLLBACK:rollback clawql 7 -n clawql-production --wait --timeout 5m" "${TMP_DIR}/rb.log"
echo "OK: reachable self-hosted diagnostics trigger automatic helm rollback"

# (e) Gateway /healthz HTTP 503 triggers automatic helm rollback
cat >"${STATE_FILE}" <<'JSON'
{
  "syncAllowed": false,
  "statusOk": true,
  "e2eControlCode": 404,
  "e2eResetCode": 404,
  "e2eScenarioCode": 404,
  "e2eAuditCode": 404,
  "gatewayCode": 503,
  "gatewayStatus": "degraded"
}
JSON
if run_deploy staging 2>"${TMP_DIR}/err.txt"; then
  echo "FAIL: expected gateway 503 to fail deploy" >&2
  exit 1
fi
grep -q "ROLLBACK:rollback clawql 7 -n clawql-staging --wait --timeout 5m" "${TMP_DIR}/rb.log"
echo "OK: gateway /healthz 503 triggers automatic helm rollback"

# Restore healthy HTTP state for image/upgrade/rollout failure checks
cat >"${STATE_FILE}" <<'JSON'
{
  "syncAllowed": false,
  "statusOk": true,
  "e2eControlCode": 404,
  "e2eResetCode": 404,
  "e2eScenarioCode": 404,
  "e2eAuditCode": 404,
  "gatewayCode": 200,
  "gatewayStatus": "ok"
}
JSON

# (f) Live image digest mismatch triggers automatic helm rollback
if MOCK_ACTUAL_CONSOLE_IMAGE="ghcr.io/danielsmithdevelopment/clawql-dashboard@sha256:9999999999999999999999999999999999999999999999999999999999999999" \
  run_deploy production 2>"${TMP_DIR}/err.txt"; then
  echo "FAIL: expected console digest mismatch to fail deploy" >&2
  exit 1
fi
grep -q "ROLLBACK:rollback clawql 7 -n clawql-production --wait --timeout 5m" "${TMP_DIR}/rb.log"
echo "OK: console image digest mismatch triggers automatic helm rollback"

# (g) helm upgrade failure triggers automatic helm rollback
if MOCK_HELM_UPGRADE_FAIL=1 run_deploy production 2>"${TMP_DIR}/err.txt"; then
  echo "FAIL: expected helm upgrade failure to fail deploy" >&2
  exit 1
fi
grep -q "ROLLBACK:rollback clawql 7 -n clawql-production --wait --timeout 5m" "${TMP_DIR}/rb.log"
echo "OK: helm upgrade failure triggers automatic helm rollback"

# (h) kubectl rollout status failure triggers automatic helm rollback
if MOCK_ROLLOUT_FAIL=1 run_deploy staging 2>"${TMP_DIR}/err.txt"; then
  echo "FAIL: expected rollout failure to fail deploy" >&2
  exit 1
fi
grep -q "ROLLBACK:rollback clawql 7 -n clawql-staging --wait --timeout 5m" "${TMP_DIR}/rb.log"
echo "OK: kubectl rollout failure triggers automatic helm rollback"

# (i) Invalid DEPLOY_ENV rejected before calling helm
if DEPLOY_ENV=dev DEPLOY_DIGEST="${CONSOLE_DIGEST}" GATEWAY_DIGEST="${GATEWAY_DIGEST}" \
  KUBECONFIG_B64="${KUBECONFIG_B64}" bash "${SCRIPT}" 2>/dev/null; then
  echo "FAIL: expected invalid DEPLOY_ENV to fail" >&2
  exit 1
fi
echo "OK: invalid DEPLOY_ENV rejected"

# (j) Backups enabled without a backup digest stops before any helm upgrade
assert_refused_before_deploy() {
  local expected="$1"
  grep -qF "${expected}" "${TMP_DIR}/err.txt"
  if grep -q '^helm upgrade' "${TMP_DIR}/cmd.log" || [[ -s "${TMP_DIR}/rb.log" ]]; then
    echo "FAIL: deploy or rollback ran after the backup digest check refused" >&2
    exit 1
  fi
}

for env_name in staging production; do
  if RUN_VALUES_B64="${BACKUPS_ON_VALUES_B64}" RUN_BACKUP_DIGEST="" run_deploy "${env_name}" 2>"${TMP_DIR}/err.txt"; then
    echo "FAIL: expected ${env_name} deploy with backups enabled and no backup digest to fail" >&2
    exit 1
  fi
  assert_refused_before_deploy "Backups are enabled in the ${env_name} Helm values, but no backup image digest was given."
done
echo "OK: backups enabled without a backup digest is refused before helm upgrade"

# (k) Backups enabled with a digest deploys that digest
RUN_VALUES_B64="${BACKUPS_ON_VALUES_B64}" run_deploy production
grep -q "backups.image.digest=${BACKUP_DIGEST}" "${TMP_DIR}/cmd.log"
echo "OK: backups enabled with a backup digest deploys by digest"

# (l) Backups disabled needs no backup digest
RUN_BACKUP_DIGEST="" run_deploy production
grep -q '^helm upgrade' "${TMP_DIR}/cmd.log"
if grep -q "backups.image" "${TMP_DIR}/cmd.log"; then
  echo "FAIL: backup image set without a backup digest" >&2
  exit 1
fi
echo "OK: backups disabled deploys without a backup digest"

# (m) With no values secret, the check reads the live release that --reuse-values would keep
if MOCK_RELEASE_BACKUPS=true RUN_VALUES_B64="" RUN_BACKUP_DIGEST="" run_deploy production 2>"${TMP_DIR}/err.txt"; then
  echo "FAIL: expected reused release values with backups enabled and no backup digest to fail" >&2
  exit 1
fi
assert_refused_before_deploy "Backups are enabled in the production Helm values"
MOCK_RELEASE_BACKUPS=false RUN_VALUES_B64="" RUN_BACKUP_DIGEST="" run_deploy production
grep -q -- '--reuse-values' "${TMP_DIR}/cmd.log"
echo "OK: reused release values are checked for backups"

# (n) Values that cannot be read are refused, not treated as backups disabled
if MOCK_HELM_GET_FAIL=1 RUN_VALUES_B64="" RUN_BACKUP_DIGEST="" run_deploy production 2>"${TMP_DIR}/err.txt"; then
  echo "FAIL: expected unreadable release values to fail" >&2
  exit 1
fi
assert_refused_before_deploy "Could not tell whether backups are enabled"
echo "OK: unreadable values are refused"

echo "test-deploy-console-helm OK"
