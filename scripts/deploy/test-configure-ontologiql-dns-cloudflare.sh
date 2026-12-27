#!/usr/bin/env bash
# Automated mock-Cloudflare-API tests for scripts/deploy/configure-ontologiql-dns-cloudflare.sh:
# verifies --dry-run makes zero writes, --apply --snapshot configures DNS, TLS strict,
# streaming/long-poll rulesets, and T41 308 redirects (excluding cloud.clawql.com API/MCP),
# and --rollback restores the captured snapshot.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="${ROOT}/scripts/deploy/configure-ontologiql-dns-cloudflare.sh"

TMP_DIR="$(mktemp -d)"
SERVER_PID=""
cleanup() {
  if [[ -n "${SERVER_PID}" ]]; then
    kill "${SERVER_PID}" >/dev/null 2>&1 || true
    wait "${SERVER_PID}" >/dev/null 2>&1 || true
  fi
  rm -rf "${TMP_DIR}"
}
trap cleanup EXIT

REQ_LOG="${TMP_DIR}/requests.jsonl"
PORT_FILE="${TMP_DIR}/cf-port"
: >"${REQ_LOG}"

python3 - "${REQ_LOG}" "${PORT_FILE}" <<'PY' &
import http.server, json, socketserver, sys, urllib.parse

req_log = sys.argv[1]
port_path = sys.argv[2]

ZONES = {
    "ontologiql.com": "zone-ontologiql",
    "clawql.com": "zone-clawql",
}

RECORDS = {
    "zone-ontologiql": [
        {"id": "rec-old-apex", "type": "A", "name": "ontologiql.com", "content": "192.0.2.10", "ttl": 300, "proxied": False},
    ],
    "zone-clawql": [
        {"id": "rec-old-cloud", "type": "CNAME", "name": "cloud.clawql.com", "content": "old-lb.example.com", "ttl": 300, "proxied": True},
    ],
}

class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        pass
    def _record(self, method, path, body):
        with open(req_log, "a", encoding="utf-8") as f:
            f.write(json.dumps({"method": method, "path": path, "body": body}) + "\n")
    def _send(self, payload, status=200):
        raw = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(raw)
    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        qs = urllib.parse.parse_qs(parsed.query)
        self._record("GET", self.path, None)
        if parsed.path == "/client/v4/zones":
            name = (qs.get("name") or [""])[0]
            zid = ZONES.get(name)
            res = [{"id": zid, "name": name}] if zid else []
            self._send({"success": True, "result": res})
            return
        for zid, recs in RECORDS.items():
            if parsed.path == f"/client/v4/zones/{zid}/dns_records":
                name_filter = (qs.get("name") or [None])[0]
                matched = [r for r in recs if not name_filter or r["name"] == name_filter]
                self._send({"success": True, "result": matched})
                return
        self._send({"success": False, "errors": [{"message": f"not found: {self.path}"}]}, 404)
    def _handle_write(self, method):
        length = int(self.headers.get("Content-Length") or "0")
        raw = self.rfile.read(length).decode("utf-8") if length > 0 else ""
        body = json.loads(raw) if raw else None
        self._record(method, self.path, body)
        self._send({"success": True, "result": body or {}})
    def do_POST(self): self._handle_write("POST")
    def do_PUT(self): self._handle_write("PUT")
    def do_PATCH(self): self._handle_write("PATCH")
    def do_DELETE(self): self._handle_write("DELETE")

with socketserver.TCPServer(("127.0.0.1", 0), Handler) as httpd:
    with open(port_path, "w", encoding="utf-8") as f:
        f.write(str(httpd.server_address[1]))
    httpd.serve_forever()
PY
SERVER_PID=$!

for _ in $(seq 1 50); do
  [[ -s "${PORT_FILE}" ]] && break
  sleep 0.1
done
PORT="$(cat "${PORT_FILE}")"
API_BASE="http://127.0.0.1:${PORT}/client/v4"

# (a) --dry-run makes ZERO write calls
: >"${REQ_LOG}"
CLOUDFLARE_API_TOKEN="test-token" \
  CLOUDFLARE_API_BASE="${API_BASE}" \
  ONTOLOGIQL_CLOUD_ORIGIN_TARGET="prod-lb.ontologiql.internal" \
  ONTOLOGIQL_STAGING_ORIGIN_TARGET="staging-lb.ontologiql.internal" \
  bash "${SCRIPT}" --dry-run >/dev/null

python3 - "${REQ_LOG}" <<'PY'
import json, sys
reqs = [json.loads(line) for line in open(sys.argv[1], encoding="utf-8") if line.strip()]
writes = [r for r in reqs if r["method"] != "GET"]
assert not writes, f"expected zero write calls in --dry-run, saw {writes}"
PY
echo "OK: --dry-run makes zero write API calls"

# (b) --apply --snapshot writes snapshot, configures DNS, TLS, streaming rules, and T41 redirects
SNAPSHOT="${TMP_DIR}/pre-cutover.json"
: >"${REQ_LOG}"
CLOUDFLARE_API_TOKEN="test-token" \
  CLOUDFLARE_API_BASE="${API_BASE}" \
  ONTOLOGIQL_CLOUD_ORIGIN_TARGET="prod-lb.ontologiql.internal" \
  ONTOLOGIQL_STAGING_ORIGIN_TARGET="staging-lb.ontologiql.internal" \
  CLOUDFLARE_ENTERPRISE_STREAMING="1" \
  CLOUDFLARE_PROXY_READ_TIMEOUT="180" \
  bash "${SCRIPT}" --apply --snapshot "${SNAPSHOT}" >/dev/null

python3 - "${REQ_LOG}" "${SNAPSHOT}" <<'PY'
import json, sys

reqs = [json.loads(line) for line in open(sys.argv[1], encoding="utf-8") if line.strip()]
snap = json.load(open(sys.argv[2], encoding="utf-8"))

assert len(snap["zones"]) == 2, f"expected 2 zones in snapshot, got {snap}"
assert snap["zones"][0]["domain"] == "ontologiql.com"
assert snap["zones"][0]["records"][0]["content"] == "192.0.2.10"
assert snap["zones"][1]["domain"] == "clawql.com"
assert snap["zones"][1]["records"][0]["content"] == "old-lb.example.com"

# Check DNS record writes
dns_writes = [r for r in reqs if r["method"] in ("POST", "PUT") and "/dns_records" in r["path"]]
written_hosts = {(r["body"]["name"], r["body"]["content"]) for r in dns_writes}
for expected in [
    ("ontologiql.com", "clawql-website.pages.dev"),
    ("www.ontologiql.com", "clawql-website.pages.dev"),
    ("docs.ontologiql.com", "clawql-docs-astro.pages.dev"),
    ("cloud.ontologiql.com", "prod-lb.ontologiql.internal"),
    ("staging.ontologiql.com", "staging-lb.ontologiql.internal"),
    ("cloud.clawql.com", "prod-lb.ontologiql.internal"),
]:
    assert expected in written_hosts, f"missing DNS upsert {expected}; got {written_hosts}"

# Conflicting A record on ontologiql.com must have been deleted
deletes = [r["path"] for r in reqs if r["method"] == "DELETE"]
assert "/client/v4/zones/zone-ontologiql/dns_records/rec-old-apex" in deletes, f"missing conflicting A delete: {deletes}"

# Check TLS + WebSockets + Enterprise streaming settings
settings = {
    r["path"].rsplit("/settings/", 1)[1]: r["body"]["value"]
    for r in reqs
    if r["method"] == "PATCH" and "/settings/" in r["path"]
}
assert settings["ssl"] == "strict"
assert settings["always_use_https"] == "on"
assert settings["min_tls_version"] == "1.2"
assert settings["tls_1_3"] == "on"
assert settings["websockets"] == "on"
assert settings["response_buffering"] == "off"
assert settings["proxy_read_timeout"] == 180

# Check cache-bypass and config rulesets on ontologiql.com
cache_rules = [r["body"]["rules"] for r in reqs if r["path"].endswith("/http_request_cache_settings/entrypoint")]
assert len(cache_rules) == 1 and cache_rules[0][0]["action_parameters"]["cache"] is False
assert "cloud.ontologiql.com" in cache_rules[0][0]["expression"]
assert "staging.ontologiql.com" in cache_rules[0][0]["expression"]

cfg_rules = [r["body"]["rules"] for r in reqs if r["path"].endswith("/http_config_settings/entrypoint")]
assert len(cfg_rules) == 1
assert cfg_rules[0][0]["action_parameters"]["rocket_loader"] is False
assert cfg_rules[0][0]["action_parameters"]["email_obfuscation"] is False

# Check T41 redirect ruleset on clawql.com — must cover apex/www/docs and NEVER cloud.clawql.com
redir_reqs = [r for r in reqs if r["path"].endswith("/http_request_dynamic_redirect/entrypoint")]
assert len(redir_reqs) == 1 and "zone-clawql" in redir_reqs[0]["path"]
rules = redir_reqs[0]["body"]["rules"]
assert len(rules) == 2
for rule in rules:
    assert rule["action_parameters"]["from_value"]["status_code"] == 308
    assert rule["action_parameters"]["from_value"]["preserve_query_string"] is True
    assert "cloud.clawql.com" not in rule["expression"], "cloud.clawql.com must NOT have blanket edge redirect (middleware returns 410 for API/MCP)"
PY
echo "OK: --apply --snapshot configures DNS, TLS strict, streaming bypass/no-buffering, and T41 redirects"

# (c) --rollback restores captured DNS records from snapshot
: >"${REQ_LOG}"
CLOUDFLARE_API_TOKEN="test-token" \
  CLOUDFLARE_API_BASE="${API_BASE}" \
  bash "${SCRIPT}" --rollback "${SNAPSHOT}" >/dev/null

python3 - "${REQ_LOG}" <<'PY'
import json, sys
reqs = [json.loads(line) for line in open(sys.argv[1], encoding="utf-8") if line.strip()]
restored = {(r["body"]["name"], r["body"]["type"], r["body"]["content"]) for r in reqs if r["method"] in ("POST", "PUT") and "/dns_records" in r["path"]}
assert ("ontologiql.com", "A", "192.0.2.10") in restored, f"missing apex rollback: {restored}"
assert ("cloud.clawql.com", "CNAME", "old-lb.example.com") in restored, f"missing legacy cloud rollback: {restored}"
PY
echo "OK: --rollback restores DNS records from snapshot"

echo "test-configure-ontologiql-dns-cloudflare OK"
