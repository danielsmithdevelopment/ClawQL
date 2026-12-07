#!/usr/bin/env bash
# Deploy the docs.clawql.com → clawql-docs-astro.pages.dev edge proxy Worker and
# attach the production hostname (Workers custom domain + zone route).
#
# Use this when CLOUDFLARE_API_TOKEN can manage Workers/Pages but lacks
# Zone DNS Edit (native Pages custom-domain CNAME). Prefer a real Pages
# domain once DNS Edit is available — see ensure-docs-clawql-pages-domain.sh.
#
# Env:
#   CLOUDFLARE_API_TOKEN (required)
#   CLOUDFLARE_ACCOUNT_ID (required)
#   CLAWQL_DOCS_HOSTNAME (default: docs.clawql.com)
#   CLAWQL_DOCS_ASTRO_PAGES_PROJECT (default: clawql-docs-astro)
#   CLAWQL_DOCS_PAGES_PROXY_WORKER (default: clawql-docs-pages-proxy)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

TOKEN="${CLOUDFLARE_API_TOKEN:-}"
ACCOUNT_ID="${CLOUDFLARE_ACCOUNT_ID:-}"
HOST="${CLAWQL_DOCS_HOSTNAME:-docs.clawql.com}"
PAGES_PROJECT="${CLAWQL_DOCS_ASTRO_PAGES_PROJECT:-clawql-docs-astro}"
WORKER="${CLAWQL_DOCS_PAGES_PROXY_WORKER:-clawql-docs-pages-proxy}"
APEX="${HOST#*.}"
[[ "$APEX" == "$HOST" ]] && APEX="clawql.com"
API="https://api.cloudflare.com/client/v4"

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

echo "==> Deploy Worker ${WORKER}"
(
  cd "${ROOT}/workers/clawql-docs-pages-proxy"
  npx --yes wrangler@4 deploy
)

echo "==> Resolve zone for ${APEX}"
ZONE_ID="$(cf "${API}/zones?name=${APEX}" | jq -r '.result[0].id // empty')"
if [[ -z "$ZONE_ID" ]]; then
  echo "ERROR: zone not found for ${APEX}"
  exit 1
fi

echo "==> Attach Workers custom domain ${HOST} → ${WORKER} (override if needed)"
BODY="$(jq -n --arg h "$HOST" --arg z "$ZONE_ID" --arg s "$WORKER" \
  '{hostname:$h, zone_id:$z, service:$s, environment:"production", override_existing_origin:true}')"
RESP="$(cf -X PUT "${API}/accounts/${ACCOUNT_ID}/workers/domains" -d "$BODY")"
if [[ "$(echo "$RESP" | jq -r '.success')" != "true" ]]; then
  echo "$RESP" | jq .
  echo "ERROR: failed to attach Workers custom domain"
  exit 1
fi
echo "    domain: $(echo "$RESP" | jq -r '.result.hostname') → $(echo "$RESP" | jq -r '.result.service')"

echo "==> Ensure zone route ${HOST}/* → ${WORKER}"
ROUTES="$(cf "${API}/zones/${ZONE_ID}/workers/routes")"
while IFS= read -r row; do
  [[ -z "$row" ]] && continue
  rid="$(echo "$row" | jq -r .id)"
  script="$(echo "$row" | jq -r .script)"
  if [[ "$script" == "$WORKER" ]]; then
    echo "    route already points at ${WORKER}: ${rid}"
    continue
  fi
  echo "    replacing route ${rid} (${script})"
  DEL="$(cf -X DELETE "${API}/zones/${ZONE_ID}/workers/routes/${rid}")"
  if [[ "$(echo "$DEL" | jq -r '.success')" != "true" ]]; then
    echo "$DEL" | jq .
    echo "ERROR: failed to delete workers route ${rid} — refusing to POST a duplicate pattern"
    exit 1
  fi
done < <(echo "$ROUTES" | jq -c --arg h "$HOST" '.result[]? | select(.pattern == ($h + "/*"))')
HAS="$(cf "${API}/zones/${ZONE_ID}/workers/routes" | jq -r --arg h "$HOST" --arg s "$WORKER" \
  '[.result[]? | select(.pattern == ($h + "/*") and .script == $s)] | length')"
if [[ "$HAS" == "0" ]]; then
  POST="$(cf -X POST "${API}/zones/${ZONE_ID}/workers/routes" \
    -d "$(jq -n --arg p "${HOST}/*" --arg s "$WORKER" '{pattern:$p, script:$s}')")"
  if [[ "$(echo "$POST" | jq -r '.success')" != "true" ]]; then
    echo "$POST" | jq .
    echo "ERROR: failed to create workers route ${HOST}/* → ${WORKER}"
    exit 1
  fi
  echo "    created route $(echo "$POST" | jq -r '.result.id // "?"')"
fi

echo "Done. ${HOST} serves Astro Pages (${PAGES_PROJECT}) via ${WORKER}."
echo "Probe: curl -sS https://${HOST}/api/health"
echo "Markdown: curl -sS -H 'Accept: text/markdown' https://${HOST}/agent-setup/"
