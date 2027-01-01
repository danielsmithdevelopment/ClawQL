#!/usr/bin/env bash
# Cheap checks for the T30 kind test. Pull requests run these. The full kind
# run calls the same checks before it builds images or starts a cluster.
#
# These checks do not install the chart, sign in, or answer a chat.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
cd "${ROOT}"

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

for flag in CLAWQL_E2E_HARNESS CLAWQL_MANAGED_AUTH_MOCK CLAWQL_DESKTOP_MANAGED_FIXTURE; do
  if [[ -n "${!flag:-}" ]]; then
    echo "refusing to run with ${flag} set" >&2
    exit 1
  fi
done

CHART="${ROOT}/manifests/charts/clawql-mcp"
OVERLAY="${CHART}/ci/values-managed-kind.yaml"
DRIVER="${ROOT}/scripts/kubernetes/test-managed-kind.sh"
NS=clawql
REL=clawql

command -v helm >/dev/null || fail "missing required command: helm"
command -v node >/dev/null || fail "missing required command: node"

node --check "${ROOT}/scripts/kubernetes/managed-kind/signin-chat.mjs"
node --test "${ROOT}/scripts/kubernetes/managed-kind/workflow.test.mjs"

grep -q 'mcpOAuthSigningSecretExistingSecret:' "${OVERLAY}" \
  || fail "the kind overlay must name dashboard.managed.mcpOAuthSigningSecretExistingSecret"
grep -q "mcpOAuthSigningSecret=\$(secret)" "${DRIVER}" \
  || fail "the kind driver must generate mcpOAuthSigningSecret"
if grep -q '^pendingDatabaseUrlExistingSecret:' "${OVERLAY}"; then
  fail "the kind overlay must leave the top-level pendingDatabaseUrlExistingSecret empty so the gateway uses the console Secret"
fi

echo "==> The chart refuses to render without each required hosted setting"
render() {
  helm template "${REL}" "${CHART}" -n "${NS}" \
    -f "${CHART}/values-managed-production.yaml" -f "${OVERLAY}" "$@"
}
render >/dev/null
while read -r value setting; do
  if out="$(render --set "${value}=" 2>&1)"; then
    fail "the chart rendered without ${setting}"
  fi
  grep -q "refuses to start.*${setting}" <<<"${out}" || fail "unexpected error without ${setting}: ${out}"
  echo "OK: no ${setting}, no render"
done <<'EOF'
dashboard.managed.multiTenant CLAWQL_MANAGED_MULTI_TENANT
dashboard.managed.consoleOrigin CLAWQL_CONSOLE_ORIGIN
dashboard.managed.passkeyRpId CLAWQL_PASSKEY_RP_ID
dashboard.managed.rateLimitHmacSecretExistingSecret.name CLAWQL_RATE_LIMIT_HMAC_SECRET
dashboard.managed.connectionSecretsKeyExistingSecret.name CLAWQL_CONNECTION_SECRETS_KEY
dashboard.managed.supabaseServiceRoleKeyExistingSecret.name CLAWQL_SUPABASE_SERVICE_ROLE_KEY
dashboard.managed.mcpOAuthSigningSecretExistingSecret.name CLAWQL_MCP_OAUTH_SIGNING_SECRET
EOF

rendered="$(render)"
grep -q 'name: CLAWQL_MCP_OAUTH_SIGNING_SECRET' <<<"${rendered}" \
  || fail "the rendered chart is missing CLAWQL_MCP_OAUTH_SIGNING_SECRET"
grep -q 'key: "mcpOAuthSigningSecret"' <<<"${rendered}" \
  || fail "the rendered chart is missing the mcpOAuthSigningSecret key"

echo "managed-kind guards OK"
