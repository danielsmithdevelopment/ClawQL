#!/usr/bin/env bash
# Fail if docs.clawql.com returns X-Robots-Tag (production must stay indexable).
# Needed while clawql-docs-pages-proxy strips pages.dev host-specific noindex —
# a stale proxy or wrong deploy order can silently de-index the canonical host.
#
# Env:
#   CLAWQL_DOCS_HOSTNAME (default: docs.clawql.com)
#   CLAWQL_DOCS_INDEXABLE_PATH (default: /)
set -euo pipefail

HOST="${CLAWQL_DOCS_HOSTNAME:-docs.clawql.com}"
PATH_Q="${CLAWQL_DOCS_INDEXABLE_PATH:-/}"
URL="https://${HOST}${PATH_Q}"

tmp="$(mktemp)"
trap 'rm -f "$tmp"' EXIT

code="$(curl -sS -D "$tmp" -o /dev/null --max-time 30 -w '%{http_code}' "$URL")" || {
  echo "ERROR: could not fetch ${URL}" >&2
  exit 1
}

status_line="$(tr -d '\r' <"$tmp" | head -n1)"
# grep exits 1 when absent — do not fail under pipefail.
robots="$(tr -d '\r' <"$tmp" | grep -i '^x-robots-tag:' | head -n1 | sed 's/^[^:]*:[[:space:]]*//' || true)"

echo "GET ${URL}"
echo "  ${status_line} (curl http_code=${code})"

if [[ ! "$code" =~ ^2[0-9][0-9]$ ]]; then
  echo "ERROR: expected HTTP 2xx from ${HOST}, got ${code}" >&2
  exit 1
fi

if [[ -n "${robots}" ]]; then
  echo "  X-Robots-Tag: ${robots}"
  echo "ERROR: ${HOST} must not send X-Robots-Tag (production indexing depends on the pages-proxy strip)." >&2
  echo "  Check workers/clawql-docs-pages-proxy deletes X-Robots-Tag, and Pages was not deployed ahead of that proxy." >&2
  exit 1
fi
echo "  X-Robots-Tag: (absent) OK"
