#!/usr/bin/env bash
# dashboard.managed.cloudflareIngress: off by default, on for both public ingresses, and an
# error wherever it would protect nothing.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "${ROOT}"
CHART="manifests/charts/clawql-mcp"
RANGES="${CHART}/files/cloudflare-ip-ranges.txt"
SELF_HOSTED=(-f "${CHART}/values-lint.yaml" --set ingress.enabled=true
  --set dashboard.enabled=true --set dashboard.ingress.enabled=true)
HOSTED=(-f "${CHART}/values-lint.yaml" -f "${CHART}/values-managed-production.yaml"
  -f "${CHART}/ci/values-dashboard-managed.yaml" --set kyverno.imageSignaturePolicy.enabled=false
  --set ingress.enabled=true --set ingress.className=nginx --set dashboard.ingress.enabled=true)
ON="dashboard.managed.cloudflareIngress.allowlist=true"

fail() {
  echo "FAIL: $*" >&2
  exit 1
}
ingresses() {
  helm template test "${CHART}" --namespace clawql \
    --show-only templates/ingress.yaml --show-only templates/dashboard-ingress.yaml "$@"
}
# expect_count <how many ingresses have it> <text> <helm arguments>
expect_count() {
  local want="$1" text="$2" got
  shift 2
  got="$(ingresses "$@" | grep -cF -- "${text}" || true)"
  [[ "${got}" == "${want}" ]] || fail "expected ${want} times '${text}', got ${got} ($*)"
}
expect_error() {
  local text="$1" output
  shift
  if output="$(ingresses "$@" 2>&1)"; then fail "rendered, but should refuse: ${text} ($*)"; fi
  grep -qF -- "${text}" <<<"${output}" || fail "expected '${text}', got: ${output}"
}

[[ "$(grep -vc '^#' "${RANGES}")" -ge 10 ]] || fail "${RANGES} is too short"
allowed="$(grep -v '^#' "${RANGES}" | paste -sd,)"

expect_count 0 annotations: "${SELF_HOSTED[@]}"
expect_count 0 annotations: "${HOSTED[@]}"
expect_count 2 "whitelist-source-range: ${allowed}" "${HOSTED[@]}" --set "${ON}"
# The annotations of the operator stay.
expect_count 1 'proxy-read-timeout: "180"' "${HOSTED[@]}" --set "${ON}" \
  --set-string 'dashboard.ingress.annotations.nginx\.ingress\.kubernetes\.io/proxy-read-timeout=180'

expect_error "needs dashboard.managed.enabled=true" "${SELF_HOSTED[@]}" --set "${ON}"
expect_error "only works with ingress-nginx" "${HOSTED[@]}" --set "${ON}" --set ingress.className=alb
expect_error "only works with ingress-nginx" "${HOSTED[@]}" --set "${ON}" --set ingress.className=
expect_error "remove it from the ingress annotations" "${HOSTED[@]}" --set "${ON}" \
  --set 'dashboard.ingress.annotations.nginx\.ingress\.kubernetes\.io/whitelist-source-range=0.0.0.0/0'

echo "helm-cloudflare-ingress-template-tests OK"
