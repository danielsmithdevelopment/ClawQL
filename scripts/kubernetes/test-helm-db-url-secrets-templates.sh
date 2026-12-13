#!/usr/bin/env bash
# Assert DB URL env vars use secretKeyRef when *ExistingSecret is set,
# and that Pass 7 refuses plaintext URLs without devAllowWeakSecrets.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "${ROOT}"

TMP_SECRET="$(mktemp)"
TMP_PLAIN="$(mktemp)"
TMP_FAIL="$(mktemp)"
trap 'rm -f "${TMP_SECRET}" "${TMP_PLAIN}" "${TMP_FAIL}"' EXIT

_LINT_SECRET=(-f manifests/charts/clawql-mcp/values-lint.yaml)

helm template test manifests/charts/clawql-mcp --namespace clawql \
  "${_LINT_SECRET[@]}" \
  --set kyverno.imageSignaturePolicy.enabled=false \
  --set ouroborosDatabaseUrlExistingSecret.name=clawql-ouroboros-db \
  --set ouroborosDatabaseUrlExistingSecret.key=database-url \
  --set pendingDatabaseUrlExistingSecret.name=clawql-pending-db \
  --set pendingDatabaseUrlExistingSecret.key=pending-url \
  >"${TMP_SECRET}"

python3 - "${TMP_SECRET}" <<'PY'
import re
import sys

text = open(sys.argv[1], encoding="utf-8").read()

# Find the MCP Deployment env block by requiring both secret refs nearby.
checks = [
    (
        r'name: CLAWQL_OUROBOROS_DATABASE_URL\n\s+valueFrom:\n\s+secretKeyRef:\n\s+name: "clawql-ouroboros-db"\n\s+key: "database-url"',
        "ouroboros secretKeyRef",
    ),
    (
        r'name: CLAWQL_PENDING_DATABASE_URL\n\s+valueFrom:\n\s+secretKeyRef:\n\s+name: "clawql-pending-db"\n\s+key: "pending-url"',
        "pending secretKeyRef",
    ),
    (r'name: CLAWQL_PENDING_STORE\n\s+value: "postgres"', "pending store=postgres"),
]

for pattern, message in checks:
    if re.search(pattern, text) is None:
        print(f"ERROR: missing {message}")
        sys.exit(1)

# Must not embed a plaintext postgres URL for these env names when ExistingSecret is set.
if re.search(
    r"name: CLAWQL_OUROBOROS_DATABASE_URL\n\s+value: ",
    text,
) is not None:
    print("ERROR: ouroboros URL rendered as plaintext value despite ExistingSecret")
    sys.exit(1)
if re.search(
    r"name: CLAWQL_PENDING_DATABASE_URL\n\s+value: ",
    text,
) is not None:
    print("ERROR: pending URL rendered as plaintext value despite ExistingSecret")
    sys.exit(1)
PY

# Labs path: plaintext allowed only with devAllowWeakSecrets.
helm template test manifests/charts/clawql-mcp --namespace clawql \
  "${_LINT_SECRET[@]}" \
  --set kyverno.imageSignaturePolicy.enabled=false \
  --set devAllowWeakSecrets=true \
  --set-string ouroborosDatabaseUrl='postgres://lab:lab@db:5432/ouroboros' \
  --set-string pendingDatabaseUrl='postgres://lab:lab@db:5432/pending' \
  >"${TMP_PLAIN}"

python3 - "${TMP_PLAIN}" <<'PY'
import re
import sys

text = open(sys.argv[1], encoding="utf-8").read()
if 'name: CLAWQL_OUROBOROS_DATABASE_URL\n              value: "postgres://lab:lab@db:5432/ouroboros"' not in text.replace(
    "\r\n", "\n"
):
    # Indentation may vary — fall back to regex.
    if re.search(
        r'name: CLAWQL_OUROBOROS_DATABASE_URL\n\s+value: "postgres://lab:lab@db:5432/ouroboros"',
        text,
    ) is None:
        print("ERROR: expected plaintext ouroborosDatabaseUrl when devAllowWeakSecrets=true")
        sys.exit(1)
if re.search(
    r'name: CLAWQL_PENDING_DATABASE_URL\n\s+value: "postgres://lab:lab@db:5432/pending"',
    text,
) is None:
    print("ERROR: expected plaintext pendingDatabaseUrl when devAllowWeakSecrets=true")
    sys.exit(1)
PY

# Production default: plaintext must fail render.
if helm template test manifests/charts/clawql-mcp --namespace clawql \
  "${_LINT_SECRET[@]}" \
  --set kyverno.imageSignaturePolicy.enabled=false \
  --set-string ouroborosDatabaseUrl='postgres://prod:secret@db:5432/ouroboros' \
  >"${TMP_FAIL}" 2>"${TMP_FAIL}.err"; then
  echo "ERROR: expected helm template to fail for plaintext ouroborosDatabaseUrl without ExistingSecret"
  exit 1
fi
if ! grep -q "ouroborosDatabaseUrl plaintext is refused" "${TMP_FAIL}.err"; then
  echo "ERROR: fail message missing for ouroborosDatabaseUrl"
  cat "${TMP_FAIL}.err" >&2
  exit 1
fi

if helm template test manifests/charts/clawql-mcp --namespace clawql \
  "${_LINT_SECRET[@]}" \
  --set kyverno.imageSignaturePolicy.enabled=false \
  --set-string pendingDatabaseUrl='postgres://prod:secret@db:5432/pending' \
  >"${TMP_FAIL}" 2>"${TMP_FAIL}.err"; then
  echo "ERROR: expected helm template to fail for plaintext pendingDatabaseUrl without ExistingSecret"
  exit 1
fi
if ! grep -q "pendingDatabaseUrl plaintext is refused" "${TMP_FAIL}.err"; then
  echo "ERROR: fail message missing for pendingDatabaseUrl"
  cat "${TMP_FAIL}.err" >&2
  exit 1
fi

echo "helm-db-url-secrets-template-tests OK"
