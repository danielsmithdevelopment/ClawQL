#!/usr/bin/env bash
# Attach docs.clawql.com as a native Cloudflare Pages custom domain and point
# DNS at the Pages project (preferred end-state). Requires Zone DNS Edit on
# CLOUDFLARE_API_TOKEN. Until that permission exists, use
# deploy-docs-pages-proxy.sh instead.
#
# After this script succeeds, traffic hits Pages with Host=docs.clawql.com, so
# the host-specific `_headers` rule `https://:project.pages.dev/*` no longer
# matches production. The clawql-docs-pages-proxy Worker (and its
# X-Robots-Tag delete) is then unused — leave CLAWQL_REMOVE_DOCS_PROXY=1
# (default) so the proxy domain/route is detached; do not keep the strip
# around “just in case.”
#
# Env:
#   CLOUDFLARE_API_TOKEN (required) — needs Pages Write + Zone DNS Edit
#   CLOUDFLARE_ACCOUNT_ID (required)
#   CLAWQL_DOCS_HOSTNAME (default: docs.clawql.com)
#   CLAWQL_DOCS_ASTRO_PAGES_PROJECT (default: clawql-docs-astro)
#   CLAWQL_DOCS_PAGES_PROXY_WORKER (default: clawql-docs-pages-proxy)
#   CLAWQL_REMOVE_DOCS_PROXY (default: 1) — detach Workers domain/route for proxy
set -euo pipefail

TOKEN="${CLOUDFLARE_API_TOKEN:-}"
ACCOUNT_ID="${CLOUDFLARE_ACCOUNT_ID:-}"
HOST="${CLAWQL_DOCS_HOSTNAME:-docs.clawql.com}"
PROJECT="${CLAWQL_DOCS_ASTRO_PAGES_PROJECT:-clawql-docs-astro}"
PROXY="${CLAWQL_DOCS_PAGES_PROXY_WORKER:-clawql-docs-pages-proxy}"
REMOVE_PROXY="${CLAWQL_REMOVE_DOCS_PROXY:-1}"
APEX="${HOST#*.}"
[[ "$APEX" == "$HOST" ]] && APEX="clawql.com"
API="https://api.cloudflare.com/client/v4"
PAGES_TARGET="${PROJECT}.pages.dev"

if [[ -z "${TOKEN// }" || -z "${ACCOUNT_ID// }" ]]; then
  echo "ERROR: CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are required."
  exit 1
fi

if ! command -v jq >/dev/null 2>&1; then
  echo "ERROR: jq required"
  exit 1
fi

cf() {
  curl -sS -H "Authorization: Bearer ${TOKEN}" -H "Content-Type: application/json" "$@"
}

ZONE_ID="$(cf "${API}/zones?name=${APEX}" | jq -r '.result[0].id // empty')"
if [[ -z "$ZONE_ID" ]]; then
  echo "ERROR: zone not found for ${APEX}"
  exit 1
fi

if [[ "$REMOVE_PROXY" == "1" ]]; then
  echo "==> Detach Workers custom domain / routes for ${HOST} (proxy ${PROXY} → Pages)"
  DOMAINS="$(cf "${API}/accounts/${ACCOUNT_ID}/workers/domains")"
  echo "$DOMAINS" | jq -c --arg h "$HOST" --arg s "$PROXY" \
    '.result[]? | select(.hostname == $h and .service == $s)' | while IFS= read -r row; do
    did="$(echo "$row" | jq -r .id)"
    echo "    deleting workers domain ${did} (${PROXY})"
    cf -X DELETE "${API}/accounts/${ACCOUNT_ID}/workers/domains/${did}" >/dev/null || true
  done
  ROUTES="$(cf "${API}/zones/${ZONE_ID}/workers/routes")"
  echo "$ROUTES" | jq -c --arg h "$HOST" --arg s "$PROXY" \
    '.result[]? | select(.pattern == ($h + "/*") and .script == $s)' | while IFS= read -r row; do
    rid="$(echo "$row" | jq -r .id)"
    echo "    deleting workers route ${rid} (${PROXY})"
    cf -X DELETE "${API}/zones/${ZONE_ID}/workers/routes/${rid}" >/dev/null || true
  done
fi

echo "==> Attach Pages custom domain ${HOST} → ${PROJECT}"
EXISTING="$(cf "${API}/accounts/${ACCOUNT_ID}/pages/projects/${PROJECT}/domains")"
if echo "$EXISTING" | jq -e --arg h "$HOST" '.result[]? | select(.name == $h)' >/dev/null 2>&1; then
  echo "    domain already attached"
else
  RESP="$(cf -X POST "${API}/accounts/${ACCOUNT_ID}/pages/projects/${PROJECT}/domains" \
    -d "$(jq -n --arg name "$HOST" '{name:$name}')")"
  if [[ "$(echo "$RESP" | jq -r '.success')" != "true" ]]; then
    echo "$RESP" | jq .
    echo "ERROR: Pages domain attach failed"
    exit 1
  fi
  echo "    attached (status=$(echo "$RESP" | jq -r '.result.status'))"
fi

echo "==> Ensure proxied CNAME ${HOST} → ${PAGES_TARGET}"
RECORDS="$(cf "${API}/zones/${ZONE_ID}/dns_records?name=${HOST}&per_page=100")"
if [[ "$(echo "$RECORDS" | jq -r '.success')" != "true" ]]; then
  echo "$RECORDS" | jq .
  echo "ERROR: DNS list failed — CLOUDFLARE_API_TOKEN needs Zone DNS Edit (and usually Zone Read)."
  echo "  Manual: CNAME ${HOST} → ${PAGES_TARGET} (proxied), then re-run."
  exit 1
fi

HAS_PAGES="$(echo "$RECORDS" | jq -r --arg t "$PAGES_TARGET" '
  [.result[]? | select(.type=="CNAME" and (.content==$t or .content==($t+".")))] | length
')"
if [[ "$HAS_PAGES" == "0" ]]; then
  # Remove conflicting A/AAAA/CNAME for this hostname.
  echo "$RECORDS" | jq -c '.result[]? | select(.type=="A" or .type=="AAAA" or .type=="CNAME")' | while IFS= read -r row; do
    rid="$(echo "$row" | jq -r .id)"
    echo "    deleting conflicting DNS $(echo "$row" | jq -r '.type + " " + .content') (${rid})"
    cf -X DELETE "${API}/zones/${ZONE_ID}/dns_records/${rid}" >/dev/null || true
  done
  RESP="$(cf -X POST "${API}/zones/${ZONE_ID}/dns_records" \
    -d "$(jq -n --arg name "$HOST" --arg content "$PAGES_TARGET" \
      '{type:"CNAME",name:$name,content:$content,ttl:1,proxied:true}')")"
  if [[ "$(echo "$RESP" | jq -r '.success')" != "true" ]]; then
    echo "$RESP" | jq .
    echo "ERROR: could not create CNAME ${HOST} → ${PAGES_TARGET}"
    exit 1
  fi
  echo "    created CNAME"
else
  echo "    Pages CNAME already present"
fi

echo "Done. Prefer probing after cert validation finishes:"
echo "  curl -sS https://${HOST}/api/health"
