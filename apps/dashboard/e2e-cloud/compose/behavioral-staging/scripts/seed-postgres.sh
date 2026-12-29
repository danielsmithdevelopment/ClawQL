#!/usr/bin/env bash
# After Postgres is healthy: create the WORM schema the audit package reads,
# install append-only triggers as the owner, and grant the least-privilege
# app role only the DML those tables need.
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
    psql -U clawql_owner -d clawql_staging -v ON_ERROR_STOP=1
}

# Owner schema. CREATE TABLE IF NOT EXISTS does not repair an older staging
# shape, so the ALTERs below migrate payload/written_at outbox rows and the
# previous merkle table when those columns are still present.
run_sql <<'SQL'
CREATE TABLE IF NOT EXISTS worm_entries (
  id text PRIMARY KEY,
  chain_index bigint UNIQUE NOT NULL,
  hash text UNIQUE NOT NULL,
  prev_hash text NOT NULL,
  written_at timestamptz NOT NULL,
  entry_json jsonb NOT NULL
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'worm_entries'::regclass AND contype = 'u'
      AND pg_get_constraintdef(oid) LIKE '%chain_index%'
  ) THEN
    ALTER TABLE worm_entries ADD CONSTRAINT worm_entries_chain_index_key UNIQUE (chain_index);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'worm_entries'::regclass AND contype = 'u'
      AND pg_get_constraintdef(oid) LIKE '%hash%'
  ) THEN
    ALTER TABLE worm_entries ADD CONSTRAINT worm_entries_hash_key UNIQUE (hash);
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS worm_outbox (
  id text PRIMARY KEY,
  entry_json jsonb NOT NULL,
  enqueued_at timestamptz NOT NULL
);

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'worm_outbox' AND column_name = 'payload'
  ) AND NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'worm_outbox' AND column_name = 'entry_json'
  ) THEN
    ALTER TABLE worm_outbox ADD COLUMN entry_json jsonb;
    ALTER TABLE worm_outbox ADD COLUMN enqueued_at timestamptz;
    UPDATE worm_outbox SET entry_json = payload, enqueued_at = written_at;
    ALTER TABLE worm_outbox ALTER COLUMN entry_json SET NOT NULL;
    ALTER TABLE worm_outbox ALTER COLUMN enqueued_at SET NOT NULL;
    ALTER TABLE worm_outbox DROP COLUMN payload;
    ALTER TABLE worm_outbox DROP COLUMN written_at;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS worm_merkle_roots (
  root_hex text NOT NULL,
  from_chain_index bigint NOT NULL,
  to_chain_index bigint NOT NULL,
  entry_count integer NOT NULL,
  computed_at timestamptz NOT NULL,
  PRIMARY KEY (from_chain_index, to_chain_index)
);

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'worm_merkle_roots' AND column_name = 'root_hash'
  ) AND NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'worm_merkle_roots' AND column_name = 'root_hex'
  ) THEN
    IF EXISTS (SELECT 1 FROM worm_merkle_roots LIMIT 1) THEN
      RAISE EXCEPTION 'worm_merkle_roots has rows in the pre-package shape; refusing to drop them';
    END IF;
    DROP TABLE worm_merkle_roots;
    CREATE TABLE worm_merkle_roots (
      root_hex text NOT NULL,
      from_chain_index bigint NOT NULL,
      to_chain_index bigint NOT NULL,
      entry_count integer NOT NULL,
      computed_at timestamptz NOT NULL,
      PRIMARY KEY (from_chain_index, to_chain_index)
    );
  END IF;
END $$;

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

-- An earlier seed created a placeholder table that the product cannot read.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'pending_executions' AND column_name = 'payload'
  ) THEN
    DROP TABLE pending_executions;
  END IF;
END $$;

-- Same shape as packages/clawql-api/src/pending/pending-execution-postgres.ts.
-- The app role owns it because the product runs its own CREATE INDEX and ALTER.
CREATE TABLE IF NOT EXISTS pending_executions (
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

-- worm_entries stays SELECT/INSERT. The outbox is a queue the reconciler deletes
-- from. Merkle roots use ON CONFLICT DO UPDATE.
GRANT SELECT, INSERT ON worm_entries TO clawql_worm_app;
GRANT SELECT, INSERT, DELETE ON worm_outbox TO clawql_worm_app;
GRANT SELECT, INSERT, UPDATE ON worm_merkle_roots TO clawql_worm_app;
ALTER TABLE pending_executions OWNER TO clawql_pending_app;
SQL

echo "postgres-grants-ok"
