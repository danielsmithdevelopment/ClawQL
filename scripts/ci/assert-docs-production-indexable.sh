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

headers="$(curl -sS -D - -o /dev/null --max-time 30 "$URL")" || {
  echo "ERROR: could not fetch ${URL}" >&2
  exit 1
}

status="$(printf '%s\n' "$headers" | head -n1)"
robots="$(printf '%s\n' "$headers" | tr -d '\r' | awk 'BEGIN{IGNORECASE=1} /^x-robots-tag:/ {sub(/^[^:]+:[[:space:]]*/,""); print; exit}')"

echo "GET ${URL}"
echo "  ${status}"
if [[ -n "${robots}" ]]; then
  echo "  X-Robots-Tag: ${robots}"
  echo "ERROR: ${HOST} must not send X-Robots-Tag (production indexing depends on the pages-proxy strip)." >&2
  echo "  Check workers/clawql-docs-pages-proxy deletes X-Robots-Tag, and Pages was not deployed ahead of that proxy." >&2
  exit 1
fi
echo "  X-Robots-Tag: (absent) OK"
