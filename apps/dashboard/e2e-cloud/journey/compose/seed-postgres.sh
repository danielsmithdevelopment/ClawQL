#!/usr/bin/env bash
# Create WORM, pending, and Postgres JSON state roles/tables for the launch journey Postgres.
# Owner creates indexes/triggers so the DML-only app roles can boot.
set -euo pipefail

# Wait for TCP readiness (-h 127.0.0.1) so we never match postgres's temporary
# Unix-socket-only initdb server right before docker-entrypoint restarts it.
pg_ready=0
for _ in $(seq 1 60); do
  if docker exec -e PGPASSWORD=clawql_owner_pw clawql-journey-postgres \
    pg_isready -h 127.0.0.1 -p 5432 -U clawql_owner -d clawql_journey >/dev/null 2>&1 \
    && [ "$(docker exec -e PGPASSWORD=clawql_owner_pw clawql-journey-postgres \
      psql -h 127.0.0.1 -p 5432 -U clawql_owner -d clawql_journey -Atc \
      "SELECT count(*) FROM pg_roles WHERE rolname IN ('clawql_worm_app', 'clawql_pending_app')" 2>/dev/null || true)" = "2" ]; then
    pg_ready=1
    break
  fi
  sleep 1
done

if [ "${pg_ready}" != "1" ]; then
  echo "seed-postgres.sh: clawql-journey-postgres did not become ready on TCP 127.0.0.1:5432 with init roles" >&2
  docker logs clawql-journey-postgres >&2 || true
  exit 1
fi

docker exec -i -e PGPASSWORD=clawql_owner_pw clawql-journey-postgres \
  psql -h 127.0.0.1 -p 5432 -U clawql_owner -d clawql_journey -v ON_ERROR_STOP=1 <<'SQL'
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'clawql_state_admin') THEN
    CREATE ROLE clawql_state_admin LOGIN PASSWORD 'clawql_state_admin_pw' NOSUPERUSER NOBYPASSRLS CREATEROLE;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'clawql_state_app') THEN
    CREATE ROLE clawql_state_app LOGIN PASSWORD 'clawql_state_app_pw' NOSUPERUSER NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'clawql_state_system_login') THEN
    CREATE ROLE clawql_state_system_login LOGIN PASSWORD 'clawql_state_system_pw' NOSUPERUSER NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'supabase_auth_admin') THEN
    CREATE ROLE supabase_auth_admin NOINHERIT CREATEROLE LOGIN PASSWORD 'supabase_auth_admin_pw';
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'postgres') THEN
    CREATE ROLE postgres NOLOGIN;
  END IF;
END
$$;
CREATE SCHEMA IF NOT EXISTS auth AUTHORIZATION supabase_auth_admin;
ALTER ROLE supabase_auth_admin SET search_path = auth, public;
GRANT CONNECT ON DATABASE clawql_journey TO clawql_state_admin, clawql_state_app, clawql_state_system_login, supabase_auth_admin;
GRANT USAGE, CREATE ON SCHEMA auth TO supabase_auth_admin;
GRANT USAGE, CREATE ON SCHEMA public TO clawql_state_admin WITH GRANT OPTION;
GRANT USAGE ON SCHEMA public TO clawql_state_app, clawql_state_system_login, supabase_auth_admin;
REVOKE CREATE ON SCHEMA public FROM clawql_state_app, clawql_state_system_login, supabase_auth_admin;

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
CREATE INDEX IF NOT EXISTS idx_worm_session ON worm_entries ((entry_json->>'sessionId'));
CREATE INDEX IF NOT EXISTS idx_worm_type ON worm_entries ((entry_json->>'type'));
CREATE INDEX IF NOT EXISTS idx_worm_timestamp ON worm_entries ((entry_json->>'timestamp'));
CREATE OR REPLACE FUNCTION worm_entries_append_only()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'worm_entries is append-only';
END;
$$;
CREATE OR REPLACE TRIGGER worm_entries_abort_update
  BEFORE UPDATE ON worm_entries
  FOR EACH ROW
  EXECUTE FUNCTION worm_entries_append_only();
CREATE OR REPLACE TRIGGER worm_entries_abort_delete
  BEFORE DELETE ON worm_entries
  FOR EACH ROW
  EXECUTE FUNCTION worm_entries_append_only();
-- Journey Postgres is ephemeral. Recreate the pending table to match the
-- least-privilege store schema (CREATE on public is revoked from the app role).
DROP TABLE IF EXISTS pending_executions;
CREATE TABLE pending_executions (
  execution_id text PRIMARY KEY,
  org_id text NOT NULL DEFAULT '',
  payload_json jsonb NOT NULL,
  status text NOT NULL,
  args_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  consumed_by text,
  last_error text,
  updated_at timestamptz NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_pending_exec_status ON pending_executions(status);
CREATE INDEX IF NOT EXISTS idx_pending_exec_org_status ON pending_executions(org_id, status);
GRANT SELECT, INSERT ON worm_entries TO clawql_worm_app;
GRANT SELECT, INSERT, DELETE ON worm_outbox TO clawql_worm_app;
GRANT SELECT, INSERT, UPDATE ON worm_merkle_roots TO clawql_worm_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON pending_executions TO clawql_pending_app;
SQL

echo "journey-postgres-grants-ok"
