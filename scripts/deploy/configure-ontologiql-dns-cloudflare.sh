#!/usr/bin/env bash
# T30b step 4 — Configure ontologiql.com DNS, TLS hardening, Cloudflare
# streaming/long-poll rules, and T41 redirects from clawql.com.
#
# Defaults to --dry-run (read-only plan; makes zero write API calls).
# --apply REQUIRES --snapshot <file> and captures DNS records (by exact ID),
# zone TLS/SSL settings, and existing Cloudflare rulesets before mutating.
# Rulesets are always fetched first and merged non-destructively so unrelated
# pre-existing rules are preserved verbatim; only rules tagged with
# `ontologiql_managed_*` / `[ontologiql-managed:*]` are added or updated.
# --rollback <snapshot.json> rolls back ONLY what this script changed: deletes
# newly created DNS records by exact ID, restores modified/deleted DNS records
# from `.changes`, restores modified TLS/SSL settings and managed rulesets, and
# lists any other DNS differences added/modified/removed externally since the
# snapshot without touching them.
#
# Env:
#   CLOUDFLARE_API_TOKEN (required) — Zone Read, Zone DNS Edit, Zone Settings Edit,
#                                     Zone Rulesets Edit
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
  configure-ontologiql-dns-cloudflare.sh --apply --snapshot <path> [--skip-dns] [--skip-tls] [--skip-streaming] [--skip-redirects]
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

if [[ "${MODE}" == "apply" && -z "${SNAPSHOT_FILE// }" ]]; then
  echo "ERROR: --apply requires --snapshot <file> so DNS records, rulesets, and TLS settings can be rolled back." >&2
  usage >&2
  exit 1
fi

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

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR}"' EXIT

cf_get() {
  local resp
  resp="$(curl -fsS -H "Authorization: Bearer ${TOKEN}" -H "Content-Type: application/json" "${API}$1")"
  if [[ "$(printf '%s' "${resp}" | jq -r '.success // false')" != "true" ]]; then
    echo "ERROR: Cloudflare API GET $1 failed:" >&2
    printf '%s\n' "${resp}" | jq . >&2 || printf '%s\n' "${resp}" >&2
    return 1
  fi
  printf '%s' "${resp}"
}

# Fetch an entrypoint ruleset. HTTP 404 means the phase has no entrypoint yet
# (safe to treat as empty). Any other error fails closed so we never overwrite
# an existing ruleset due to an auth/network/API failure.
cf_get_ruleset_or_empty() {
  local zone_id="$1"
  local phase="$2"
  local body_file="${TMP_DIR}/ruleset-${zone_id}-${phase}.json"
  local code
  code="$(curl -sS -o "${body_file}" -w '%{http_code}' \
    -H "Authorization: Bearer ${TOKEN}" \
    -H "Content-Type: application/json" \
    "${API}/zones/${zone_id}/rulesets/phases/${phase}/entrypoint")"
  if [[ "${code}" == "404" ]]; then
    printf '{"existed":false,"ruleset_id":"","rules":[]}'
    return 0
  fi
  if [[ "${code}" != "200" ]]; then
    echo "ERROR: Cloudflare API GET /zones/${zone_id}/rulesets/phases/${phase}/entrypoint returned HTTP ${code}" >&2
    cat "${body_file}" >&2 || true
    return 1
  fi
  if [[ "$(jq -r '.success // false' "${body_file}")" != "true" ]]; then
    echo "ERROR: Cloudflare API GET ruleset ${phase} returned success=false:" >&2
    cat "${body_file}" >&2 || true
    return 1
  fi
  jq -c '{
    existed: true,
    ruleset_id: (.result.id // ""),
    rules: [(.result.rules // [])[] | del(.last_updated, .version)]
  }' "${body_file}"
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

# Delete a DNS record by ID during rollback (404 treated as already deleted).
cf_delete_dns_if_exists() {
  local zone_id="$1"
  local record_id="$2"
  local body_file="${TMP_DIR}/del-${record_id}.json"
  local code
  code="$(curl -sS -X DELETE -o "${body_file}" -w '%{http_code}' \
    -H "Authorization: Bearer ${TOKEN}" \
    -H "Content-Type: application/json" \
    "${API}/zones/${zone_id}/dns_records/${record_id}")"
  if [[ "${code}" == "404" ]]; then
    return 0
  fi
  if [[ "${code}" != "200" ]] || [[ "$(jq -r '.success // false' "${body_file}")" != "true" ]]; then
    echo "ERROR: failed to delete DNS record ${record_id} in zone ${zone_id} (HTTP ${code}):" >&2
    cat "${body_file}" >&2 || true
    return 1
  fi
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

list_zone_dns_records() {
  local zone_id="$1"
  cf_get "/zones/${zone_id}/dns_records?per_page=500" | jq -c '[
    .result[]? | {
      id,
      type,
      name,
      content,
      ttl,
      proxied,
      priority,
      comment,
      tags
    } | with_entries(select(.value != null))
  ]'
}

dns_record_write_payload() {
  local record_json="$1"
  printf '%s' "${record_json}" | jq -c '
    {type, name, content, ttl, proxied, priority, comment, tags}
    | with_entries(select(.value != null))
  '
}

snapshot_append_change() {
  local field="$1"
  local entry_json="$2"
  [[ -z "${SNAPSHOT_FILE}" || "${MODE}" != "apply" ]] && return 0
  local tmp_snap="${SNAPSHOT_FILE}.tmp.$$"
  jq --arg field "${field}" --argjson entry "${entry_json}" \
    '.changes[$field] = ((.changes[$field] // []) + [$entry])' \
    "${SNAPSHOT_FILE}" >"${tmp_snap}"
  mv "${tmp_snap}" "${SNAPSHOT_FILE}"
}

# Non-destructive merge of managed rules into an existing Cloudflare ruleset.
# Preserves every unrelated existing rule in its original relative order and
# updates/appends ONLY rules managed by Ontologiql (matched by deterministic
# `ref` prefix `ontologiql_managed_` or `[ontologiql-managed:` description tag).
merge_ruleset_rules() {
  local existing_rules_json="$1"
  local managed_rules_json="$2"
  jq -cn \
    --argjson existing "${existing_rules_json}" \
    --argjson managed "${managed_rules_json}" '
    def managed_key:
      if ((.ref // "") | startswith("ontologiql_managed_")) then
        .ref
      elif ((.description // "") | test("^\\[ontologiql-managed:[^\\]]+\\]")) then
        ((.description | capture("^\\[ontologiql-managed:(?<k>[^\\]]+)\\]")).k)
      else
        null
      end;

    def key_for($r): ($r | managed_key);

    # Build lookup from managed key (both ref and tag) -> desired rule
    (reduce $managed[] as $m ({};
      (if ($m.ref // "") != "" then .[$m.ref] = $m else . end)
      | (if (($m.description // "") | test("^\\[ontologiql-managed:[^\\]]+\\]")) then
          .[(($m.description | capture("^\\[ontologiql-managed:(?<k>[^\\]]+)\\]")).k)] = $m
        else . end)
    )) as $by_key
    |
    # Replace matching existing managed rules in place; keep unrelated rules untouched
    (reduce $existing[] as $e ({rules: [], seen_refs: []};
      (key_for($e)) as $k
      | if $k != null and ($by_key[$k] != null) then
          ($by_key[$k]) as $desired
          | if (.seen_refs | index($desired.ref)) != null then
              .
            else
              .rules += [($desired + (if ($e.id // "") != "" then {id: $e.id} else {} end))]
              | .seen_refs += [$desired.ref]
            end
        else
          .rules += [$e]
        end
    )) as $merged
    |
    # Append any managed rules that were not already in the existing ruleset
    $merged.rules + [
      $managed[] as $m
      | select(($merged.seen_refs | index($m.ref)) == null)
      | $m
    ]
  '
}

apply_merged_ruleset() {
  local zone_id="$1"
  local domain="$2"
  local phase="$3"
  local managed_rules_json="$4"

  local current_json existing_rules merged_rules payload resp returned_managed
  current_json="$(cf_get_ruleset_or_empty "${zone_id}" "${phase}")"
  existing_rules="$(printf '%s' "${current_json}" | jq -c '.rules')"
  merged_rules="$(merge_ruleset_rules "${existing_rules}" "${managed_rules_json}")"
  payload="$(jq -cn --argjson rules "${merged_rules}" '{rules: $rules}')"

  local existing_count merged_count
  existing_count="$(printf '%s' "${existing_rules}" | jq 'length')"
  merged_count="$(printf '%s' "${merged_rules}" | jq 'length')"
  echo "  merge ${phase} on ${domain} (existing=${existing_count}, merged=${merged_count})"

  if [[ "${MODE}" == "dry-run" ]]; then
    cf_write PUT "/zones/${zone_id}/rulesets/phases/${phase}/entrypoint" "${payload}"
    return 0
  fi

  resp="$(cf_write PUT "/zones/${zone_id}/rulesets/phases/${phase}/entrypoint" "${payload}")"
  returned_managed="$(printf '%s' "${resp}" | jq -c '
    {
      ruleset_id: (.result.id // ""),
      rules: [
        (.result.rules // [])[]
        | select(
            ((.ref // "") | startswith("ontologiql_managed_"))
            or ((.description // "") | startswith("[ontologiql-managed:"))
          )
        | {id: (.id // ""), ref: (.ref // ""), description: (.description // "")}
      ]
    }
  ')"
  snapshot_append_change "managed_rules" "$(jq -cn \
    --arg zone_id "${zone_id}" \
    --arg domain "${domain}" \
    --arg phase "${phase}" \
    --argjson info "${returned_managed}" \
    '{zone_id:$zone_id, domain:$domain, phase:$phase, ruleset_id:$info.ruleset_id, rules:$info.rules}')"
}

upsert_dns_record() {
  local zone_id="$1"
  local domain="$2"
  local rtype="$3"
  local name="$4"
  local content="$5"
  local ttl="$6"
  local proxied="$7"

  local existing existing_rec existing_id payload resp created_id
  existing="$(cf_get "/zones/${zone_id}/dns_records?name=${name}&per_page=100")"
  existing_rec="$(printf '%s' "${existing}" | jq -c --arg t "${rtype}" '
    [.result[]? | select(.type == $t)][0] // empty
  ')"
  existing_id="$(printf '%s' "${existing_rec}" | jq -r '.id // empty' 2>/dev/null || true)"

  payload="$(jq -n \
    --arg type "${rtype}" \
    --arg name "${name}" \
    --arg content "${content}" \
    --argjson ttl "${ttl}" \
    --argjson proxied "${proxied}" \
    '{type:$type, name:$name, content:$content, ttl:$ttl, proxied:$proxied}')"

  # Delete conflicting A/AAAA/CNAME of another type when switching record types
  # (never touches TXT, MX, NS, CAA, SRV, or other non-address records).
  local conflicts row cid
  conflicts="$(printf '%s' "${existing}" | jq -c --arg t "${rtype}" '
    .result[]?
    | select((.type=="A" or .type=="AAAA" or .type=="CNAME") and .type != $t)
    | {id, type, name, content, ttl, proxied, priority, comment, tags}
    | with_entries(select(.value != null))
  ')"
  while IFS= read -r row; do
    [[ -z "${row}" ]] && continue
    cid="$(printf '%s' "${row}" | jq -r '.id')"
    echo "  remove conflicting DNS record ${cid} on ${name}"
    if [[ "${MODE}" == "dry-run" ]]; then
      cf_write DELETE "/zones/${zone_id}/dns_records/${cid}"
    else
      cf_write DELETE "/zones/${zone_id}/dns_records/${cid}" >/dev/null
      snapshot_append_change "deleted_dns_records" "$(jq -cn \
        --arg zone_id "${zone_id}" \
        --arg domain "${domain}" \
        --argjson previous "${row}" \
        '{zone_id:$zone_id, domain:$domain, previous:$previous}')"
    fi
  done <<<"${conflicts}"

  if [[ -n "${existing_id}" ]]; then
    echo "  update ${rtype} ${name} -> ${content} (id=${existing_id}, proxied=${proxied}, ttl=${ttl})"
    if [[ "${MODE}" == "dry-run" ]]; then
      cf_write PUT "/zones/${zone_id}/dns_records/${existing_id}" "${payload}"
    else
      local prev_clean
      prev_clean="$(printf '%s' "${existing_rec}" | jq -c '
        {id, type, name, content, ttl, proxied, priority, comment, tags}
        | with_entries(select(.value != null))
      ')"
      cf_write PUT "/zones/${zone_id}/dns_records/${existing_id}" "${payload}" >/dev/null
      snapshot_append_change "modified_dns_records" "$(jq -cn \
        --arg zone_id "${zone_id}" \
        --arg domain "${domain}" \
        --arg id "${existing_id}" \
        --argjson previous "${prev_clean}" \
        '{zone_id:$zone_id, domain:$domain, id:$id, previous:$previous}')"
    fi
  else
    echo "  create ${rtype} ${name} -> ${content} (proxied=${proxied}, ttl=${ttl})"
    if [[ "${MODE}" == "dry-run" ]]; then
      cf_write POST "/zones/${zone_id}/dns_records" "${payload}"
    else
      resp="$(cf_write POST "/zones/${zone_id}/dns_records" "${payload}")"
      created_id="$(printf '%s' "${resp}" | jq -r '.result.id // empty')"
      if [[ -z "${created_id}" ]]; then
        echo "ERROR: Cloudflare POST /zones/${zone_id}/dns_records did not return result.id for ${name}" >&2
        return 1
      fi
      snapshot_append_change "created_dns_records" "$(jq -cn \
        --arg zone_id "${zone_id}" \
        --arg domain "${domain}" \
        --arg id "${created_id}" \
        --arg type "${rtype}" \
        --arg name "${name}" \
        --arg content "${content}" \
        '{zone_id:$zone_id, domain:$domain, id:$id, type:$type, name:$name, content:$content}')"
    fi
  fi
}

read_zone_settings_snapshot() {
  local zone_id="$1"
  shift
  local obj="{}" key val
  for key in "$@"; do
    val="$(cf_get "/zones/${zone_id}/settings/${key}" | jq -c '.result.value')"
    obj="$(printf '%s' "${obj}" | jq -c --arg k "${key}" --argjson v "${val}" '.[$k] = $v')"
  done
  printf '%s' "${obj}"
}

write_snapshot() {
  local out_file="$1"
  local apex_zone="$2"
  local legacy_zone="$3"

  local apex_records legacy_records
  apex_records="$(list_zone_dns_records "${apex_zone}")"

  local apex_setting_keys=(
    ssl
    always_use_https
    min_tls_version
    tls_1_3
    automatic_https_rewrites
    websockets
  )
  if [[ "${ENTERPRISE_STREAMING}" == "1" ]]; then
    apex_setting_keys+=(response_buffering proxy_read_timeout)
  fi

  local apex_settings="{}"
  if [[ "${SKIP_TLS}" == "0" || "${ENTERPRISE_STREAMING}" == "1" ]]; then
    apex_settings="$(read_zone_settings_snapshot "${apex_zone}" "${apex_setting_keys[@]}")"
  fi

  local apex_rulesets="{}"
  if [[ "${SKIP_STREAMING}" == "0" ]]; then
    local rs_cache rs_cfg
    rs_cache="$(cf_get_ruleset_or_empty "${apex_zone}" "http_request_cache_settings")"
    rs_cfg="$(cf_get_ruleset_or_empty "${apex_zone}" "http_config_settings")"
    apex_rulesets="$(jq -cn \
      --argjson cache "${rs_cache}" \
      --argjson cfg "${rs_cfg}" \
      '{http_request_cache_settings: $cache, http_config_settings: $cfg}')"
  fi

  local legacy_zone_obj="null"
  if [[ -n "${legacy_zone}" ]]; then
    legacy_records="$(list_zone_dns_records "${legacy_zone}")"
    local legacy_rulesets="{}"
    if [[ "${SKIP_REDIRECTS}" == "0" ]]; then
      local rs_redir
      rs_redir="$(cf_get_ruleset_or_empty "${legacy_zone}" "http_request_dynamic_redirect")"
      legacy_rulesets="$(jq -cn --argjson redir "${rs_redir}" '{http_request_dynamic_redirect: $redir}')"
    fi
    legacy_zone_obj="$(jq -cn \
      --arg domain "${LEGACY_APEX}" \
      --arg zone_id "${legacy_zone}" \
      --argjson records "${legacy_records}" \
      --argjson rulesets "${legacy_rulesets}" \
      '{domain:$domain, zone_id:$zone_id, records:$records, settings:{}, rulesets:$rulesets}')"
  fi

  mkdir -p "$(dirname "${out_file}")"
  jq -n \
    --arg captured_at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    --arg apex_domain "${APEX}" \
    --arg apex_zone_id "${apex_zone}" \
    --argjson apex_records "${apex_records}" \
    --argjson apex_settings "${apex_settings}" \
    --argjson apex_rulesets "${apex_rulesets}" \
    --argjson legacy_zone "${legacy_zone_obj}" \
    '{
      version: 2,
      captured_at: $captured_at,
      zones: (
        [
          {
            domain: $apex_domain,
            zone_id: $apex_zone_id,
            records: $apex_records,
            settings: $apex_settings,
            rulesets: $apex_rulesets
          }
        ] + (if $legacy_zone != null then [$legacy_zone] else [] end)
      ),
      changes: {
        created_dns_records: [],
        modified_dns_records: [],
        deleted_dns_records: [],
        modified_settings: [],
        managed_rules: []
      }
    }' >"${out_file}"
  echo "Saved full snapshot (DNS, rulesets, TLS settings) to ${out_file}"
}

if [[ "${MODE}" == "rollback" ]]; then
  if [[ ! -f "${ROLLBACK_FILE}" ]]; then
    echo "ERROR: snapshot file not found: ${ROLLBACK_FILE}" >&2
    exit 1
  fi
  echo "==> Rolling back ONLY changes made by this script from ${ROLLBACK_FILE}"

  # 1. Delete ONLY DNS records newly created by this script (by exact record ID)
  created_records_json="$(jq -c '(.changes.created_dns_records // .changes.dns_created // [])' "${ROLLBACK_FILE}")"
  created_count="$(printf '%s' "${created_records_json}" | jq 'length')"
  for ((i = 0; i < created_count; i++)); do
    z_id="$(printf '%s' "${created_records_json}" | jq -r ".[${i}].zone_id")"
    rec_id="$(printf '%s' "${created_records_json}" | jq -r ".[${i}].id")"
    rname="$(printf '%s' "${created_records_json}" | jq -r ".[${i}].name")"
    rtype="$(printf '%s' "${created_records_json}" | jq -r ".[${i}].type")"
    echo "  delete created DNS record ${rec_id} (${rtype} ${rname})"
    cf_delete_dns_if_exists "${z_id}" "${rec_id}"
  done

  # 2. Restore ONLY DNS records modified by this script (by exact record ID)
  modified_records_json="$(jq -c '(.changes.modified_dns_records // .changes.dns_updated // [])' "${ROLLBACK_FILE}")"
  mod_count="$(printf '%s' "${modified_records_json}" | jq 'length')"
  for ((i = 0; i < mod_count; i++)); do
    z_id="$(printf '%s' "${modified_records_json}" | jq -r ".[${i}].zone_id")"
    rec_id="$(printf '%s' "${modified_records_json}" | jq -r ".[${i}].id")"
    prev_json="$(printf '%s' "${modified_records_json}" | jq -c ".[${i}].previous")"
    payload="$(dns_record_write_payload "${prev_json}")"
    rname="$(printf '%s' "${prev_json}" | jq -r '.name')"
    rtype="$(printf '%s' "${prev_json}" | jq -r '.type')"
    echo "  restore modified DNS record ${rec_id} (${rtype} ${rname})"
    cf_write PUT "/zones/${z_id}/dns_records/${rec_id}" "${payload}" >/dev/null
  done

  # 3. Re-create ONLY DNS records deleted by this script (track new IDs so the
  #    external-diff report below does not flag our own restored records)
  recreated_ids_file="${TMP_DIR}/recreated-ids.json"
  printf '[]\n' >"${recreated_ids_file}"
  deleted_records_json="$(jq -c '(.changes.deleted_dns_records // .changes.dns_deleted // [])' "${ROLLBACK_FILE}")"
  del_count="$(printf '%s' "${deleted_records_json}" | jq 'length')"
  for ((i = 0; i < del_count; i++)); do
    z_id="$(printf '%s' "${deleted_records_json}" | jq -r ".[${i}].zone_id")"
    prev_json="$(printf '%s' "${deleted_records_json}" | jq -c ".[${i}].previous")"
    payload="$(dns_record_write_payload "${prev_json}")"
    rname="$(printf '%s' "${prev_json}" | jq -r '.name')"
    rtype="$(printf '%s' "${prev_json}" | jq -r '.type')"
    rcontent="$(printf '%s' "${prev_json}" | jq -r '.content')"
    echo "  re-create deleted DNS record (${rtype} ${rname} -> ${rcontent})"
    resp="$(cf_write POST "/zones/${z_id}/dns_records" "${payload}")"
    new_id="$(printf '%s' "${resp}" | jq -r '.result.id // empty')"
    if [[ -n "${new_id}" ]]; then
      tmp_ids="${recreated_ids_file}.tmp"
      jq --arg zid "${z_id}" --arg id "${new_id}" '. + [{zone_id:$zid, id:$id}]' "${recreated_ids_file}" >"${tmp_ids}"
      mv "${tmp_ids}" "${recreated_ids_file}"
    fi
  done

  # 4. Restore TLS/SSL settings modified by this script, restore managed rulesets,
  #    and report (WITHOUT touching) any external DNS differences since snapshot.
  zone_count="$(jq '(.zones // []) | length' "${ROLLBACK_FILE}")"
  for ((i = 0; i < zone_count; i++)); do
    z_domain="$(jq -r ".zones[${i}].domain" "${ROLLBACK_FILE}")"
    z_id="$(jq -r ".zones[${i}].zone_id" "${ROLLBACK_FILE}")"
    echo "Zone ${z_domain} (${z_id}):"

    # Restore ONLY TLS/SSL/WebSockets settings recorded as modified by this script
    # (fallback to snapshotted settings only if .changes.modified_settings is absent).
    mod_settings_for_zone="$(jq -c --arg zid "${z_id}" '
      [(.changes.modified_settings // [])[] | select(.zone_id == $zid)]
    ' "${ROLLBACK_FILE}")"
    mod_settings_count="$(printf '%s' "${mod_settings_for_zone}" | jq 'length')"
    if [[ "${mod_settings_count}" -gt 0 ]]; then
      for ((s_idx = 0; s_idx < mod_settings_count; s_idx++)); do
        skey="$(printf '%s' "${mod_settings_for_zone}" | jq -r ".[${s_idx}].key")"
        sval="$(printf '%s' "${mod_settings_for_zone}" | jq -c ".[${s_idx}].previous_value")"
        [[ "${sval}" == "null" ]] && continue
        echo "  restore setting ${skey}=${sval}"
        cf_write PATCH "/zones/${z_id}/settings/${skey}" "$(jq -cn --argjson v "${sval}" '{value:$v}')" >/dev/null
      done
    else
      setting_keys="$(jq -r "(.zones[${i}].settings // {}) | keys[]" "${ROLLBACK_FILE}")"
      while IFS= read -r skey; do
        [[ -z "${skey}" ]] && continue
        sval="$(jq -c ".zones[${i}].settings[\"${skey}\"]" "${ROLLBACK_FILE}")"
        echo "  restore setting ${skey}=${sval}"
        cf_write PATCH "/zones/${z_id}/settings/${skey}" "$(jq -cn --argjson v "${sval}" '{value:$v}')" >/dev/null
      done <<<"${setting_keys}"
    fi

    # Restore rulesets for phases modified by this script by removing only our
    # managed rules from the live ruleset (and restoring any pre-existing managed
    # rules from the snapshot), so any unrelated custom rules added after --apply
    # are also preserved.
    managed_phases="$(jq -r --arg zid "${z_id}" '
      ([(.changes.managed_rules // [])[] | select(.zone_id == $zid) | .phase]
       + ((.zones[] | select(.zone_id == $zid) | .rulesets // {}) | keys))
      | unique[]
    ' "${ROLLBACK_FILE}")"
    while IFS= read -r phase; do
      [[ -z "${phase}" ]] && continue
      live_rs="$(cf_get_ruleset_or_empty "${z_id}" "${phase}")"
      live_rules="$(printf '%s' "${live_rs}" | jq -c '.rules')"
      snap_managed_rules="$(jq -c --arg p "${phase}" '
        [
          (.zones['"${i}"'].rulesets[$p].rules // [])[]
          | select(
              ((.ref // "") | startswith("ontologiql_managed_"))
              or ((.description // "") | startswith("[ontologiql-managed:"))
            )
        ]
      ' "${ROLLBACK_FILE}")"
      restored_rules="$(jq -cn \
        --argjson live "${live_rules}" \
        --argjson snap_managed "${snap_managed_rules}" '
        [
          $live[]
          | select(
              (((.ref // "") | startswith("ontologiql_managed_")) | not)
              and (((.description // "") | startswith("[ontologiql-managed:")) | not)
            )
        ] + $snap_managed
      ')"
      restored_count="$(printf '%s' "${restored_rules}" | jq 'length')"
      echo "  restore ruleset ${phase} (${restored_count} rule(s))"
      cf_write PUT "/zones/${z_id}/rulesets/phases/${phase}/entrypoint" \
        "$(jq -cn --argjson rules "${restored_rules}" '{rules:$rules}')" >/dev/null
    done <<<"${managed_phases}"

    # Read-only comparison: list any other DNS differences since the snapshot
    # (records added, modified, or removed externally) WITHOUT touching them!
    live_records="$(list_zone_dns_records "${z_id}")"
    snap_records="$(jq -c ".zones[${i}].records // []" "${ROLLBACK_FILE}")"
    touched_ids="$(jq -cn \
      --arg zid "${z_id}" \
      --argjson created "${created_records_json}" \
      --argjson modified "${modified_records_json}" \
      --argjson deleted "${deleted_records_json}" \
      --slurpfile recreated "${recreated_ids_file}" '
      (
        [$created[] | select(.zone_id == $zid) | .id]
        + [$modified[] | select(.zone_id == $zid) | .id]
        + [$deleted[] | select(.zone_id == $zid) | .previous.id]
        + [($recreated[0] // [])[] | select(.zone_id == $zid) | .id]
      ) | map(select(. != null and . != "")) | unique
    ')"

    diff_lines="$(jq -rn \
      --argjson snap "${snap_records}" \
      --argjson live "${live_records}" \
      --argjson touched "${touched_ids}" '
      def norm:
        {type, name, content, ttl, proxied, priority, comment, tags}
        | with_entries(select(.value != null));
      ($touched | map({(.): true}) | add // {}) as $tmap
      | ($snap | map({(.id): .}) | add // {}) as $smap
      | ($live | map({(.id): .}) | add // {}) as $lmap
      | (
          # External additions: present in live, absent from snapshot, not created by rollback
          [
            $live[]
            | select(($tmap[.id] // false) | not)
            | select($smap[.id] == null)
            | "  [external-added] \(.id) \(.type) \(.name) -> \(.content) (untouched)"
          ]
          # External modifications: present in both snapshot and live, not touched by script, payload differs
          + [
            $snap[]
            | select(($tmap[.id] // false) | not)
            | . as $s
            | ($lmap[$s.id]) as $l
            | select($l != null and (($s | norm) != ($l | norm)))
            | "  [external-modified] \($s.id) \($s.type) \($s.name): snapshot=\($s.content) | live=\($l.content) (untouched)"
          ]
          # External removals: present in snapshot, not touched by script, absent from live
          + [
            $snap[]
            | select(($tmap[.id] // false) | not)
            | select($lmap[.id] == null)
            | "  [external-removed] \(.id) \(.type) \(.name) -> \(.content) (untouched)"
          ]
        )[]
    ')"

    if [[ -n "${diff_lines}" ]]; then
      echo "  Other DNS differences since snapshot (left untouched):"
      printf '%s\n' "${diff_lines}"
    else
      echo "  No other DNS differences since snapshot."
    fi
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
  upsert_dns_record "${APEX_ZONE_ID}" "${APEX}" "CNAME" "${APEX}" "${LANDING_TARGET}" "${TTL}" "${PROXIED}"
  upsert_dns_record "${APEX_ZONE_ID}" "${APEX}" "CNAME" "www.${APEX}" "${LANDING_TARGET}" "${TTL}" "${PROXIED}"
  upsert_dns_record "${APEX_ZONE_ID}" "${APEX}" "CNAME" "docs.${APEX}" "${DOCS_TARGET}" "${TTL}" "${PROXIED}"
  if [[ -n "${CLOUD_TARGET}" ]]; then
    upsert_dns_record "${APEX_ZONE_ID}" "${APEX}" "${CLOUD_TYPE}" "cloud.${APEX}" "${CLOUD_TARGET}" "${TTL}" "${PROXIED}"
  else
    echo "  skip cloud.${APEX} (set ONTOLOGIQL_CLOUD_ORIGIN_TARGET to manage)"
  fi
  if [[ -n "${STAGING_TARGET}" ]]; then
    upsert_dns_record "${APEX_ZONE_ID}" "${APEX}" "${STAGING_TYPE}" "staging.${APEX}" "${STAGING_TARGET}" "${TTL}" "${PROXIED}"
  else
    echo "  skip staging.${APEX} (set ONTOLOGIQL_STAGING_ORIGIN_TARGET to manage)"
  fi
  if [[ -n "${LEGACY_CLOUD_TARGET}" && -n "${LEGACY_ZONE_ID}" ]]; then
    echo "==> 1b. Route cloud.${LEGACY_APEX} to console origin (middleware serves T41 308 pages + 410 API/MCP)"
    upsert_dns_record "${LEGACY_ZONE_ID}" "${LEGACY_APEX}" "${CLOUD_TYPE}" "cloud.${LEGACY_APEX}" "${LEGACY_CLOUD_TARGET}" "${TTL}" "${PROXIED}"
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
    if [[ "${MODE}" == "dry-run" ]]; then
      cf_write PATCH "/zones/${APEX_ZONE_ID}/settings/${key}" "$(jq -cn --arg v "${val}" '{value:$v}')"
    else
      prev_val="$(jq -c ".zones[0].settings[\"${key}\"] // null" "${SNAPSHOT_FILE}")"
      cf_write PATCH "/zones/${APEX_ZONE_ID}/settings/${key}" "$(jq -cn --arg v "${val}" '{value:$v}')" >/dev/null
      snapshot_append_change "modified_settings" "$(jq -cn \
        --arg zone_id "${APEX_ZONE_ID}" \
        --arg domain "${APEX}" \
        --arg key "${key}" \
        --argjson previous_value "${prev_val}" \
        --arg new_value "${val}" \
        '{zone_id:$zone_id, domain:$domain, key:$key, previous_value:$previous_value, new_value:$new_value}')"
    fi
  done
fi

if [[ "${SKIP_STREAMING}" == "0" ]]; then
  echo "==> 3. Cloudflare streaming & long-poll rules on cloud.${APEX} and staging.${APEX}"
  STREAM_EXPR="(http.host eq \"cloud.${APEX}\" or http.host eq \"staging.${APEX}\")"

  CACHE_MANAGED_RULES="$(jq -cn --arg expr "${STREAM_EXPR}" '[
    {
      ref: "ontologiql_managed_cache_bypass",
      action: "set_cache_settings",
      action_parameters: {
        cache: false
      },
      expression: $expr,
      description: "[ontologiql-managed:cache-bypass] Ontologiql console/gateway: bypass edge cache for SSE streaming and long polls",
      enabled: true
    }
  ]')"
  apply_merged_ruleset "${APEX_ZONE_ID}" "${APEX}" "http_request_cache_settings" "${CACHE_MANAGED_RULES}"

  CONFIG_MANAGED_RULES="$(jq -cn --arg expr "${STREAM_EXPR}" '[
    {
      ref: "ontologiql_managed_config_no_rewriters",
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
      description: "[ontologiql-managed:config-no-rewriters] Ontologiql console/gateway: disable rewriters that buffer SSE/long-poll responses",
      enabled: true
    }
  ]')"
  apply_merged_ruleset "${APEX_ZONE_ID}" "${APEX}" "http_config_settings" "${CONFIG_MANAGED_RULES}"

  if [[ "${ENTERPRISE_STREAMING}" == "1" ]]; then
    echo "  Enterprise streaming tuning: response_buffering=off, proxy_read_timeout=${PROXY_READ_TIMEOUT}"
    if [[ "${MODE}" == "dry-run" ]]; then
      cf_write PATCH "/zones/${APEX_ZONE_ID}/settings/response_buffering" '{"value":"off"}'
      cf_write PATCH "/zones/${APEX_ZONE_ID}/settings/proxy_read_timeout" \
        "$(jq -cn --argjson v "${PROXY_READ_TIMEOUT}" '{value:$v}')"
    else
      prev_buf="$(jq -c '.zones[0].settings["response_buffering"] // null' "${SNAPSHOT_FILE}")"
      cf_write PATCH "/zones/${APEX_ZONE_ID}/settings/response_buffering" '{"value":"off"}' >/dev/null
      snapshot_append_change "modified_settings" "$(jq -cn \
        --arg zone_id "${APEX_ZONE_ID}" \
        --arg domain "${APEX}" \
        --arg key "response_buffering" \
        --argjson previous_value "${prev_buf}" \
        --arg new_value "off" \
        '{zone_id:$zone_id, domain:$domain, key:$key, previous_value:$previous_value, new_value:$new_value}')"

      prev_to="$(jq -c '.zones[0].settings["proxy_read_timeout"] // null' "${SNAPSHOT_FILE}")"
      cf_write PATCH "/zones/${APEX_ZONE_ID}/settings/proxy_read_timeout" \
        "$(jq -cn --argjson v "${PROXY_READ_TIMEOUT}" '{value:$v}')" >/dev/null
      snapshot_append_change "modified_settings" "$(jq -cn \
        --arg zone_id "${APEX_ZONE_ID}" \
        --arg domain "${APEX}" \
        --arg key "proxy_read_timeout" \
        --argjson previous_value "${prev_to}" \
        --argjson new_value "${PROXY_READ_TIMEOUT}" \
        '{zone_id:$zone_id, domain:$domain, key:$key, previous_value:$previous_value, new_value:$new_value}')"
    fi
  else
    echo "  note: Enterprise-only response_buffering/proxy_read_timeout skipped (set CLOUDFLARE_ENTERPRISE_STREAMING=1 on Enterprise zones); origin sends 15s SSE keepalive comments + Cache-Control: no-cache, no-transform."
  fi
fi

if [[ "${SKIP_REDIRECTS}" == "0" ]]; then
  echo "==> 4. T41 redirects on ${LEGACY_APEX} (marketing & docs 308 page-by-page; cloud.${LEGACY_APEX} stays on console origin for 308/410)"
  REDIRECT_MANAGED_RULES="$(jq -cn \
    --arg apex "${APEX}" \
    --arg legacy "${LEGACY_APEX}" \
    '[
      {
        ref: "ontologiql_managed_t41_redirect_apex",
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
        description: ("[ontologiql-managed:t41-redirect-apex] T41 redirect " + $legacy + " and www." + $legacy + " -> " + $apex + " (308 page-by-page)"),
        enabled: true
      },
      {
        ref: "ontologiql_managed_t41_redirect_docs",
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
        description: ("[ontologiql-managed:t41-redirect-docs] T41 redirect docs." + $legacy + " -> docs." + $apex + " (308 page-by-page)"),
        enabled: true
      }
    ]')"
  apply_merged_ruleset "${LEGACY_ZONE_ID}" "${LEGACY_APEX}" "http_request_dynamic_redirect" "${REDIRECT_MANAGED_RULES}"
fi

if [[ "${MODE}" == "dry-run" ]]; then
  echo "Dry-run complete (no changes made). Re-run with --apply --snapshot <file> to apply."
else
  echo "Apply complete. Snapshot recorded at ${SNAPSHOT_FILE}. Run scripts/deploy/verify-ontologiql-edge.sh to verify DNS, TLS, and T41 redirects."
fi
