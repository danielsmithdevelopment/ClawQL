#!/usr/bin/env bash
# Local / CI smoke for behavioral staging infra (Postgres + NATS + Vault).
# Console/Supabase/gateway profiles are optional follow-ups.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
COMPOSE="$ROOT/docker-compose.yml"
EVIDENCE="${CLAWQL_STAGING_EVIDENCE_DIR:-$ROOT/evidence}"
export CLAWQL_STAGING_EVIDENCE_DIR="$EVIDENCE"

cleanup() {
  docker compose -f "$COMPOSE" --profile console --profile gateway --profile supabase \
    down -v --remove-orphans >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "== stripe test-key gate =="
bash "$ROOT/scripts/assert-stripe-test-key.sh"

echo "== docker compose config =="
docker compose -f "$COMPOSE" config -q

echo "== up postgres + nats + vault =="
docker compose -f "$COMPOSE" up -d postgres nats vault

echo "== wait healthy =="
for _ in $(seq 1 60); do
  if docker compose -f "$COMPOSE" ps --format json 2>/dev/null | grep -q .; then
    :
  fi
  pg_ok=0
  nats_ok=0
  vault_ok=0
  if docker exec clawql-staging-postgres pg_isready -U clawql_owner -d clawql_staging >/dev/null 2>&1; then pg_ok=1; fi
  if curl -fsS http://127.0.0.1:18422/healthz >/dev/null 2>&1; then nats_ok=1; fi
  if curl -fsS http://127.0.0.1:18200/v1/sys/health >/dev/null 2>&1; then vault_ok=1; fi
  if [[ "$pg_ok" == 1 && "$nats_ok" == 1 && "$vault_ok" == 1 ]]; then
    echo infra-healthy
    break
  fi
  sleep 2
done

docker exec clawql-staging-postgres pg_isready -U clawql_owner -d clawql_staging >/dev/null
curl -fsS http://127.0.0.1:18422/healthz >/dev/null
curl -fsS http://127.0.0.1:18200/v1/sys/health >/dev/null
echo "health: postgres=ok nats=ok vault=ok"

echo "== seed postgres grants =="
bash "$ROOT/scripts/seed-postgres.sh"

echo "== seed vault =="
bash "$ROOT/scripts/seed-vault.sh"

echo "== seed orgs (stub artifacts) =="
mkdir -p "$EVIDENCE"
node "$ROOT/scripts/seed-orgs.mjs"

echo "== harness-off probe (skip if console down) =="
bash "$ROOT/scripts/assert-e2e-404.sh"

echo "== smoke matrix evidence dirs =="
for id in AUTH-09 SEC-07 HOME-01 AUD-03; do
  test -f "$EVIDENCE/$id/result.json" || {
    echo "ERROR: missing evidence for $id" >&2
    exit 1
  }
  echo "evidence-ok $id"
done

# HOME-01 / AUTH-09 infra witness: seeded orgs must not use Acme fixture names.
python3 - <<'PY'
import json, os, pathlib, sys

evidence = pathlib.Path(os.environ["CLAWQL_STAGING_EVIDENCE_DIR"])
orgs = json.loads(evidence.joinpath("orgs.json").read_text(encoding="utf-8"))
blob = json.dumps(orgs).lower()
banned = ("acme", "northwind", "@acme.example", "4242")
hits = [b for b in banned if b in blob]
if hits:
    print("ERROR: Acme/demo tokens in org seed:", hits, file=sys.stderr)
    sys.exit(1)
print("home-01-seed-ok no-acme-in-orgs")
PY

echo "ALL_BEHAVIORAL_STAGING_SMOKE_OK"
