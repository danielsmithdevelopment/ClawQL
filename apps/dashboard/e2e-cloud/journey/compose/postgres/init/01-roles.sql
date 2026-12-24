-- Least-privilege app roles for WORM + pending store (launch journey).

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
GRANT CONNECT ON DATABASE clawql_journey TO clawql_worm_app, clawql_pending_app;
GRANT USAGE ON SCHEMA public TO clawql_worm_app, clawql_pending_app;
REVOKE CREATE ON SCHEMA public FROM clawql_worm_app, clawql_pending_app;
