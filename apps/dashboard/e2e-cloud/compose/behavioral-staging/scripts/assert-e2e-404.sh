#!/usr/bin/env bash
# Fail if any /api/e2e/* path returns non-404 on the console under test.
# Proves CLAWQL_E2E_HARNESS is absent / harness compiled out.
set -euo pipefail

ORIGIN="${CLAWQL_CONSOLE_ORIGIN:-${CLAWQL_STAGING_CONSOLE_URL:-}}"
if [[ -z "${ORIGIN}" ]]; then
  echo "assert-e2e-404: CLAWQL_CONSOLE_ORIGIN unset — skip (console profile not up)"
  exit 0
fi

ORIGIN="${ORIGIN%/}"
FAILED=0
for path in /api/e2e/control /api/e2e/reset /api/e2e/scenario /api/e2e/audit; do
  code="$(curl -sS -o /dev/null -w '%{http_code}' "${ORIGIN}${path}" || echo "000")"
  echo "${path} → ${code}"
  if [[ "${code}" != "404" ]]; then
    echo "ERROR: expected 404 for ${path}, got ${code}" >&2
    FAILED=1
  fi
done

if [[ "${FAILED}" -ne 0 ]]; then
  exit 1
fi
echo "assert-e2e-404: ok"
