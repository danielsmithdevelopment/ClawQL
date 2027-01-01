#!/usr/bin/env bash
# T21d + T44 (Item #1c): production dashboard image must start, run as non-root,
# accept a text upload, and count & batch a real 30-page PDF upload via the
# isolated `pdf-page-count-worker` inside the built production container (`totalPages === 30`).
set -euo pipefail

IMAGE="${CLAWQL_DASHBOARD_IMAGE:-clawql-dashboard:ci-smoke}"
NAME="${CLAWQL_DASHBOARD_SMOKE_NAME:-clawql-dashboard-t21d}"
HOST_PORT="${CLAWQL_DASHBOARD_SMOKE_PORT:-13041}"
STUB_PORT="${CLAWQL_DASHBOARD_STUB_PORT:-13099}"
TOKEN="t21d-dashboard-upload-token"
ANON_KEY="t21d-anon-key"
DOCLING_LOG="$(mktemp)"

cleanup() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  rm -f "$DOCLING_LOG" >/dev/null 2>&1 || true
  if [[ -n "${STUB_PID:-}" ]]; then
    kill "$STUB_PID" >/dev/null 2>&1 || true
    wait "$STUB_PID" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

docker rm -f "$NAME" >/dev/null 2>&1 || true

python3 - "$STUB_PORT" "$TOKEN" "$DOCLING_LOG" <<'PY' &
import json
import re
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

port = int(sys.argv[1])
token = sys.argv[2]
docling_log_path = sys.argv[3]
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
        path = self.path.split("?", 1)[0]
        if path == "/health":
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"status":"ok"}')
            return
        if path != "/auth/v1/user":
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

    def do_POST(self):
        path = self.path.split("?", 1)[0]
        length = int(self.headers.get("content-length") or "0")
        raw = self.rfile.read(length) if length > 0 else b""
        if path != "/v1/convert/file":
            self.send_response(404)
            self.end_headers()
            return
        text_body = raw.decode("latin1", errors="ignore")
        ranges = [int(m) for m in re.findall(r'name="page_range"\r\n\r\n(\d+)', text_body)]
        start_p = ranges[0] if len(ranges) >= 1 else 1
        end_p = ranges[1] if len(ranges) >= 2 else start_p
        with open(docling_log_path, "a", encoding="utf-8") as fh:
            fh.write(f"{start_p}-{end_p}\n")
        pages_obj = {}
        texts = []
        for p in range(start_p, min(end_p, 30) + 1):
            pages_obj[str(p)] = {"page_no": p}
            texts.append({
                "text": f"Built Docker image PDF page {p} native content SMOKE_P{p}_OK.",
                "prov": [{"page_no": p}],
            })
        payload = json.dumps({
            "status": "success" if pages_obj else "failure",
            "errors": [],
            "document": {
                "filename": "smoke-30-page.pdf",
                "json_content": {"pages": pages_obj, "texts": texts} if pages_obj else None,
            },
        }).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, fmt, *args):
        return

ThreadingHTTPServer(("0.0.0.0", port), Handler).serve_forever()
PY
STUB_PID=$!

for _ in $(seq 1 20); do
  if python3 -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:${STUB_PORT}/health')" >/dev/null 2>&1; then
    break
  fi
  sleep 0.2
done

docker run -d --name "$NAME" -p "${HOST_PORT}:3040" \
  --add-host=host.docker.internal:host-gateway \
  -e HOSTNAME=0.0.0.0 \
  -e CLAWQL_SHUTDOWN_GRACE_SECONDS=12 \
  -e CLAWQL_CONSOLE_SURFACE=managed \
  -e CLAWQL_MANAGED_MULTI_TENANT=1 \
  -e CLAWQL_CONSOLE_ORIGIN="http://127.0.0.1:${HOST_PORT}" \
  -e CLAWQL_PASSKEY_RP_ID=localhost \
  -e CLAWQL_RATE_LIMIT_HMAC_SECRET="t21d-docker-smoke-hmac-secret-0123456789abcdef" \
  -e CLAWQL_ERASURE_TOMBSTONES_PATH=/tmp/clawql-t21d-erasure-tombstones.json \
  -e CLAWQL_SUPABASE_URL="http://host.docker.internal:${STUB_PORT}" \
  -e CLAWQL_SUPABASE_ANON_KEY="$ANON_KEY" \
  -e CLAWQL_SUPABASE_SERVICE_ROLE_KEY="t21d-docker-smoke-service-role-key" \
  -e DOCLING_BASE_URL="http://host.docker.internal:${STUB_PORT}" \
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
rm -f "$upload_body"
echo "upload works"

# T44 Item #1c: Upload a REAL 30-page PDF to `/api/managed/documents` inside the built
# production Docker image and assert `pdf-page-count-worker` counts `totalPages === 30`
# and dispatches three 10-page batches (`1-10`, `11-20`, `21-30`) with zero worker warning.
pdf_file="$(mktemp --suffix=.pdf)"
python3 - "$pdf_file" <<'PY'
import sys

out_path = sys.argv[1]
num_pages = 30
objects = []
# 1: Catalog, 2: Pages, 3..32: Page objects
kids = " ".join(f"{3 + i} 0 R" for i in range(num_pages))
objects.append("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n")
objects.append(f"2 0 obj\n<< /Type /Pages /Kids [{kids}] /Count {num_pages} >>\nendobj\n")
for i in range(num_pages):
    objects.append(
        f"{3 + i} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n"
    )

buf = bytearray(b"%PDF-1.4\n")
offsets = [0]
for obj in objects:
    offsets.append(len(buf))
    buf.extend(obj.encode("ascii"))
xref_pos = len(buf)
buf.extend(f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode("ascii"))
for off in offsets[1:]:
    buf.extend(f"{off:010d} 00000 n \n".encode("ascii"))
buf.extend(
    f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n".encode(
        "ascii"
    )
)
with open(out_path, "wb") as fh:
    fh.write(buf)
PY

doc_resp="$(mktemp)"
doc_code="$(
  curl -sS -o "$doc_resp" -w "%{http_code}" \
    -X POST "http://127.0.0.1:${HOST_PORT}/api/managed/documents" \
    -H "Cookie: clawql-supabase-access-token=${TOKEN}" \
    -H "Origin: http://127.0.0.1:${HOST_PORT}" \
    -F "files=@${pdf_file};filename=smoke-30-page.pdf;type=application/pdf"
)"
rm -f "$pdf_file"
echo "30-page PDF upload HTTP ${doc_code}"
cat "$doc_resp"
echo
if [[ "$doc_code" != "202" ]]; then
  echo "expected 30-page PDF upload HTTP 202, got ${doc_code}" >&2
  docker logs "$NAME" || true
  exit 1
fi
job_id="$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["jobs"][0]["id"])' "$doc_resp")"
rm -f "$doc_resp"

jobs_body="$(mktemp)"
job_ready=0
for _ in $(seq 1 40); do
  curl -sf -o "$jobs_body" \
    -H "Cookie: clawql-supabase-access-token=${TOKEN}" \
    "http://127.0.0.1:${HOST_PORT}/api/managed/documents/jobs"
  status="$(python3 -c 'import json,sys; jobs=json.load(open(sys.argv[1]))["jobs"]; hit=[j for j in jobs if j["id"]==sys.argv[2]]; print(hit[0]["status"] if hit else "")' "$jobs_body" "$job_id")"
  if [[ "$status" == "ready" ]]; then
    job_ready=1
    break
  fi
  if [[ "$status" == "failed" ]]; then
    echo "30-page PDF job failed:" >&2
    cat "$jobs_body" >&2
    docker logs "$NAME" || true
    exit 1
  fi
  sleep 0.5
done

if [[ "$job_ready" != "1" ]]; then
  echo "30-page PDF job did not reach ready in time" >&2
  cat "$jobs_body" >&2
  docker logs "$NAME" || true
  exit 1
fi

python3 - "$jobs_body" "$job_id" "$DOCLING_LOG" <<'PY'
import json, sys
jobs = json.load(open(sys.argv[1]))["jobs"]
job = [j for j in jobs if j["id"] == sys.argv[2]][0]
assert job.get("totalPages") == 30, f"expected totalPages=30, got {job}"
assert job.get("pagesProcessed") == 30, f"expected pagesProcessed=30, got {job}"
assert "batchProgress" not in job, f"batchProgress must never appear in API response: {job}"
ranges = [line.strip() for line in open(sys.argv[3]) if line.strip()]
assert ranges == ["1-10", "11-20", "21-30"], f"expected three 10-page batches, got {ranges}"
print(f"OK built Docker image counted totalPages={job['totalPages']} and sent batches {ranges}")
PY
rm -f "$jobs_body"

if docker logs "$NAME" 2>&1 | grep -q "pdf_page_count_unavailable"; then
  echo "unexpected pdf_page_count_unavailable warning in built container logs" >&2
  docker logs "$NAME" || true
  exit 1
fi
echo "30-page PDF built-image smoke passed"

# `docker stop` must end the container by itself, also with a request that never finishes.
python3 - "$HOST_PORT" <<'PY' &
import socket, sys, time
s = socket.create_connection(("127.0.0.1", int(sys.argv[1])))
s.sendall(b"POST /api/auth/password HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{")
time.sleep(60)
PY
OPEN_PID=$!
sleep 2
stop_started="$SECONDS"
docker stop -t 40 "$NAME" >/dev/null
stop_seconds=$((SECONDS - stop_started))
kill "$OPEN_PID" 2>/dev/null || true
exit_code="$(docker inspect -f '{{.State.ExitCode}}' "$NAME")"
if [[ "$exit_code" != "0" || "$stop_seconds" -ge 20 ]]; then
  echo "container stop took ${stop_seconds}s with exit code ${exit_code}, expected 0 in under 20s" >&2
  docker logs "$NAME" 2>&1 | tail -20
  exit 1
fi
echo "container stopped by itself in ${stop_seconds}s with an unfinished request"
