#!/usr/bin/env bash
# Create WORM + pending tables for the launch journey Postgres.
set -euo pipefail

for _ in $(seq 1 60); do
  if docker exec clawql-journey-postgres pg_isready -U clawql_owner -d clawql_journey >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

docker exec -i clawql-journey-postgres \
  psql -U clawql_owner -d clawql_journey -v ON_ERROR_STOP=1 <<'SQL'
CREATE TABLE IF NOT EXISTS worm_entries (
  id text PRIMARY KEY,
  chain_index bigint UNIQUE NOT NULL,
  hash text UNIQUE NOT NULL,
  prev_hash text NOT NULL,
  written_at timestamptz NOT NULL,
  entry_json jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS worm_outbox (
  id text PRIMARY KEY,
  entry_json jsonb NOT NULL,
  enqueued_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS worm_merkle_roots (
  root_hex text NOT NULL,
  from_chain_index bigint NOT NULL,
  to_chain_index bigint NOT NULL,
  entry_count integer NOT NULL,
  computed_at timestamptz NOT NULL,
  PRIMARY KEY (from_chain_index, to_chain_index)
);
CREATE TABLE IF NOT EXISTS pending_executions (
  id text PRIMARY KEY,
  org_id text,
  created_at timestamptz NOT NULL DEFAULT NOW(),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb
);
GRANT SELECT, INSERT ON worm_entries TO clawql_worm_app;
GRANT SELECT, INSERT, DELETE ON worm_outbox TO clawql_worm_app;
GRANT SELECT, INSERT, UPDATE ON worm_merkle_roots TO clawql_worm_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON pending_executions TO clawql_pending_app;
SQL

echo "journey-postgres-grants-ok"
