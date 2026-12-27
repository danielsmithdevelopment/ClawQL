#!/usr/bin/env bash
# T30b step 4 — Configure ontologiql.com DNS, TLS hardening, Cloudflare
# streaming/long-poll rules, and T41 redirects from clawql.com.
#
# Defaults to --dry-run (read-only plan; makes zero write API calls).
# Pass --apply to mutate Cloudflare. Always pair --apply with --snapshot <file>
# so --rollback <file> can restore prior DNS records cleanly.
#
# Env:
#   CLOUDFLARE_API_TOKEN (required) — Zone Read, Zone DNS Edit, Zone Settings Edit,
#                                     Zone Rulesets Edit (and Pages Write if attaching Pages domains)
#   CLOUDFLARE_API_BASE (default: https://api.cloudflare.com/client/v4)
#   ONTOLOGIQL_APEX_DOMAIN (default: ontologiql.com)
#   LEGACY_APEX_DOMAIN (default: clawql.com)
#   ONTOLOGIQL_LANDING_TARGET (default: clawql-website.pages.dev)
#   ONTOLOGIQL_DOCS_TARGET (default: clawql-docs-astro.pages.dev)
#   ONTOLOGIQL_CLOUD_ORIGIN_TARGET (optional — LB hostname or IP for cloud.ontologiql.com)
#   ONTOLOGIQL_CLOUD_RECORD_TYPE (default: CNAME; set A for IPv4)
#   ONTOLOGIQL_STAGING_ORIGIN_TARGET (optional — LB hostname or IP for staging.ontologiql.com)
#   ONTOLOGIQL_STAGING_RECORD_TYPE (default: CNAME; set A for IPv4)
#   ONTOLOGIQL_LEGACY_CLOUD_ORIGIN_TARGET (default: ONTOLOGIQL_CLOUD_ORIGIN_TARGET)
#   ONTOLOGIQL_DNS_PROXIED (default: true)
#   ONTOLOGIQL_DNS_TTL (default: 1 when proxied, 300 when DNS-only)
#   CLOUDFLARE_ENTERPRISE_STREAMING (default: 0; set 1 on Enterprise zones for response_buffering=off & proxy_read_timeout)
#   CLOUDFLARE_PROXY_READ_TIMEOUT (default: 180; used with CLOUDFLARE_ENTERPRISE_STREAMING=1)
set -euo pipefail

MODE="dry-run"
SNAPSHOT_FILE=""
ROLLBACK_FILE=""
SKIP_DNS=0
SKIP_TLS=0
SKIP_STREAMING=0
SKIP_REDIRECTS=0

usage() {
  cat <<'EOF'
Usage:
  configure-ontologiql-dns-cloudflare.sh [--dry-run] [--snapshot <path>] [--skip-dns] [--skip-tls] [--skip-streaming] [--skip-redirects]
  configure-ontologiql-dns-cloudflare.sh --apply [--snapshot <path>] [--skip-dns] [--skip-tls] [--skip-streaming] [--skip-redirects]
  configure-ontologiql-dns-cloudflare.sh --rollback <snapshot.json>
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run)
      MODE="dry-run"
      shift
      ;;
    --apply)
      MODE="apply"
      shift
      ;;
    --snapshot)
      SNAPSHOT_FILE="${2:-}"
      if [[ -z "${SNAPSHOT_FILE}" ]]; then
        echo "ERROR: --snapshot requires a file path" >&2
        exit 1
      fi
      shift 2
      ;;
    --rollback)
      MODE="rollback"
      ROLLBACK_FILE="${2:-}"
      if [[ -z "${ROLLBACK_FILE}" ]]; then
        echo "ERROR: --rollback requires a snapshot file path" >&2
        exit 1
      fi
      shift 2
      ;;
    --skip-dns)
      SKIP_DNS=1
      shift
      ;;
    --skip-tls)
      SKIP_TLS=1
      shift
      ;;
    --skip-streaming)
      SKIP_STREAMING=1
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

for cmd in curl jq; do
  if ! command -v "${cmd}" >/dev/null 2>&1; then
    echo "ERROR: required command not found: ${cmd}" >&2
    exit 1
  fi
done

TOKEN="${CLOUDFLARE_API_TOKEN:-}"
if [[ -z "${TOKEN// }" ]]; then
  echo "ERROR: CLOUDFLARE_API_TOKEN is required" >&2
  exit 1
fi

API="${CLOUDFLARE_API_BASE:-https://api.cloudflare.com/client/v4}"
API="${API%/}"
APEX="${ONTOLOGIQL_APEX_DOMAIN:-ontologiql.com}"
LEGACY_APEX="${LEGACY_APEX_DOMAIN:-clawql.com}"
LANDING_TARGET="${ONTOLOGIQL_LANDING_TARGET:-clawql-website.pages.dev}"
DOCS_TARGET="${ONTOLOGIQL_DOCS_TARGET:-clawql-docs-astro.pages.dev}"
CLOUD_TARGET="${ONTOLOGIQL_CLOUD_ORIGIN_TARGET:-}"
CLOUD_TYPE="${ONTOLOGIQL_CLOUD_RECORD_TYPE:-CNAME}"
STAGING_TARGET="${ONTOLOGIQL_STAGING_ORIGIN_TARGET:-}"
STAGING_TYPE="${ONTOLOGIQL_STAGING_RECORD_TYPE:-CNAME}"
LEGACY_CLOUD_TARGET="${ONTOLOGIQL_LEGACY_CLOUD_ORIGIN_TARGET:-${CLOUD_TARGET}}"
PROXIED="${ONTOLOGIQL_DNS_PROXIED:-true}"
if [[ "${PROXIED}" != "true" && "${PROXIED}" != "false" ]]; then
  echo "ERROR: ONTOLOGIQL_DNS_PROXIED must be 'true' or 'false'" >&2
  exit 1
fi
if [[ "${PROXIED}" == "true" ]]; then
  DEFAULT_TTL=1
else
  DEFAULT_TTL=300
fi
TTL="${ONTOLOGIQL_DNS_TTL:-${DEFAULT_TTL}}"
if [[ ! "${TTL}" =~ ^[0-9]+$ ]]; then
  echo "ERROR: ONTOLOGIQL_DNS_TTL must be an integer" >&2
  exit 1
fi
ENTERPRISE_STREAMING="${CLOUDFLARE_ENTERPRISE_STREAMING:-0}"
PROXY_READ_TIMEOUT="${CLOUDFLARE_PROXY_READ_TIMEOUT:-180}"
if [[ ! "${PROXY_READ_TIMEOUT}" =~ ^[0-9]+$ ]]; then
  echo "ERROR: CLOUDFLARE_PROXY_READ_TIMEOUT must be an integer" >&2
  exit 1
fi

cf_get() {
  curl -fsS -H "Authorization: Bearer ${TOKEN}" -H "Content-Type: application/json" "${API}$1"
}

cf_write() {
  local method="$1"
  local path="$2"
  local body="${3:-}"
  if [[ "${MODE}" == "dry-run" ]]; then
    echo "  [dry-run] ${method} ${path}"
    if [[ -n "${body}" ]]; then
      printf '            %s\n' "$(printf '%s' "${body}" | jq -c .)"
    fi
    return 0
  fi
  local resp
  if [[ -n "${body}" ]]; then
    resp="$(curl -sS -X "${method}" \
      -H "Authorization: Bearer ${TOKEN}" \
      -H "Content-Type: application/json" \
      -d "${body}" \
      "${API}${path}")"
  else
    resp="$(curl -sS -X "${method}" \
      -H "Authorization: Bearer ${TOKEN}" \
      -H "Content-Type: application/json" \
      "${API}${path}")"
  fi
  if [[ "$(printf '%s' "${resp}" | jq -r '.success // false')" != "true" ]]; then
    echo "ERROR: Cloudflare API ${method} ${path} failed:" >&2
    printf '%s\n' "${resp}" | jq . >&2 || printf '%s\n' "${resp}" >&2
    return 1
  fi
  printf '%s' "${resp}"
}

lookup_zone_id() {
  local domain="$1"
  local resp zid
  resp="$(cf_get "/zones?name=${domain}")"
  zid="$(printf '%s' "${resp}" | jq -r '.result[0].id // empty')"
  if [[ -z "${zid}" || "${zid}" == "null" ]]; then
    echo "ERROR: Cloudflare zone not found for ${domain}" >&2
    return 1
  fi
  printf '%s' "${zid}"
}

upsert_dns_record() {
  local zone_id="$1"
  local rtype="$2"
  local name="$3"
  local content="$4"
  local ttl="$5"
  local proxied="$6"

  local existing existing_id payload
  existing="$(cf_get "/zones/${zone_id}/dns_records?name=${name}&per_page=100")"
  existing_id="$(printf '%s' "${existing}" | jq -r --arg t "${rtype}" '
    [.result[]? | select(.type == $t)][0].id // empty
  ')"

  payload="$(jq -n \
    --arg type "${rtype}" \
    --arg name "${name}" \
    --arg content "${content}" \
    --argjson ttl "${ttl}" \
    --argjson proxied "${proxied}" \
    '{type:$type, name:$name, content:$content, ttl:$ttl, proxied:$proxied}')"

  # Delete conflicting A/AAAA/CNAME of another type when switching record types
  local conflict_ids cid
  conflict_ids="$(printf '%s' "${existing}" | jq -r --arg t "${rtype}" '
    .result[]? | select((.type=="A" or .type=="AAAA" or .type=="CNAME") and .type != $t) | .id
  ')"
  while IFS= read -r cid; do
    [[ -z "${cid}" ]] && continue
    echo "  remove conflicting DNS record ${cid} on ${name}"
    cf_write DELETE "/zones/${zone_id}/dns_records/${cid}" >/dev/null
  done <<<"${conflict_ids}"

  if [[ -n "${existing_id}" ]]; then
    echo "  update ${rtype} ${name} -> ${content} (proxied=${proxied}, ttl=${ttl})"
    cf_write PUT "/zones/${zone_id}/dns_records/${existing_id}" "${payload}" >/dev/null
  else
    echo "  create ${rtype} ${name} -> ${content} (proxied=${proxied}, ttl=${ttl})"
    cf_write POST "/zones/${zone_id}/dns_records" "${payload}" >/dev/null
  fi
}

write_snapshot() {
  local out_file="$1"
  local apex_zone="$2"
  local legacy_zone="$3"
  local apex_records legacy_records
  apex_records="$(cf_get "/zones/${apex_zone}/dns_records?per_page=200" | jq '[.result[]? | {id,type,name,content,ttl,proxied}]')"
  if [[ -n "${legacy_zone}" ]]; then
    legacy_records="$(cf_get "/zones/${legacy_zone}/dns_records?per_page=200" | jq '[.result[]? | {id,type,name,content,ttl,proxied}]')"
  else
    legacy_records="[]"
  fi
  mkdir -p "$(dirname "${out_file}")"
  jq -n \
    --arg captured_at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    --arg apex_domain "${APEX}" \
    --arg apex_zone_id "${apex_zone}" \
    --arg legacy_domain "${LEGACY_APEX}" \
    --arg legacy_zone_id "${legacy_zone}" \
    --argjson apex_records "${apex_records}" \
    --argjson legacy_records "${legacy_records}" \
    '{
      captured_at: $captured_at,
      zones: [
        { domain: $apex_domain, zone_id: $apex_zone_id, records: $apex_records },
        (if $legacy_zone_id != "" then { domain: $legacy_domain, zone_id: $legacy_zone_id, records: $legacy_records } else empty end)
      ]
    }' >"${out_file}"
  echo "Saved DNS snapshot to ${out_file}"
}

if [[ "${MODE}" == "rollback" ]]; then
  if [[ ! -f "${ROLLBACK_FILE}" ]]; then
    echo "ERROR: snapshot file not found: ${ROLLBACK_FILE}" >&2
    exit 1
  fi
  echo "==> Rolling back DNS records from snapshot ${ROLLBACK_FILE}"
  zone_count="$(jq '.zones | length' "${ROLLBACK_FILE}")"
  for ((i = 0; i < zone_count; i++)); do
    z_domain="$(jq -r ".zones[${i}].domain" "${ROLLBACK_FILE}")"
    z_id="$(jq -r ".zones[${i}].zone_id" "${ROLLBACK_FILE}")"
    echo "Zone ${z_domain} (${z_id}):"
    rec_count="$(jq ".zones[${i}].records | length" "${ROLLBACK_FILE}")"
    for ((j = 0; j < rec_count; j++)); do
      rtype="$(jq -r ".zones[${i}].records[${j}].type" "${ROLLBACK_FILE}")"
      rname="$(jq -r ".zones[${i}].records[${j}].name" "${ROLLBACK_FILE}")"
      rcontent="$(jq -r ".zones[${i}].records[${j}].content" "${ROLLBACK_FILE}")"
      rttl="$(jq -r ".zones[${i}].records[${j}].ttl" "${ROLLBACK_FILE}")"
      rproxied="$(jq -r ".zones[${i}].records[${j}].proxied" "${ROLLBACK_FILE}")"
      upsert_dns_record "${z_id}" "${rtype}" "${rname}" "${rcontent}" "${rttl}" "${rproxied}"
    done
  done
  echo "Rollback complete. Verify propagation with scripts/deploy/verify-ontologiql-edge.sh."
  exit 0
fi

echo "==> Mode: ${MODE}"
APEX_ZONE_ID="$(lookup_zone_id "${APEX}")"
echo "    ${APEX} zone_id=${APEX_ZONE_ID}"

LEGACY_ZONE_ID=""
if [[ "${SKIP_REDIRECTS}" == "0" || -n "${LEGACY_CLOUD_TARGET}" ]]; then
  LEGACY_ZONE_ID="$(lookup_zone_id "${LEGACY_APEX}")"
  echo "    ${LEGACY_APEX} zone_id=${LEGACY_ZONE_ID}"
fi

if [[ -n "${SNAPSHOT_FILE}" ]]; then
  write_snapshot "${SNAPSHOT_FILE}" "${APEX_ZONE_ID}" "${LEGACY_ZONE_ID}"
fi

if [[ "${SKIP_DNS}" == "0" ]]; then
  echo "==> 1. DNS records on ${APEX}"
  upsert_dns_record "${APEX_ZONE_ID}" "CNAME" "${APEX}" "${LANDING_TARGET}" "${TTL}" "${PROXIED}"
  upsert_dns_record "${APEX_ZONE_ID}" "CNAME" "www.${APEX}" "${LANDING_TARGET}" "${TTL}" "${PROXIED}"
  upsert_dns_record "${APEX_ZONE_ID}" "CNAME" "docs.${APEX}" "${DOCS_TARGET}" "${TTL}" "${PROXIED}"
  if [[ -n "${CLOUD_TARGET}" ]]; then
    upsert_dns_record "${APEX_ZONE_ID}" "${CLOUD_TYPE}" "cloud.${APEX}" "${CLOUD_TARGET}" "${TTL}" "${PROXIED}"
  else
    echo "  skip cloud.${APEX} (set ONTOLOGIQL_CLOUD_ORIGIN_TARGET to manage)"
  fi
  if [[ -n "${STAGING_TARGET}" ]]; then
    upsert_dns_record "${APEX_ZONE_ID}" "${STAGING_TYPE}" "staging.${APEX}" "${STAGING_TARGET}" "${TTL}" "${PROXIED}"
  else
    echo "  skip staging.${APEX} (set ONTOLOGIQL_STAGING_ORIGIN_TARGET to manage)"
  fi
  if [[ -n "${LEGACY_CLOUD_TARGET}" && -n "${LEGACY_ZONE_ID}" ]]; then
    echo "==> 1b. Route cloud.${LEGACY_APEX} to console origin (middleware serves T41 308 pages + 410 API/MCP)"
    upsert_dns_record "${LEGACY_ZONE_ID}" "${CLOUD_TYPE}" "cloud.${LEGACY_APEX}" "${LEGACY_CLOUD_TARGET}" "${TTL}" "${PROXIED}"
  fi
fi

if [[ "${SKIP_TLS}" == "0" ]]; then
  echo "==> 2. TLS & WebSockets hardening on ${APEX}"
  for kv in \
    "ssl=strict" \
    "always_use_https=on" \
    "min_tls_version=1.2" \
    "tls_1_3=on" \
    "automatic_https_rewrites=on" \
    "websockets=on"; do
    key="${kv%%=*}"
    val="${kv#*=}"
    echo "  setting ${key}=${val}"
    cf_write PATCH "/zones/${APEX_ZONE_ID}/settings/${key}" "$(jq -n --arg v "${val}" '{value:$v}')" >/dev/null
  done
fi

if [[ "${SKIP_STREAMING}" == "0" ]]; then
  echo "==> 3. Cloudflare streaming & long-poll rules on cloud.${APEX} and staging.${APEX}"
  STREAM_EXPR="(http.host eq \"cloud.${APEX}\" or http.host eq \"staging.${APEX}\")"

  # Bypass Cloudflare edge cache so SSE streams (/api/managed/agent-chat/stream, /events/*)
  # and runner 25s long polls are never cached or stalled.
  CACHE_RULESET="$(jq -n --arg expr "${STREAM_EXPR}" '{
    rules: [
      {
        action: "set_cache_settings",
        action_parameters: {
          cache: false
        },
        expression: $expr,
        description: "Ontologiql console/gateway: bypass edge cache for SSE streaming and long polls",
        enabled: true
      }
    ]
  }')"
  echo "  upsert http_request_cache_settings entrypoint ruleset (cache=false)"
  cf_write PUT "/zones/${APEX_ZONE_ID}/rulesets/phases/http_request_cache_settings/entrypoint" "${CACHE_RULESET}" >/dev/null

  # Disable HTML/response rewriters that buffer streamed responses.
  CONFIG_RULESET="$(jq -n --arg expr "${STREAM_EXPR}" '{
    rules: [
      {
        action: "set_config",
        action_parameters: {
          email_obfuscation: false,
          rocket_loader: false,
          polish: "off",
          autominify: {
            html: false,
            css: false,
            js: false
          }
        },
        expression: $expr,
        description: "Ontologiql console/gateway: disable rewriters that buffer SSE/long-poll responses",
        enabled: true
      }
    ]
  }')"
  echo "  upsert http_config_settings entrypoint ruleset (disable rewriters/minifiers)"
  cf_write PUT "/zones/${APEX_ZONE_ID}/rulesets/phases/http_config_settings/entrypoint" "${CONFIG_RULESET}" >/dev/null

  if [[ "${ENTERPRISE_STREAMING}" == "1" ]]; then
    echo "  Enterprise streaming tuning: response_buffering=off, proxy_read_timeout=${PROXY_READ_TIMEOUT}"
    cf_write PATCH "/zones/${APEX_ZONE_ID}/settings/response_buffering" '{"value":"off"}' >/dev/null
    cf_write PATCH "/zones/${APEX_ZONE_ID}/settings/proxy_read_timeout" \
      "$(jq -n --argjson v "${PROXY_READ_TIMEOUT}" '{value:$v}')" >/dev/null
  else
    echo "  note: Enterprise-only response_buffering/proxy_read_timeout skipped (set CLOUDFLARE_ENTERPRISE_STREAMING=1 on Enterprise zones); origin sends 15s SSE keepalive comments + Cache-Control: no-cache, no-transform."
  fi
fi

if [[ "${SKIP_REDIRECTS}" == "0" ]]; then
  echo "==> 4. T41 redirects on ${LEGACY_APEX} (marketing & docs 308 page-by-page; cloud.${LEGACY_APEX} stays on console origin for 308/410)"
  REDIRECT_RULESET="$(jq -n \
    --arg apex "${APEX}" \
    --arg legacy "${LEGACY_APEX}" \
    '{
      rules: [
        {
          action: "redirect",
          action_parameters: {
            from_value: {
              status_code: 308,
              target_url: {
                expression: ("concat(\"https://" + $apex + "\", http.request.uri.path)")
              },
              preserve_query_string: true
            }
          },
          expression: ("(http.host eq \"" + $legacy + "\" or http.host eq \"www." + $legacy + "\")"),
          description: ("T41 redirect " + $legacy + " and www." + $legacy + " -> " + $apex + " (308 page-by-page)"),
          enabled: true
        },
        {
          action: "redirect",
          action_parameters: {
            from_value: {
              status_code: 308,
              target_url: {
                expression: ("concat(\"https://docs." + $apex + "\", http.request.uri.path)")
              },
              preserve_query_string: true
            }
          },
          expression: ("(http.host eq \"docs." + $legacy + "\")"),
          description: ("T41 redirect docs." + $legacy + " -> docs." + $apex + " (308 page-by-page)"),
          enabled: true
        }
      ]
    }')"
  echo "  upsert http_request_dynamic_redirect entrypoint ruleset on ${LEGACY_APEX}"
  cf_write PUT "/zones/${LEGACY_ZONE_ID}/rulesets/phases/http_request_dynamic_redirect/entrypoint" "${REDIRECT_RULESET}" >/dev/null
fi

if [[ "${MODE}" == "dry-run" ]]; then
  echo "Dry-run complete (no changes made). Re-run with --apply --snapshot <file> to apply."
else
  echo "Apply complete. Run scripts/deploy/verify-ontologiql-edge.sh to verify DNS, TLS, and T41 redirects."
fi
