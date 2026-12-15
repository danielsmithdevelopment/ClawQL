#!/usr/bin/env bash
# Seed Vault -dev with Org A/B connection-secret paths + least-privilege policies.
# Required paths (KV v2 mount `secret`):
#   clawql/staging/orgs/org-a/connections
#   clawql/staging/orgs/org-b/connections
#   clawql/providers  (shared provider placeholders; never real live tokens)
#
# Env:
#   VAULT_ADDR   (default http://127.0.0.1:18200)
#   VAULT_TOKEN  (default behavioral-staging-root)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export VAULT_ADDR="${VAULT_ADDR:-http://127.0.0.1:18200}"
export VAULT_TOKEN="${VAULT_TOKEN:-behavioral-staging-root}"

echo "== vault seed @ ${VAULT_ADDR} =="

vault_http() {
  local method="$1" path="$2" data="${3:-}"
  if [[ -n "${data}" ]]; then
    curl -fsS -X "${method}" \
      -H "X-Vault-Token: ${VAULT_TOKEN}" \
      -H "content-type: application/json" \
      -d "${data}" \
      "${VAULT_ADDR}/v1/${path}"
  else
    curl -fsS -X "${method}" \
      -H "X-Vault-Token: ${VAULT_TOKEN}" \
      "${VAULT_ADDR}/v1/${path}"
  fi
}

for _ in $(seq 1 60); do
  if curl -fsS "${VAULT_ADDR}/v1/sys/health" >/dev/null 2>&1; then
    echo vault-http-up
    break
  fi
  sleep 1
done
curl -fsS "${VAULT_ADDR}/v1/sys/health" >/dev/null

# Enable KV v2 at secret/ (dev mode often already has it)
vault_http POST "sys/mounts/secret" '{"type":"kv","options":{"version":"2"}}' >/dev/null 2>&1 || true

write_policy() {
  local name="$1" file="$2"
  python3 - "$name" "$file" <<'PY'
import json, os, sys, urllib.request

name, path = sys.argv[1], sys.argv[2]
policy = open(path, encoding="utf-8").read()
addr = os.environ["VAULT_ADDR"].rstrip("/")
token = os.environ["VAULT_TOKEN"]
body = json.dumps({"policy": policy}).encode()
req = urllib.request.Request(
    f"{addr}/v1/sys/policies/acl/{name}",
    data=body,
    method="PUT",
    headers={"X-Vault-Token": token, "Content-Type": "application/json"},
)
with urllib.request.urlopen(req) as resp:
    resp.read()
print(f"policy-ok {name}")
PY
}

write_policy clawql-staging-org-a-read "${ROOT}/vault/policies/org-a.hcl"
write_policy clawql-staging-org-b-read "${ROOT}/vault/policies/org-b.hcl"

# Placeholder connection secrets — never live provider tokens.
# Optional GHA secrets (GITHUB_TEST_TOKEN, etc.) can replace placeholders later.
# Values go into Vault only; this script never prints them.
ORG_A_GITHUB="${GITHUB_TEST_TOKEN:-PLACEHOLDER_ORG_A_GITHUB}"
ORG_B_GITHUB="${GITHUB_TEST_TOKEN:-PLACEHOLDER_ORG_B_GITHUB}"
ORG_A_SLACK="${SLACK_TEST_TOKEN:-PLACEHOLDER_ORG_A_SLACK}"
ORG_B_SLACK="${SLACK_TEST_TOKEN:-PLACEHOLDER_ORG_B_SLACK}"

kv_put() {
  local path="$1"
  shift
  python3 - "$path" "$@" <<'PY'
import json, os, sys, urllib.request

path = sys.argv[1]
# remaining argv are key=value pairs
data = {}
for pair in sys.argv[2:]:
    k, _, v = pair.partition("=")
    data[k] = v
addr = os.environ["VAULT_ADDR"].rstrip("/")
token = os.environ["VAULT_TOKEN"]
body = json.dumps({"data": data}).encode()
req = urllib.request.Request(
    f"{addr}/v1/secret/data/{path}",
    data=body,
    method="POST",
    headers={"X-Vault-Token": token, "Content-Type": "application/json"},
)
with urllib.request.urlopen(req) as resp:
    resp.read()
print(f"kv-ok secret/{path}")
PY
}

kv_put "clawql/staging/orgs/org-a/connections" \
  "githubToken=${ORG_A_GITHUB}" \
  "slackToken=${ORG_A_SLACK}" \
  "orgId=org-a" \
  "label=Org A connection secrets"

kv_put "clawql/staging/orgs/org-b/connections" \
  "githubToken=${ORG_B_GITHUB}" \
  "slackToken=${ORG_B_SLACK}" \
  "orgId=org-b" \
  "label=Org B connection secrets"

kv_put "clawql/providers" \
  "githubToken=PLACEHOLDER_SHARED_GITHUB" \
  "slackToken=PLACEHOLDER_SHARED_SLACK"

echo "vault-seed-ok paths=clawql/staging/orgs/org-{a,b}/connections,clawql/providers"
