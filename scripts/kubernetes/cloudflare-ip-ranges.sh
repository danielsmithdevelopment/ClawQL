#!/usr/bin/env bash
# Compare the Cloudflare address list in the chart with the one Cloudflare publishes.
#
#   scripts/kubernetes/cloudflare-ip-ranges.sh           # exit 1 and show the difference
#   scripts/kubernetes/cloudflare-ip-ranges.sh --write   # update the file in the chart
#
# Reads a public list. Needs no Cloudflare account, token or cluster.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
FILE="${ROOT}/manifests/charts/clawql-mcp/files/cloudflare-ip-ranges.txt"
URL="${CLOUDFLARE_IPS_URL:-https://api.cloudflare.com/client/v4/ips}"

published="$(curl -fsS --max-time 20 "${URL}" | python3 -c '
import ipaddress, json, sys
body = json.load(sys.stdin)
ranges = body["result"]["ipv4_cidrs"] + body["result"]["ipv6_cidrs"]
# A broken or empty answer must never replace the list: it would lock everybody out, or let everybody in.
if body.get("success") is not True or not body["result"]["ipv4_cidrs"] or not body["result"]["ipv6_cidrs"]:
    sys.exit("unexpected answer from Cloudflare")
for each in ranges:
    if ipaddress.ip_network(each).prefixlen < 8:
        sys.exit(f"refusing the very large range {each}")
print("\n".join(ranges))
')"

if difference="$(diff <(grep -v '^#' "${FILE}" | sort) <(sort <<<"${published}"))"; then
  echo "OK: the chart has Cloudflare's current address list"
  exit 0
fi
echo "Difference (< chart, > Cloudflare):"
echo "${difference}"
if [[ "${1:-}" != "--write" ]]; then
  echo "FAIL: run $0 --write, then upgrade the release" >&2
  exit 1
fi
{ grep '^#' "${FILE}"; echo "${published}"; } >"${FILE}.new"
mv "${FILE}.new" "${FILE}"
echo "Updated ${FILE}"
