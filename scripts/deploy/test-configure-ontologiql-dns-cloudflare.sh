#!/usr/bin/env bash
# Automated stateful mock-Cloudflare-API tests for
# scripts/deploy/configure-ontologiql-dns-cloudflare.sh:
#   - --apply without --snapshot fails closed with zero API calls
#   - --dry-run makes zero write API calls
#   - --apply --snapshot merges rulesets non-destructively (100% preserving
#     pre-existing custom cache, config, and redirect rules), records DNS IDs,
#     rulesets, and TLS settings in the snapshot, and preserves multi-record
#     DNS entries sharing the same name (TXT, MX)
#   - Re-running --apply is idempotent (updates managed rules in place without
#     duplicating them or touching custom rules)
#   - --rollback restores pre-existing rulesets, TLS/SSL settings, modified DNS
#     records by exact ID, and deleted multi-record DNS sets while deleting
#     newly created records by exact ID (including multi-TXT same-name sets)
#   - GET ruleset API error (HTTP 500) fails closed without wiping rules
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
STATE_DUMP="${TMP_DIR}/state.json"
PORT_FILE="${TMP_DIR}/cf-port"
CONTROL_FILE="${TMP_DIR}/control.json"
: >"${REQ_LOG}"
printf '{"fail_ruleset_get":false}\n' >"${CONTROL_FILE}"

python3 - "${REQ_LOG}" "${STATE_DUMP}" "${PORT_FILE}" "${CONTROL_FILE}" <<'PY' &
import copy, http.server, json, socketserver, sys, urllib.parse

req_log = sys.argv[1]
state_dump = sys.argv[2]
port_path = sys.argv[3]
control_path = sys.argv[4]

ZONES = {
    "ontologiql.com": "zone-ontologiql",
    "clawql.com": "zone-clawql",
}

STATE = {
    "next_rec_id": 1,
    "next_rule_id": 1,
    "records": {
        "zone-ontologiql": [
            {"id": "rec-a-1", "type": "A", "name": "ontologiql.com", "content": "192.0.2.10", "ttl": 300, "proxied": False},
            {"id": "rec-a-2", "type": "A", "name": "ontologiql.com", "content": "192.0.2.11", "ttl": 300, "proxied": False},
            {"id": "rec-txt-spf", "type": "TXT", "name": "ontologiql.com", "content": "v=spf1 include:_spf.example.com ~all", "ttl": 300, "proxied": False},
            {"id": "rec-txt-verify", "type": "TXT", "name": "ontologiql.com", "content": "google-site-verification=abc123", "ttl": 300, "proxied": False},
            {"id": "rec-mx-1", "type": "MX", "name": "ontologiql.com", "content": "mx1.mail.example.com", "priority": 10, "ttl": 300, "proxied": False},
            {"id": "rec-mx-2", "type": "MX", "name": "ontologiql.com", "content": "mx2.mail.example.com", "priority": 20, "ttl": 300, "proxied": False},
        ],
        "zone-clawql": [
            {"id": "rec-old-cloud", "type": "CNAME", "name": "cloud.clawql.com", "content": "old-lb.example.com", "ttl": 300, "proxied": True},
            {"id": "rec-clawql-txt", "type": "TXT", "name": "clawql.com", "content": "existing-clawql-verification", "ttl": 300, "proxied": False},
        ],
    },
    "settings": {
        "zone-ontologiql": {
            "ssl": "full",
            "always_use_https": "off",
            "min_tls_version": "1.0",
            "tls_1_3": "off",
            "automatic_https_rewrites": "off",
            "websockets": "off",
            "response_buffering": "on",
            "proxy_read_timeout": 100,
        },
        "zone-clawql": {},
    },
    "rulesets": {
        ("zone-ontologiql", "http_request_cache_settings"): {
            "id": "rs-cache-ont",
            "rules": [
                {
                    "id": "custom-cache-1",
                    "ref": "daniel_custom_cache_assets",
                    "action": "set_cache_settings",
                    "action_parameters": {"cache": True},
                    "expression": '(http.request.uri.path starts_with "/assets/")',
                    "description": "Daniel custom cache rule for /assets/*",
                    "enabled": True,
                    "version": "1",
                    "last_updated": "2026-12-01T00:00:00Z",
                }
            ],
        },
        ("zone-ontologiql", "http_config_settings"): {
            "id": "rs-cfg-ont",
            "rules": [
                {
                    "id": "custom-cfg-1",
                    "ref": "daniel_custom_cfg_admin",
                    "action": "set_config",
                    "action_parameters": {"bic": True},
                    "expression": '(http.request.uri.path starts_with "/admin/")',
                    "description": "Daniel custom config rule for /admin/*",
                    "enabled": True,
                    "version": "1",
                    "last_updated": "2026-12-01T00:00:00Z",
                }
            ],
        },
        ("zone-clawql", "http_request_dynamic_redirect"): {
            "id": "rs-redir-claw",
            "rules": [
                {
                    "id": "custom-redir-1",
                    "ref": "daniel_custom_blog_redirect",
                    "action": "redirect",
                    "action_parameters": {
                        "from_value": {
                            "status_code": 301,
                            "target_url": {"value": "https://blog.example.com/"},
                            "preserve_query_string": False,
                        }
                    },
                    "expression": '(http.host eq "blog.clawql.com")',
                    "description": "Daniel custom blog redirect",
                    "enabled": True,
                    "version": "1",
                    "last_updated": "2026-12-01T00:00:00Z",
                }
            ],
        },
    },
}

def persist_state():
    serializable = {
        "records": STATE["records"],
        "settings": STATE["settings"],
        "rulesets": {f"{z}:{p}": v for (z, p), v in STATE["rulesets"].items()},
    }
    with open(state_dump, "w", encoding="utf-8") as f:
        json.dump(serializable, f, indent=2)

persist_state()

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
    def _read_body(self):
        length = int(self.headers.get("Content-Length") or "0")
        raw = self.rfile.read(length).decode("utf-8") if length > 0 else ""
        return json.loads(raw) if raw else None

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        qs = urllib.parse.parse_qs(parsed.query)
        self._record("GET", self.path, None)
        ctrl = json.load(open(control_path, encoding="utf-8"))

        if parsed.path == "/client/v4/zones":
            name = (qs.get("name") or [""])[0]
            zid = ZONES.get(name)
            res = [{"id": zid, "name": name}] if zid else []
            self._send({"success": True, "result": res})
            return

        parts = parsed.path.strip("/").split("/")
        # /client/v4/zones/<zid>/dns_records
        if len(parts) == 5 and parts[:3] == ["client", "v4", "zones"] and parts[4] == "dns_records":
            zid = parts[3]
            recs = STATE["records"].get(zid, [])
            name_filter = (qs.get("name") or [None])[0]
            matched = [r for r in recs if not name_filter or r["name"] == name_filter]
            self._send({"success": True, "result": copy.deepcopy(matched)})
            return

        # /client/v4/zones/<zid>/settings/<key>
        if len(parts) == 6 and parts[:3] == ["client", "v4", "zones"] and parts[4] == "settings":
            zid, key = parts[3], parts[5]
            if key in STATE["settings"].get(zid, {}):
                self._send({"success": True, "result": {"id": key, "value": STATE["settings"][zid][key]}})
            else:
                self._send({"success": False, "errors": [{"message": f"unknown setting {key}"}]}, 404)
            return

        # /client/v4/zones/<zid>/rulesets/phases/<phase>/entrypoint
        if len(parts) == 8 and parts[:3] == ["client", "v4", "zones"] and parts[4] == "rulesets" and parts[5] == "phases" and parts[7] == "entrypoint":
            if ctrl.get("fail_ruleset_get"):
                self._send({"success": False, "errors": [{"message": "simulated upstream ruleset error"}]}, 500)
                return
            zid, phase = parts[3], parts[6]
            rs = STATE["rulesets"].get((zid, phase))
            if rs is None:
                self._send({"success": False, "errors": [{"code": 10003, "message": "ruleset not found"}]}, 404)
            else:
                self._send({"success": True, "result": copy.deepcopy(rs)})
            return

        self._send({"success": False, "errors": [{"message": f"not found: {self.path}"}]}, 404)

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        body = self._read_body()
        self._record("POST", self.path, body)
        parts = parsed.path.strip("/").split("/")
        if len(parts) == 5 and parts[:3] == ["client", "v4", "zones"] and parts[4] == "dns_records":
            zid = parts[3]
            rec = copy.deepcopy(body)
            rec["id"] = f"rec-created-{STATE['next_rec_id']}"
            STATE["next_rec_id"] += 1
            STATE["records"].setdefault(zid, []).append(rec)
            persist_state()
            self._send({"success": True, "result": copy.deepcopy(rec)})
            return
        self._send({"success": False, "errors": [{"message": f"unexpected POST {self.path}"}]}, 404)

    def do_PUT(self):
        parsed = urllib.parse.urlparse(self.path)
        body = self._read_body()
        self._record("PUT", self.path, body)
        parts = parsed.path.strip("/").split("/")
        # /client/v4/zones/<zid>/dns_records/<rid>
        if len(parts) == 6 and parts[:3] == ["client", "v4", "zones"] and parts[4] == "dns_records":
            zid, rid = parts[3], parts[5]
            recs = STATE["records"].get(zid, [])
            for idx, r in enumerate(recs):
                if r["id"] == rid:
                    updated = copy.deepcopy(body)
                    updated["id"] = rid
                    recs[idx] = updated
                    persist_state()
                    self._send({"success": True, "result": copy.deepcopy(updated)})
                    return
            self._send({"success": False, "errors": [{"message": f"record {rid} not found"}]}, 404)
            return

        # /client/v4/zones/<zid>/rulesets/phases/<phase>/entrypoint
        if len(parts) == 8 and parts[:3] == ["client", "v4", "zones"] and parts[4] == "rulesets" and parts[5] == "phases" and parts[7] == "entrypoint":
            zid, phase = parts[3], parts[6]
            existing = STATE["rulesets"].get((zid, phase))
            rs_id = existing["id"] if existing else f"rs-{zid}-{phase}"
            new_rules = []
            for rule in body.get("rules", []):
                r = copy.deepcopy(rule)
                if not r.get("id"):
                    r["id"] = f"rule-created-{STATE['next_rule_id']}"
                    STATE["next_rule_id"] += 1
                new_rules.append(r)
            STATE["rulesets"][(zid, phase)] = {"id": rs_id, "rules": new_rules}
            persist_state()
            self._send({"success": True, "result": copy.deepcopy(STATE["rulesets"][(zid, phase)])})
            return

        self._send({"success": False, "errors": [{"message": f"unexpected PUT {self.path}"}]}, 404)

    def do_PATCH(self):
        parsed = urllib.parse.urlparse(self.path)
        body = self._read_body()
        self._record("PATCH", self.path, body)
        parts = parsed.path.strip("/").split("/")
        if len(parts) == 6 and parts[:3] == ["client", "v4", "zones"] and parts[4] == "settings":
            zid, key = parts[3], parts[5]
            STATE["settings"].setdefault(zid, {})[key] = body["value"]
            persist_state()
            self._send({"success": True, "result": {"id": key, "value": body["value"]}})
            return
        self._send({"success": False, "errors": [{"message": f"unexpected PATCH {self.path}"}]}, 404)

    def do_DELETE(self):
        parsed = urllib.parse.urlparse(self.path)
        self._record("DELETE", self.path, None)
        parts = parsed.path.strip("/").split("/")
        if len(parts) == 6 and parts[:3] == ["client", "v4", "zones"] and parts[4] == "dns_records":
            zid, rid = parts[3], parts[5]
            recs = STATE["records"].get(zid, [])
            for idx, r in enumerate(recs):
                if r["id"] == rid:
                    recs.pop(idx)
                    persist_state()
                    self._send({"success": True, "result": {"id": rid}})
                    return
            self._send({"success": False, "errors": [{"message": f"record {rid} not found"}]}, 404)
            return
        self._send({"success": False, "errors": [{"message": f"unexpected DELETE {self.path}"}]}, 404)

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

# (1) --apply without --snapshot MUST fail closed with zero API calls
: >"${REQ_LOG}"
if CLOUDFLARE_API_TOKEN="test-token" \
  CLOUDFLARE_API_BASE="${API_BASE}" \
  ONTOLOGIQL_CLOUD_ORIGIN_TARGET="prod-lb.ontologiql.internal" \
  bash "${SCRIPT}" --apply 2>"${TMP_DIR}/no-snap.err"; then
  echo "FAIL: expected --apply without --snapshot to fail" >&2
  exit 1
fi
grep -q -- "--apply requires --snapshot" "${TMP_DIR}/no-snap.err"
if [[ -s "${REQ_LOG}" ]]; then
  echo "FAIL: expected zero API calls when --apply omits --snapshot" >&2
  exit 1
fi
echo "OK: --apply without --snapshot fails loudly with zero API calls"

# (2) --dry-run makes ZERO write calls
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

# (3) --apply --snapshot preserves ALL pre-existing custom rules & multi-record DNS,
#     captures full snapshot (DNS, rulesets, TLS settings, created/modified/deleted IDs)
SNAPSHOT="${TMP_DIR}/pre-cutover.json"
: >"${REQ_LOG}"
CLOUDFLARE_API_TOKEN="test-token" \
  CLOUDFLARE_API_BASE="${API_BASE}" \
  ONTOLOGIQL_CLOUD_ORIGIN_TARGET="prod-lb.ontologiql.internal" \
  ONTOLOGIQL_STAGING_ORIGIN_TARGET="staging-lb.ontologiql.internal" \
  CLOUDFLARE_ENTERPRISE_STREAMING="1" \
  CLOUDFLARE_PROXY_READ_TIMEOUT="180" \
  bash "${SCRIPT}" --apply --snapshot "${SNAPSHOT}" >/dev/null

python3 - "${STATE_DUMP}" "${SNAPSHOT}" <<'PY'
import json, sys

state = json.load(open(sys.argv[1], encoding="utf-8"))
snap = json.load(open(sys.argv[2], encoding="utf-8"))

# Verify snapshot captured version 2, zones, records (including multi-record TXT/MX/A), settings, rulesets, and exact change IDs
assert snap["version"] == 2
assert len(snap["zones"]) == 2
z_ont, z_claw = snap["zones"][0], snap["zones"][1]
assert z_ont["domain"] == "ontologiql.com"
assert len(z_ont["records"]) == 6
assert z_ont["settings"]["ssl"] == "full"
assert z_ont["settings"]["always_use_https"] == "off"
assert z_ont["settings"]["min_tls_version"] == "1.0"
assert z_ont["settings"]["websockets"] == "off"
assert z_ont["settings"]["response_buffering"] == "on"
assert z_ont["settings"]["proxy_read_timeout"] == 100
assert z_ont["rulesets"]["http_request_cache_settings"]["rules"][0]["id"] == "custom-cache-1"
assert z_ont["rulesets"]["http_config_settings"]["rules"][0]["id"] == "custom-cfg-1"
assert z_claw["rulesets"]["http_request_dynamic_redirect"]["rules"][0]["id"] == "custom-redir-1"

created_names = {(c["name"], c["type"]) for c in snap["changes"]["created_dns_records"]}
for expected in [
    ("ontologiql.com", "CNAME"),
    ("www.ontologiql.com", "CNAME"),
    ("docs.ontologiql.com", "CNAME"),
    ("cloud.ontologiql.com", "CNAME"),
    ("staging.ontologiql.com", "CNAME"),
]:
    assert expected in created_names, f"missing created DNS entry {expected}; got {created_names}"
assert all(c["id"].startswith("rec-created-") for c in snap["changes"]["created_dns_records"])
assert [m["id"] for m in snap["changes"]["modified_dns_records"]] == ["rec-old-cloud"]
assert {d["previous"]["id"] for d in snap["changes"]["deleted_dns_records"]} == {"rec-a-1", "rec-a-2"}
assert len(snap["changes"]["managed_rules"]) == 3
for mr in snap["changes"]["managed_rules"]:
    assert all(r["id"] for r in mr["rules"]), f"expected non-empty rule ids in {mr}"

# CRITICAL: Verify ALL pre-existing custom Cloudflare rules were 100% preserved after --apply!
cache_rules = state["rulesets"]["zone-ontologiql:http_request_cache_settings"]["rules"]
assert len(cache_rules) == 2, f"expected 1 custom + 1 managed cache rule, got {cache_rules}"
assert cache_rules[0]["id"] == "custom-cache-1"
assert cache_rules[0]["description"] == "Daniel custom cache rule for /assets/*"
assert cache_rules[1]["ref"] == "ontologiql_managed_cache_bypass"
assert cache_rules[1]["action_parameters"]["cache"] is False

cfg_rules = state["rulesets"]["zone-ontologiql:http_config_settings"]["rules"]
assert len(cfg_rules) == 2, f"expected 1 custom + 1 managed config rule, got {cfg_rules}"
assert cfg_rules[0]["id"] == "custom-cfg-1"
assert cfg_rules[0]["description"] == "Daniel custom config rule for /admin/*"
assert cfg_rules[1]["ref"] == "ontologiql_managed_config_no_rewriters"
assert cfg_rules[1]["action_parameters"]["rocket_loader"] is False

redir_rules = state["rulesets"]["zone-clawql:http_request_dynamic_redirect"]["rules"]
assert len(redir_rules) == 3, f"expected 1 custom + 2 managed redirect rules, got {redir_rules}"
assert redir_rules[0]["id"] == "custom-redir-1"
assert redir_rules[0]["description"] == "Daniel custom blog redirect"
assert {r["ref"] for r in redir_rules[1:]} == {
    "ontologiql_managed_t41_redirect_apex",
    "ontologiql_managed_t41_redirect_docs",
}
for r in redir_rules[1:]:
    assert r["action_parameters"]["from_value"]["status_code"] == 308
    assert "cloud.clawql.com" not in r["expression"]

# Verify multi-record TXT and MX on ontologiql.com and TXT on clawql.com were completely untouched
ont_recs = state["records"]["zone-ontologiql"]
txt_by_id = {r["id"]: r["content"] for r in ont_recs if r["type"] == "TXT"}
assert txt_by_id == {
    "rec-txt-spf": "v=spf1 include:_spf.example.com ~all",
    "rec-txt-verify": "google-site-verification=abc123",
}
mx_by_id = {r["id"]: (r["content"], r["priority"]) for r in ont_recs if r["type"] == "MX"}
assert mx_by_id == {
    "rec-mx-1": ("mx1.mail.example.com", 10),
    "rec-mx-2": ("mx2.mail.example.com", 20),
}

# Verify TLS + WebSockets + Enterprise settings updated
s = state["settings"]["zone-ontologiql"]
assert s["ssl"] == "strict"
assert s["always_use_https"] == "on"
assert s["min_tls_version"] == "1.2"
assert s["tls_1_3"] == "on"
assert s["websockets"] == "on"
assert s["response_buffering"] == "off"
assert s["proxy_read_timeout"] == 180
PY
echo "OK: --apply --snapshot merges rulesets non-destructively, preserves custom rules & multi-record DNS, and records full snapshot"

# (4) Idempotency: running --apply a second time does not duplicate managed rules or touch custom rules
SNAPSHOT2="${TMP_DIR}/second-apply.json"
CLOUDFLARE_API_TOKEN="test-token" \
  CLOUDFLARE_API_BASE="${API_BASE}" \
  ONTOLOGIQL_CLOUD_ORIGIN_TARGET="prod-lb.ontologiql.internal" \
  ONTOLOGIQL_STAGING_ORIGIN_TARGET="staging-lb.ontologiql.internal" \
  CLOUDFLARE_ENTERPRISE_STREAMING="1" \
  CLOUDFLARE_PROXY_READ_TIMEOUT="180" \
  bash "${SCRIPT}" --apply --snapshot "${SNAPSHOT2}" >/dev/null

python3 - "${STATE_DUMP}" <<'PY'
import json, sys
state = json.load(open(sys.argv[1], encoding="utf-8"))
assert len(state["rulesets"]["zone-ontologiql:http_request_cache_settings"]["rules"]) == 2
assert state["rulesets"]["zone-ontologiql:http_request_cache_settings"]["rules"][0]["id"] == "custom-cache-1"
assert len(state["rulesets"]["zone-ontologiql:http_config_settings"]["rules"]) == 2
assert state["rulesets"]["zone-ontologiql:http_config_settings"]["rules"][0]["id"] == "custom-cfg-1"
assert len(state["rulesets"]["zone-clawql:http_request_dynamic_redirect"]["rules"]) == 3
assert state["rulesets"]["zone-clawql:http_request_dynamic_redirect"]["rules"][0]["id"] == "custom-redir-1"
PY
echo "OK: repeated --apply updates managed rules in place without duplicating or wiping custom rules"

# (5) Simulate UNRELATED external DNS changes made AFTER --apply:
#       - Add a brand-new DKIM email record (TXT default._domainkey.ontologiql.com)
#       - Modify an unrelated pre-existing MX record (rec-mx-1 -> mx-new.mail.example.com)
#       - Modify an unrelated pre-existing TXT record (rec-txt-verify)
#     Then run --rollback against the original pre-cutover snapshot and verify:
#       - ONLY our script's created/modified/deleted DNS records are rolled back
#       - The new DKIM TXT record, modified MX record, and modified TXT record are
#         100% UNTOUCHED (zero write calls against their IDs!)
#       - --rollback stdout explicitly lists all external differences without touching them!
curl -fsS -X POST \
  -H "Authorization: Bearer test-token" \
  -H "Content-Type: application/json" \
  -d '{"type":"TXT","name":"default._domainkey.ontologiql.com","content":"v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0","ttl":300,"proxied":false}' \
  "${API_BASE}/zones/zone-ontologiql/dns_records" >/dev/null

curl -fsS -X PUT \
  -H "Authorization: Bearer test-token" \
  -H "Content-Type: application/json" \
  -d '{"type":"MX","name":"ontologiql.com","content":"mx-new.mail.example.com","priority":10,"ttl":300,"proxied":false}' \
  "${API_BASE}/zones/zone-ontologiql/dns_records/rec-mx-1" >/dev/null

curl -fsS -X PUT \
  -H "Authorization: Bearer test-token" \
  -H "Content-Type: application/json" \
  -d '{"type":"TXT","name":"ontologiql.com","content":"updated-external-verification","ttl":300,"proxied":false}' \
  "${API_BASE}/zones/zone-ontologiql/dns_records/rec-txt-verify" >/dev/null

ROLLBACK_OUT="${TMP_DIR}/rollback.out"
: >"${REQ_LOG}"
CLOUDFLARE_API_TOKEN="test-token" \
  CLOUDFLARE_API_BASE="${API_BASE}" \
  bash "${SCRIPT}" --rollback "${SNAPSHOT}" >"${ROLLBACK_OUT}"

python3 - "${STATE_DUMP}" "${REQ_LOG}" "${ROLLBACK_OUT}" <<'PY'
import json, sys

state = json.load(open(sys.argv[1], encoding="utf-8"))
reqs = [json.loads(line) for line in open(sys.argv[2], encoding="utf-8") if line.strip()]
rollback_out = open(sys.argv[3], encoding="utf-8").read()

# Every created DNS record from --apply must have been deleted by exact ID
deleted_paths = {r["path"] for r in reqs if r["method"] == "DELETE"}
for idx in range(1, 6):
    assert f"/client/v4/zones/zone-ontologiql/dns_records/rec-created-{idx}" in deleted_paths, (
        f"missing exact-ID DELETE for rec-created-{idx}; got {deleted_paths}"
    )

# ZERO write calls (PUT/DELETE) may touch unrelated records added/modified after --apply!
write_paths = [r["path"] for r in reqs if r["method"] in ("PUT", "DELETE")]
for untouched_id in ("rec-mx-1", "rec-mx-2", "rec-txt-spf", "rec-txt-verify", "rec-created-6"):
    assert not any(p.endswith(f"/{untouched_id}") for p in write_paths), (
        f"rollback must NOT touch unrelated record {untouched_id}; writes={write_paths}"
    )

# Live DNS on ontologiql.com:
#   - 0 CNAME records left (our created records were deleted)
#   - BOTH original A records (192.0.2.10 and 192.0.2.11) re-created (our deleted records were restored)
#   - Brand-new external DKIM TXT record is 100% UNTOUCHED
#   - Externally modified MX record (rec-mx-1 -> mx-new.mail.example.com) is 100% UNTOUCHED
#   - Externally modified TXT record (rec-txt-verify -> updated-external-verification) is 100% UNTOUCHED
#   - Untouched SPF TXT and mx2 MX records remain 100% intact
ont_recs = state["records"]["zone-ontologiql"]
assert not [r for r in ont_recs if r["type"] == "CNAME"], f"unexpected CNAME after rollback: {ont_recs}"
a_contents = sorted(r["content"] for r in ont_recs if r["type"] == "A" and r["name"] == "ontologiql.com")
assert a_contents == ["192.0.2.10", "192.0.2.11"], f"expected both A records restored, got {a_contents}"

dkim_recs = [r for r in ont_recs if r["type"] == "TXT" and r["name"] == "default._domainkey.ontologiql.com"]
assert len(dkim_recs) == 1 and dkim_recs[0]["content"].startswith("v=DKIM1;"), f"DKIM record was touched: {dkim_recs}"

txt_by_id = {r["id"]: r["content"] for r in ont_recs if r["type"] == "TXT" and r["name"] == "ontologiql.com"}
assert txt_by_id == {
    "rec-txt-spf": "v=spf1 include:_spf.example.com ~all",
    "rec-txt-verify": "updated-external-verification",
}, f"unrelated TXT records must stay untouched: {txt_by_id}"

mx_by_id = {r["id"]: (r["content"], r["priority"]) for r in ont_recs if r["type"] == "MX"}
assert mx_by_id == {
    "rec-mx-1": ("mx-new.mail.example.com", 10),
    "rec-mx-2": ("mx2.mail.example.com", 20),
}, f"unrelated MX modification must stay untouched: {mx_by_id}"

# Rollback output MUST explicitly list the external differences without touching them
assert "Other DNS differences since snapshot (left untouched):" in rollback_out, rollback_out
assert "[external-added]" in rollback_out and "default._domainkey.ontologiql.com" in rollback_out, rollback_out
assert "[external-modified] rec-mx-1 MX ontologiql.com: snapshot=mx1.mail.example.com | live=mx-new.mail.example.com (untouched)" in rollback_out, rollback_out
assert "[external-modified] rec-txt-verify TXT ontologiql.com: snapshot=google-site-verification=abc123 | live=updated-external-verification (untouched)" in rollback_out, rollback_out
# Our own re-created A records must NOT be misreported as external additions
assert "192.0.2.10" not in rollback_out.split("Other DNS differences since snapshot", 1)[1], rollback_out
assert "192.0.2.11" not in rollback_out.split("Other DNS differences since snapshot", 1)[1], rollback_out

# Live DNS on clawql.com: rec-old-cloud restored by exact ID back to old-lb.example.com
claw_by_id = {r["id"]: r for r in state["records"]["zone-clawql"]}
assert claw_by_id["rec-old-cloud"]["content"] == "old-lb.example.com"
assert claw_by_id["rec-clawql-txt"]["content"] == "existing-clawql-verification"

# ALL rulesets restored to original custom rules ONLY (zero leftover managed rules)
assert [r["id"] for r in state["rulesets"]["zone-ontologiql:http_request_cache_settings"]["rules"]] == ["custom-cache-1"]
assert [r["id"] for r in state["rulesets"]["zone-ontologiql:http_config_settings"]["rules"]] == ["custom-cfg-1"]
assert [r["id"] for r in state["rulesets"]["zone-clawql:http_request_dynamic_redirect"]["rules"]] == ["custom-redir-1"]

# ALL TLS/SSL/WebSockets/Enterprise settings restored to exact pre-cutover values
s = state["settings"]["zone-ontologiql"]
assert s["ssl"] == "full"
assert s["always_use_https"] == "off"
assert s["min_tls_version"] == "1.0"
assert s["tls_1_3"] == "off"
assert s["automatic_https_rewrites"] == "off"
assert s["websockets"] == "off"
assert s["response_buffering"] == "on"
assert s["proxy_read_timeout"] == 100
PY
echo "OK: --rollback reverts ONLY script changes, leaves external email/MX/TXT changes 100% untouched, and lists external diffs"

# (6) Fail-closed on GET ruleset API error (HTTP 500) — must never wipe existing rulesets
printf '{"fail_ruleset_get":true}\n' >"${CONTROL_FILE}"
: >"${REQ_LOG}"
if CLOUDFLARE_API_TOKEN="test-token" \
  CLOUDFLARE_API_BASE="${API_BASE}" \
  ONTOLOGIQL_CLOUD_ORIGIN_TARGET="prod-lb.ontologiql.internal" \
  bash "${SCRIPT}" --apply --snapshot "${TMP_DIR}/err-snap.json" 2>/dev/null; then
  echo "FAIL: expected ruleset GET 500 error to fail closed" >&2
  exit 1
fi
python3 - "${REQ_LOG}" <<'PY'
import json, sys
reqs = [json.loads(line) for line in open(sys.argv[1], encoding="utf-8") if line.strip()]
writes = [r for r in reqs if r["method"] != "GET"]
assert not writes, f"expected zero writes when ruleset GET fails, saw {writes}"
PY
echo "OK: ruleset GET failure fails closed with zero writes"

echo "test-configure-ontologiql-dns-cloudflare OK"
