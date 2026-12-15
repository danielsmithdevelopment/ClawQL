#!/usr/bin/env bash
# After Postgres is healthy: ensure WORM/pending tables exist (minimal) and
# grant SELECT/INSERT to least-privilege app roles.
set -euo pipefail

PGHOST="${PGHOST:-127.0.0.1}"
PGPORT="${PGPORT:-15432}"
PGUSER="${PGUSER:-clawql_owner}"
PGPASSWORD="${PGPASSWORD:-clawql_owner_pw}"
PGDATABASE="${PGDATABASE:-clawql_staging}"
export PGPASSWORD

echo "== postgres grants @ ${PGHOST}:${PGPORT}/${PGDATABASE} =="

for _ in $(seq 1 60); do
  if docker exec clawql-staging-postgres pg_isready -U clawql_owner -d clawql_staging >/dev/null 2>&1; then
    echo postgres-ready
    break
  fi
  sleep 1
done

run_sql() {
  docker exec -i clawql-staging-postgres \
    psql -U clawql_owner -d clawql_staging -v ON_ERROR_STOP=1 "$@"
}

# Minimal WORM tables if the app has not created them yet (staging smoke).
run_sql <<'SQL'
CREATE TABLE IF NOT EXISTS worm_entries (
  id text PRIMARY KEY,
  chain_index bigint NOT NULL,
  hash text NOT NULL,
  prev_hash text NOT NULL,
  written_at timestamptz NOT NULL DEFAULT NOW(),
  entry_json jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS worm_outbox (
  id text PRIMARY KEY,
  written_at timestamptz NOT NULL DEFAULT NOW(),
  payload jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS worm_merkle_roots (
  id text PRIMARY KEY,
  hour_bucket timestamptz NOT NULL,
  root_hash text NOT NULL,
  written_at timestamptz NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS pending_executions (
  id text PRIMARY KEY,
  org_id text,
  created_at timestamptz NOT NULL DEFAULT NOW(),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb
);

GRANT SELECT, INSERT ON worm_entries, worm_outbox, worm_merkle_roots TO clawql_worm_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON pending_executions TO clawql_pending_app;
SQL

echo "postgres-grants-ok"
