-- Least-privilege app roles for WORM + pending store (behavioral staging).
-- Schema/tables are created later by the app owner path or seed-postgres.sh;
-- these roles start with CONNECT + USAGE only.

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'clawql_worm_app') THEN
    CREATE ROLE clawql_worm_app LOGIN PASSWORD 'clawql_worm_app_pw';
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'clawql_pending_app') THEN
    CREATE ROLE clawql_pending_app LOGIN PASSWORD 'clawql_pending_app_pw';
  END IF;
END
$$;

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT CONNECT ON DATABASE clawql_staging TO clawql_worm_app, clawql_pending_app;
GRANT USAGE ON SCHEMA public TO clawql_worm_app, clawql_pending_app;
REVOKE CREATE ON SCHEMA public FROM clawql_worm_app, clawql_pending_app;
