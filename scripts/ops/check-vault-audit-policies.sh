#!/usr/bin/env bash
# Verify Daniel's narrow Vault KV v2 audit policies against a live HashiCorp Vault 1.17 instance (T35-5).
#
# Usage:
#   # Against an already-running local dev Vault:
#   VAULT_ADDR=http://127.0.0.1:28200 VAULT_TOKEN=... ./scripts/ops/check-vault-audit-policies.sh
#
#   # Or with no env vars to launch and tear down an ephemeral hashicorp/vault:1.17 container:
#   ./scripts/ops/check-vault-audit-policies.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
CONSOLE_POLICY="${ROOT}/manifests/vault/policies/clawql-console.hcl"
GATEWAY_POLICY="${ROOT}/manifests/vault/policies/clawql-gateway.hcl"

if [[ ! -f "${CONSOLE_POLICY}" || ! -f "${GATEWAY_POLICY}" ]]; then
  echo "FAIL: policy files missing under manifests/vault/policies/" >&2
  exit 1
fi

EPHEMERAL_CONTAINER=""
cleanup() {
  if [[ -n "${EPHEMERAL_CONTAINER}" ]]; then
    docker rm -f "${EPHEMERAL_CONTAINER}" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

if [[ -z "${VAULT_ADDR:-}" || -z "${VAULT_TOKEN:-}" ]]; then
  EPHEMERAL_CONTAINER="clawql-vault-policy-check-$$"
  VAULT_TOKEN="clawql-policy-check-root-$$"
  docker run -d --rm \
    --name "${EPHEMERAL_CONTAINER}" \
    -p 127.0.0.1:0:8200 \
    -e "VAULT_DEV_ROOT_TOKEN_ID=${VAULT_TOKEN}" \
    -e "VAULT_DEV_LISTEN_ADDRESS=0.0.0.0:8200" \
    hashicorp/vault:1.17 >/dev/null
  HOST_PORT="$(docker port "${EPHEMERAL_CONTAINER}" 8200/tcp | head -n1 | awk -F: '{print $NF}')"
  VAULT_ADDR="http://127.0.0.1:${HOST_PORT}"
  for _ in $(seq 1 30); do
    if curl -sf "${VAULT_ADDR}/v1/sys/health" >/dev/null 2>&1; then
      break
    fi
    sleep 0.25
  done
fi

BASE="${VAULT_ADDR%/}"
TEST_ORG="org_policy_check_$$"
CONSOLE_POLICY_NAME="clawql-console-check-$$"
GATEWAY_POLICY_NAME="clawql-gateway-check-$$"

http_status() {
  local token="$1"
  local method="$2"
  local path="$3"
  local body="${4:-}"
  if [[ -n "${body}" ]]; then
    curl -s -o /dev/null -w "%{http_code}" \
      -X "${method}" \
      -H "X-Vault-Token: ${token}" \
      -H "Content-Type: application/json" \
      -d "${body}" \
      "${BASE}/v1/${path}"
  else
    curl -s -o /dev/null -w "%{http_code}" \
      -X "${method}" \
      -H "X-Vault-Token: ${token}" \
      "${BASE}/v1/${path}"
  fi
}

assert_status() {
  local label="$1"
  local got="$2"
  local expected="$3"
  if [[ "${got}" != "${expected}" ]]; then
    echo "FAIL: ${label}: expected HTTP ${expected}, got HTTP ${got}" >&2
    exit 1
  fi
  echo "PASS: ${label} (HTTP ${got})"
}

put_policy() {
  local name="$1"
  local file="$2"
  local payload
  payload="$(node -e '
    const fs = require("node:fs");
    const hcl = fs.readFileSync(process.argv[1], "utf8");
    process.stdout.write(JSON.stringify({ policy: hcl }));
  ' "${file}")"
  local code
  code="$(http_status "${VAULT_TOKEN}" PUT "sys/policies/acl/${name}" "${payload}")"
  if [[ "${code}" != "200" && "${code}" != "204" ]]; then
    echo "FAIL: upload policy ${name} returned HTTP ${code}" >&2
    exit 1
  fi
}

mint_token() {
  local policy_name="$1"
  curl -sf \
    -X POST \
    -H "X-Vault-Token: ${VAULT_TOKEN}" \
    -H "Content-Type: application/json" \
    -d "{\"policies\":[\"${policy_name}\"],\"no_default_policy\":true,\"ttl\":\"5m\"}" \
    "${BASE}/v1/auth/token/create" | node -e '
      const data = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
      process.stdout.write(data.auth.client_token);
    '
}

put_policy "${CONSOLE_POLICY_NAME}" "${CONSOLE_POLICY}"
put_policy "${GATEWAY_POLICY_NAME}" "${GATEWAY_POLICY}"

CONSOLE_TOKEN="$(mint_token "${CONSOLE_POLICY_NAME}")"
GATEWAY_TOKEN="$(mint_token "${GATEWAY_POLICY_NAME}")"

# Seed connection-secrets and an unrelated other-secret using root token.
SEED_BODY='{"data":{"sentinel":"keep"}}'
assert_status "root seed connection-secrets" \
  "$(http_status "${VAULT_TOKEN}" POST "secret/data/clawql/orgs/${TEST_ORG}/connection-secrets" "${SEED_BODY}")" "200"
assert_status "root seed other-secret" \
  "$(http_status "${VAULT_TOKEN}" POST "secret/data/clawql/orgs/${TEST_ORG}/other-secret" "${SEED_BODY}")" "200"

KEY_PAYLOAD='{"options":{"cas":0},"data":{"version":1,"alg":"aes-256-gcm","key":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="}}'

# --- Gateway policy checks ---
assert_status "gateway CAN create audit-key (cas:0)" \
  "$(http_status "${GATEWAY_TOKEN}" POST "secret/data/clawql/orgs/${TEST_ORG}/audit-key" "${KEY_PAYLOAD}")" "200"
assert_status "gateway CAN read audit-key" \
  "$(http_status "${GATEWAY_TOKEN}" GET "secret/data/clawql/orgs/${TEST_ORG}/audit-key")" "200"
assert_status "gateway CAN read connection-secrets data" \
  "$(http_status "${GATEWAY_TOKEN}" GET "secret/data/clawql/orgs/${TEST_ORG}/connection-secrets")" "200"
assert_status "gateway CAN update connection-secrets data" \
  "$(http_status "${GATEWAY_TOKEN}" POST "secret/data/clawql/orgs/${TEST_ORG}/connection-secrets" '{"data":{"sentinel":"updated"}}')" "200"
assert_status "gateway CAN create new org connection-secrets data" \
  "$(http_status "${GATEWAY_TOKEN}" POST "secret/data/clawql/orgs/${TEST_ORG}_gw/connection-secrets" '{"options":{"cas":0},"data":{"sentinel":"created"}}')" "200"
assert_status "gateway CANNOT read audit-key metadata" \
  "$(http_status "${GATEWAY_TOKEN}" GET "secret/metadata/clawql/orgs/${TEST_ORG}/audit-key")" "403"
assert_status "gateway CANNOT delete audit-key metadata" \
  "$(http_status "${GATEWAY_TOKEN}" DELETE "secret/metadata/clawql/orgs/${TEST_ORG}/audit-key")" "403"
assert_status "gateway CANNOT read connection-secrets metadata" \
  "$(http_status "${GATEWAY_TOKEN}" GET "secret/metadata/clawql/orgs/${TEST_ORG}/connection-secrets")" "403"
assert_status "gateway CANNOT delete connection-secrets metadata" \
  "$(http_status "${GATEWAY_TOKEN}" DELETE "secret/metadata/clawql/orgs/${TEST_ORG}/connection-secrets")" "403"
assert_status "gateway CANNOT read other-secret data" \
  "$(http_status "${GATEWAY_TOKEN}" GET "secret/data/clawql/orgs/${TEST_ORG}/other-secret")" "403"
assert_status "gateway CANNOT read other-secret metadata" \
  "$(http_status "${GATEWAY_TOKEN}" GET "secret/metadata/clawql/orgs/${TEST_ORG}/other-secret")" "403"
assert_status "gateway CANNOT delete other-secret metadata" \
  "$(http_status "${GATEWAY_TOKEN}" DELETE "secret/metadata/clawql/orgs/${TEST_ORG}/other-secret")" "403"

# --- Console policy checks ---
assert_status "console CAN read audit-key" \
  "$(http_status "${CONSOLE_TOKEN}" GET "secret/data/clawql/orgs/${TEST_ORG}/audit-key")" "200"
assert_status "console CAN read audit-key metadata" \
  "$(http_status "${CONSOLE_TOKEN}" GET "secret/metadata/clawql/orgs/${TEST_ORG}/audit-key")" "200"
assert_status "console CAN delete audit-key metadata" \
  "$(http_status "${CONSOLE_TOKEN}" DELETE "secret/metadata/clawql/orgs/${TEST_ORG}/audit-key")" "204"
assert_status "console confirms audit-key metadata gone (404)" \
  "$(http_status "${CONSOLE_TOKEN}" GET "secret/metadata/clawql/orgs/${TEST_ORG}/audit-key")" "404"
assert_status "console CAN create fresh audit-key (cas:0)" \
  "$(http_status "${CONSOLE_TOKEN}" POST "secret/data/clawql/orgs/${TEST_ORG}/audit-key" "${KEY_PAYLOAD}")" "200"
assert_status "console CAN delete connection-secrets metadata" \
  "$(http_status "${CONSOLE_TOKEN}" DELETE "secret/metadata/clawql/orgs/${TEST_ORG}/connection-secrets")" "204"
assert_status "console CANNOT delete other-secret metadata" \
  "$(http_status "${CONSOLE_TOKEN}" DELETE "secret/metadata/clawql/orgs/${TEST_ORG}/other-secret")" "403"
assert_status "console CANNOT read other-secret data" \
  "$(http_status "${CONSOLE_TOKEN}" GET "secret/data/clawql/orgs/${TEST_ORG}/other-secret")" "403"

# Clean up test policies & seeded secret when running against a shared dev Vault.
http_status "${VAULT_TOKEN}" DELETE "secret/metadata/clawql/orgs/${TEST_ORG}/audit-key" >/dev/null || true
http_status "${VAULT_TOKEN}" DELETE "secret/metadata/clawql/orgs/${TEST_ORG}/other-secret" >/dev/null || true
http_status "${VAULT_TOKEN}" DELETE "secret/metadata/clawql/orgs/${TEST_ORG}_gw/connection-secrets" >/dev/null || true
http_status "${VAULT_TOKEN}" DELETE "sys/policies/acl/${CONSOLE_POLICY_NAME}" >/dev/null || true
http_status "${VAULT_TOKEN}" DELETE "sys/policies/acl/${GATEWAY_POLICY_NAME}" >/dev/null || true

echo "ALL VAULT AUDIT POLICY CHECKS PASSED"
