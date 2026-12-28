#!/usr/bin/env bash
# Automated tests for scripts/deploy/staging-smoke-gate.sh and static verification
# that apps/dashboard/Dockerfile strips /api/e2e/* from production builds.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="${ROOT}/scripts/deploy/staging-smoke-gate.sh"
DOCKERFILE="${ROOT}/apps/dashboard/Dockerfile"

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

# Static Dockerfile check: production console builds MUST strip src/app/api/e2e.
if ! grep -q 'rm -rf src/app/api/e2e' "${DOCKERFILE}" || ! grep -q 'test ! -d src/app/api/e2e' "${DOCKERFILE}"; then
  echo "FAIL: apps/dashboard/Dockerfile must strip src/app/api/e2e before next build" >&2
  exit 1
fi
echo "OK: apps/dashboard/Dockerfile strips src/app/api/e2e from production builds"

CONSOLE_DIGEST="sha256:1111111111111111111111111111111111111111111111111111111111111111"
GATEWAY_DIGEST="sha256:2222222222222222222222222222222222222222222222222222222222222222"
KUBECONFIG_B64="$(printf 'apiVersion: v1\nkind: Config\n' | base64 | tr -d '\n')"

MOCK_BIN="${TMP_DIR}/bin"
mkdir -p "${MOCK_BIN}"

CONSOLE_DEP_FILE="${TMP_DIR}/console-dep.json"
GATEWAY_DEP_FILE="${TMP_DIR}/gateway-dep.json"

write_deployments() {
  local c_img="$1"
  local c_extra_env="$2"
  local g_img="$3"
  local g_extra_env="$4"
  cat >"${CONSOLE_DEP_FILE}" <<JSON
{
  "spec": {
    "template": {
      "spec": {
        "containers": [
          {
            "name": "dashboard",
            "image": "${c_img}",
            "env": [
              {"name": "CLAWQL_MANAGED_MULTI_TENANT", "value": "1"},
              {"name": "CLAWQL_DASHBOARD_ALLOW_K8S_SYNC", "value": "0"}${c_extra_env}
            ]
          }
        ]
      }
    }
  }
}
JSON
  cat >"${GATEWAY_DEP_FILE}" <<JSON
{
  "spec": {
    "template": {
      "spec": {
        "containers": [
          {
            "name": "clawql-mcp",
            "image": "${g_img}",
            "env": [
              {"name": "CLAWQL_MANAGED_MULTI_TENANT", "value": "1"}${g_extra_env}
            ]
          }
        ]
      }
    }
  }
}
JSON
}

cat >"${MOCK_BIN}/kubectl" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [[ "${1:-}" == "get" && "${2:-}" == "deployment" ]]; then
  if [[ "$*" == *"component=dashboard"* ]]; then
    printf 'clawql-dashboard'
  elif [[ "$*" == *"!app.kubernetes.io/component"* ]]; then
    printf 'clawql-mcp-http'
  elif [[ "${3:-}" == "clawql-dashboard" ]]; then
    cat "${MOCK_CONSOLE_DEP}"
  elif [[ "${3:-}" == "clawql-mcp-http" ]]; then
    cat "${MOCK_GATEWAY_DEP}"
  else
    exit 1
  fi
else
  exit 1
fi
EOF
chmod +x "${MOCK_BIN}/kubectl"

STATE_FILE="${TMP_DIR}/state.json"
PORT_FILE="${TMP_DIR}/port"
cat >"${STATE_FILE}" <<'JSON'
{
  "e2eAuditCode": 404,
  "chatPostCode": 401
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
        host = (self.headers.get("Host") or "").split(":")[0].lower()
        if host == "cloud.clawql.com":
            if self.path == "/login":
                self.send_response(308)
                self.send_header("Location", "https://cloud.ontologiql.com/login")
                self.end_headers()
                return
            self.send_response(410)
            self.send_header("x-ontologiql-origin", "https://cloud.ontologiql.com")
            self.end_headers()
            return
        if self.path == "/":
            self.send_response(200)
            self.end_headers()
        elif self.path == "/api/healthz":
            self.send_response(200)
            self.end_headers()
        elif self.path in ("/api/k8s/health", "/api/runtime/dashboard"):
            self.send_response(404)
            self.end_headers()
        elif self.path == "/api/k8s/secret-env":
            self.send_response(403)
            self.end_headers()
        elif self.path == "/api/status":
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"console":true,"ok":true}')
        elif self.path in ("/api/e2e/control", "/api/e2e/reset", "/api/e2e/scenario"):
            self.send_response(404)
            self.end_headers()
        elif self.path == "/api/e2e/audit":
            self.send_response(cfg["e2eAuditCode"])
            self.end_headers()
        elif self.path == "/healthz":
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"status":"ok"}')
        else:
            self.send_response(404)
            self.end_headers()
    def do_POST(self):
        cfg = json.load(open(state_path, encoding="utf-8"))
        if self.path == "/api/managed/agent-chat":
            self.send_response(cfg["chatPostCode"])
            self.end_headers()
        elif self.path == "/mcp":
            self.send_response(401)
            self.end_headers()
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
  [[ -s "${PORT_FILE}" ]] && break
  sleep 0.1
done
PORT="$(cat "${PORT_FILE}")"
BASE_URL="http://127.0.0.1:${PORT}"

run_gate() {
  PATH="${MOCK_BIN}:${PATH}" \
    MOCK_CONSOLE_DEP="${CONSOLE_DEP_FILE}" \
    MOCK_GATEWAY_DEP="${GATEWAY_DEP_FILE}" \
    DEPLOY_DIGEST="${CONSOLE_DIGEST}" \
    GATEWAY_DIGEST="${GATEWAY_DIGEST}" \
    KUBECONFIG_B64="${KUBECONFIG_B64}" \
    CONSOLE_URL="${BASE_URL}" \
    GATEWAY_URL="${BASE_URL}" \
    CHECK_LEGACY_HOST=1 \
    PORT_FORWARD_SLEEP_SEC=0 \
    bash "${SCRIPT}"
}

GOOD_C="ghcr.io/danielsmithdevelopment/clawql-dashboard@${CONSOLE_DIGEST}"
GOOD_G="ghcr.io/danielsmithdevelopment/clawql-mcp@${GATEWAY_DIGEST}"

# (a) Happy path passes (including /api/e2e/* 404 and T41 308/410 checks)
write_deployments "${GOOD_C}" "" "${GOOD_G}" ""
run_gate
echo "OK: staging smoke gate passes on clean digests, /api/e2e/* 404, auth 401, and T41 308/410"

# (b) Fails closed when /api/e2e/audit returns 200
cat >"${STATE_FILE}" <<'JSON'
{"e2eAuditCode": 200, "chatPostCode": 401}
JSON
if run_gate 2>/dev/null; then
  echo "FAIL: expected /api/e2e/audit 200 to fail staging smoke gate" >&2
  exit 1
fi
echo "OK: non-404 /api/e2e/audit rejected"

# (c) Fails closed when unauthenticated /api/managed/agent-chat returns 200
cat >"${STATE_FILE}" <<'JSON'
{"e2eAuditCode": 404, "chatPostCode": 200}
JSON
if run_gate 2>/dev/null; then
  echo "FAIL: expected unauthenticated /api/managed/agent-chat 200 to fail gate" >&2
  exit 1
fi
echo "OK: unauthenticated /api/managed/agent-chat 200 rejected"

cat >"${STATE_FILE}" <<'JSON'
{"e2eAuditCode": 404, "chatPostCode": 401}
JSON

# (d) Fails closed when CLAWQL_E2E_HARNESS=1 is present on console Deployment
write_deployments "${GOOD_C}" ',{"name":"CLAWQL_E2E_HARNESS","value":"1"}' "${GOOD_G}" ""
if run_gate 2>/dev/null; then
  echo "FAIL: expected CLAWQL_E2E_HARNESS=1 on console Deployment to fail gate" >&2
  exit 1
fi
echo "OK: CLAWQL_E2E_HARNESS=1 on console Deployment rejected"

# (e) Fails closed when CLAWQL_NATS_ALLOW_INSECURE=1 is present on gateway Deployment
write_deployments "${GOOD_C}" "" "${GOOD_G}" ',{"name":"CLAWQL_NATS_ALLOW_INSECURE","value":"1"}'
if run_gate 2>/dev/null; then
  echo "FAIL: expected CLAWQL_NATS_ALLOW_INSECURE=1 on gateway Deployment to fail gate" >&2
  exit 1
fi
echo "OK: CLAWQL_NATS_ALLOW_INSECURE=1 on gateway Deployment rejected"

# (f) Fails closed on live digest mismatch
write_deployments "ghcr.io/danielsmithdevelopment/clawql-dashboard@sha256:9999999999999999999999999999999999999999999999999999999999999999" "" "${GOOD_G}" ""
if run_gate 2>/dev/null; then
  echo "FAIL: expected live digest mismatch to fail gate" >&2
  exit 1
fi
echo "OK: live digest mismatch rejected"

echo "test-staging-smoke-gate OK"
