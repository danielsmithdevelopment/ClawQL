#!/usr/bin/env bash
# T30b step 4 — Read-only verification of ontologiql.com DNS, TLS certificates,
# console health + /api/e2e/* 404, and T41 redirects from clawql.com.
set -euo pipefail

STAGING_ONLY=0
SKIP_REDIRECTS=0
MIN_CERT_DAYS="${MIN_CERT_DAYS:-14}"
APEX="${ONTOLOGIQL_APEX_DOMAIN:-ontologiql.com}"
LEGACY_APEX="${LEGACY_APEX_DOMAIN:-clawql.com}"

usage() {
  cat <<'EOF'
Usage:
  verify-ontologiql-edge.sh [--staging-only] [--skip-redirects]
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --staging-only)
      STAGING_ONLY=1
      shift
      ;;
    --skip-redirects)
      SKIP_REDIRECTS=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

for cmd in curl openssl python3; do
  if ! command -v "${cmd}" >/dev/null 2>&1; then
    echo "ERROR: required command not found: ${cmd}" >&2
    exit 1
  fi
done

if [[ ! "${MIN_CERT_DAYS}" =~ ^[0-9]+$ ]]; then
  echo "ERROR: MIN_CERT_DAYS must be a non-negative integer" >&2
  exit 1
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR}"' EXIT

check_tls_cert() {
  local host="$1"
  local end_date days_left
  end_date="$(
    openssl s_client -servername "${host}" -connect "${host}:443" </dev/null 2>/dev/null \
      | openssl x509 -noout -enddate 2>/dev/null \
      | sed 's/^notAfter=//'
  )"
  if [[ -z "${end_date}" ]]; then
    echo "FAIL: could not retrieve TLS certificate for ${host}:443" >&2
    return 1
  fi
  days_left="$(
    python3 - "${end_date}" <<'PY'
import datetime, email.utils, sys
dt = email.utils.parsedate_to_datetime(sys.argv[1])
if dt.tzinfo is None:
    dt = dt.replace(tzinfo=datetime.timezone.utc)
now = datetime.datetime.now(datetime.timezone.utc)
print(int((dt - now).total_seconds() // 86400))
PY
  )"
  if (( days_left < MIN_CERT_DAYS )); then
    echo "FAIL: TLS cert for ${host} expires in ${days_left} days (< ${MIN_CERT_DAYS}d; notAfter=${end_date})" >&2
    return 1
  fi
  echo "OK: TLS ${host} valid (${days_left} days remaining; notAfter=${end_date})"
}

check_console_host() {
  local base="$1"
  local health_body="${TMP_DIR}/health.json"
  local status_body="${TMP_DIR}/status.json"
  local code

  code="$(curl -sS --max-time 10 -o "${health_body}" -w '%{http_code}' "${base}/api/k8s/health" || echo "000")"
  if [[ "${code}" != "200" ]]; then
    echo "FAIL: ${base}/api/k8s/health -> HTTP ${code}" >&2
    return 1
  fi
  python3 - "${health_body}" <<'PY'
import json, sys
data = json.load(open(sys.argv[1], encoding="utf-8"))
if data.get("syncAllowed") is not False:
    raise SystemExit(f"Expected syncAllowed=false, got {data!r}")
PY

  code="$(curl -sS --max-time 10 -o "${status_body}" -w '%{http_code}' "${base}/api/status" || echo "000")"
  if [[ "${code}" != "200" ]]; then
    echo "FAIL: ${base}/api/status -> HTTP ${code}" >&2
    return 1
  fi
  python3 - "${status_body}" <<'PY'
import json, sys
data = json.load(open(sys.argv[1], encoding="utf-8"))
if data.get("console") is not True or data.get("ok") is not True:
    raise SystemExit(f"Expected console=true and ok=true, got {data!r}")
PY

  for path in /api/e2e/control /api/e2e/reset /api/e2e/scenario /api/e2e/audit; do
    code="$(curl -sS --max-time 10 -o /dev/null -w '%{http_code}' "${base}${path}" || echo "000")"
    if [[ "${code}" != "404" ]]; then
      echo "FAIL: ${base}${path} returned HTTP ${code} (expected 404)" >&2
      return 1
    fi
  done
  echo "OK: console ${base} healthy (syncAllowed=false, /api/status ok, /api/e2e/* 404)"
}

check_redirect() {
  local url="$1"
  local expected_loc="$2"
  local hdr="${TMP_DIR}/redir.hdr"
  local code loc
  code="$(curl -sS --max-time 10 -D "${hdr}" -o /dev/null -w '%{http_code}' "${url}" || echo "000")"
  loc="$(grep -i '^location:' "${hdr}" | head -n1 | sed -E 's/^[Ll]ocation:[[:space:]]*//; s/\r$//')"
  if [[ "${code}" != "308" && "${code}" != "301" ]]; then
    echo "FAIL: ${url} returned HTTP ${code} (expected 308 -> ${expected_loc})" >&2
    return 1
  fi
  if [[ "${loc}" != "${expected_loc}" ]]; then
    echo "FAIL: ${url} Location='${loc}' (expected '${expected_loc}')" >&2
    return 1
  fi
  echo "OK: redirect ${url} -> ${code} ${loc}"
}

check_gone_no_redirect() {
  local url="$1"
  local expected_origin="$2"
  local hdr="${TMP_DIR}/gone.hdr"
  local code
  code="$(curl -sS --max-time 10 -D "${hdr}" -o /dev/null -w '%{http_code}' "${url}" || echo "000")"
  if [[ "${code}" != "410" ]]; then
    echo "FAIL: ${url} returned HTTP ${code} (expected 410 Gone without redirect)" >&2
    return 1
  fi
  if grep -qi '^location:' "${hdr}"; then
    echo "FAIL: ${url} included Location header on 410 (must never redirect API/MCP keys)" >&2
    return 1
  fi
  if ! grep -qiE "^x-ontologiql-origin:[[:space:]]*${expected_origin}" "${hdr}"; then
    echo "FAIL: ${url} missing x-ontologiql-origin: ${expected_origin}" >&2
    return 1
  fi
  echo "OK: ${url} -> 410 Gone (x-ontologiql-origin=${expected_origin}, no redirect)"
}

if [[ "${STAGING_ONLY}" == "1" ]]; then
  check_tls_cert "staging.${APEX}"
  check_console_host "https://staging.${APEX}"
  echo "verify-ontologiql-edge (staging) OK"
  exit 0
fi

for host in "${APEX}" "docs.${APEX}" "cloud.${APEX}" "staging.${APEX}"; do
  check_tls_cert "${host}"
done

check_console_host "https://cloud.${APEX}"

if [[ "${SKIP_REDIRECTS}" == "0" ]]; then
  check_tls_cert "${LEGACY_APEX}"
  check_tls_cert "docs.${LEGACY_APEX}"
  check_tls_cert "cloud.${LEGACY_APEX}"
  check_redirect "https://${LEGACY_APEX}/pricing?ref=legacy" "https://${APEX}/pricing?ref=legacy"
  check_redirect "https://docs.${LEGACY_APEX}/getting-started/" "https://docs.${APEX}/getting-started/"
  check_redirect "https://cloud.${LEGACY_APEX}/login" "https://cloud.${APEX}/login"
  check_gone_no_redirect "https://cloud.${LEGACY_APEX}/api/managed/status" "https://cloud.${APEX}"
  check_gone_no_redirect "https://cloud.${LEGACY_APEX}/mcp" "https://cloud.${APEX}"
fi

echo "verify-ontologiql-edge OK"
