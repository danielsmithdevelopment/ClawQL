#!/usr/bin/env bash
# Fail when the hosted console or gateway code reads an environment variable that the
# chart does not set and nobody has decided about. Several settings went missing this
# way and only failed on a real cluster. See hosted-env/decisions.yaml.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "${ROOT}"

CHART="manifests/charts/clawql-mcp"
RENDERED="$(mktemp)"
trap 'rm -f "${RENDERED}"' EXIT

helm template test "${CHART}" --namespace clawql \
  -f "${CHART}/values-managed-production.yaml" \
  -f "${CHART}/ci/values-dashboard-managed.yaml" \
  -f "${CHART}/values-lint.yaml" \
  --set kyverno.imageSignaturePolicy.enabled=false >"${RENDERED}"
python3 scripts/kubernetes/hosted-env/check.py "${RENDERED}"

echo "helm-hosted-env-template-tests OK"
