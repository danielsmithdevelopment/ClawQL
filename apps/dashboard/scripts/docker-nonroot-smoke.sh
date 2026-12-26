#!/usr/bin/env bash
# T21d: production dashboard image must start, run as non-root, and accept an upload.
set -euo pipefail

IMAGE="${CLAWQL_DASHBOARD_IMAGE:-clawql-dashboard:ci-smoke}"
NAME="${CLAWQL_DASHBOARD_SMOKE_NAME:-clawql-dashboard-t21d}"
HOST_PORT="${CLAWQL_DASHBOARD_SMOKE_PORT:-13041}"
STUB_PORT="${CLAWQL_DASHBOARD_STUB_PORT:-13099}"
TOKEN="t21d-dashboard-upload-token"
ANON_KEY="t21d-anon-key"

cleanup() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  if [[ -n "${STUB_PID:-}" ]]; then
    kill "$STUB_PID" >/dev/null 2>&1 || true
    wait "$STUB_PID" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

docker rm -f "$NAME" >/dev/null 2>&1 || true

python3 - "$STUB_PORT" "$TOKEN" <<'PY' &
import json
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

port = int(sys.argv[1])
token = sys.argv[2]
user = {
    "id": "user_t21d_uploader",
    "email": "uploader@t21d.test",
    "email_confirmed_at": "2026-01-01T00:00:00Z",
    "app_metadata": {
        "role": "Member",
        "org_id": "org_t21d",
        "org_name": "T21d Org",
        "plan_label": "Team plan",
    },
    "user_metadata": {"full_name": "T21d Uploader"},
}

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path.split("?", 1)[0] != "/auth/v1/user":
            self.send_response(404)
            self.send_header("content-type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"error":"not found"}')
            return
        auth = self.headers.get("authorization") or ""
        bearer = auth[7:].strip() if auth.lower().startswith("bearer ") else ""
        if bearer != token:
            self.send_response(401)
            self.send_header("content-type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"msg":"invalid claim"}')
            return
        body = json.dumps(user).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        return

ThreadingHTTPServer(("0.0.0.0", port), Handler).serve_forever()
PY
STUB_PID=$!

for _ in $(seq 1 20); do
  if python3 -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:${STUB_PORT}/auth/v1/user')" >/dev/null 2>&1; then
    break
  fi
  sleep 0.2
done

docker run -d --name "$NAME" -p "${HOST_PORT}:3040" \
  --add-host=host.docker.internal:host-gateway \
  -e HOSTNAME=0.0.0.0 \
  -e CLAWQL_CONSOLE_SURFACE=managed \
  -e CLAWQL_MANAGED_MULTI_TENANT=1 \
  -e CLAWQL_CONSOLE_ORIGIN="http://127.0.0.1:${HOST_PORT}" \
  -e CLAWQL_PASSKEY_RP_ID=localhost \
  -e CLAWQL_ERASURE_TOMBSTONES_PATH=/tmp/clawql-t21d-erasure-tombstones.json \
  -e CLAWQL_SUPABASE_URL="http://host.docker.internal:${STUB_PORT}" \
  -e CLAWQL_SUPABASE_ANON_KEY="$ANON_KEY" \
  "$IMAGE"

ready=0
for _ in $(seq 1 60); do
  if curl -sf -o /dev/null "http://127.0.0.1:${HOST_PORT}/"; then
    ready=1
    break
  fi
  code="$(curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:${HOST_PORT}/" || true)"
  if grep -qE '^[2345]' <<< "${code}"; then
    ready=1
    break
  fi
  sleep 2
done
if [[ "$ready" != "1" ]]; then
  echo "dashboard container did not become ready on :${HOST_PORT}" >&2
  docker logs "$NAME" || true
  exit 1
fi
echo "container started"

uid="$(docker exec "$NAME" id -u)"
echo "id -u → ${uid}"
if [[ "$uid" == "0" ]]; then
  echo "expected non-root uid, got 0" >&2
  exit 1
fi

home="$(docker exec "$NAME" sh -c 'printf %s "${CLAWQL_HOME:-}"')"
if [[ -z "$home" ]]; then
  home="$(docker exec "$NAME" sh -c 'printf %s "$PWD/.clawql"')"
fi
echo "CLAWQL_HOME → ${home}"
if ! docker exec "$NAME" sh -c "mkdir -p \"$home\" && touch \"$home/.t21d-write\" && rm -f \"$home/.t21d-write\""; then
  echo "\$CLAWQL_HOME is not writable by uid ${uid}: ${home}" >&2
  docker logs "$NAME" || true
  exit 1
fi
echo "CLAWQL_HOME writable"

# Hosted billing is on for CLAWQL_MANAGED_MULTI_TENANT. Seed the smoke org on
# the internal plan so the upload probe is not answered with billing_no_plan.
docker exec \
  -e CLAWQL_CREDITS_ENABLED=1 \
  -e CLAWQL_HOME="$home" \
  "$NAME" \
  node --input-type=module -e '
    import { createOrg } from "clawql-payments";
    await createOrg({
      orgId: "org_t21d",
      billingAdminTenantId: "user_t21d_uploader",
      billingAdminEmail: "uploader@t21d.test",
      planId: "internal",
    });
  '
echo "seeded internal plan for org_t21d"

upload_file="$(mktemp)"
printf '%s\n' "T21d dashboard image upload probe." > "$upload_file"
upload_body="$(mktemp)"
http_code="$(
  curl -sS -o "$upload_body" -w "%{http_code}" \
    -X POST "http://127.0.0.1:${HOST_PORT}/api/managed/memory" \
    -H "Cookie: clawql-supabase-access-token=${TOKEN}" \
    -H "Origin: http://127.0.0.1:${HOST_PORT}" \
    -F "file=@${upload_file};filename=t21d-upload.txt;type=text/plain"
)"
rm -f "$upload_file"
echo "upload HTTP ${http_code}"
cat "$upload_body"
echo
if [[ "$http_code" != "200" ]]; then
  echo "expected upload HTTP 200, got ${http_code}" >&2
  docker logs "$NAME" || true
  exit 1
fi
if ! grep -q '"ok":true' "$upload_body" && ! grep -q '"ok": true' "$upload_body"; then
  echo "upload response did not report ok" >&2
  exit 1
fi
echo "upload works"
