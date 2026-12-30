-- Least-privilege app roles for WORM, pending store, and Postgres JSON state (launch journey).

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'clawql_worm_app') THEN
    CREATE ROLE clawql_worm_app LOGIN PASSWORD 'clawql_worm_app_pw';
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'clawql_pending_app') THEN
    CREATE ROLE clawql_pending_app LOGIN PASSWORD 'clawql_pending_app_pw';
  END IF;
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

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT CONNECT ON DATABASE clawql_journey TO clawql_worm_app, clawql_pending_app, clawql_state_admin, clawql_state_app, clawql_state_system_login, supabase_auth_admin;
GRANT USAGE, CREATE ON SCHEMA auth TO supabase_auth_admin;
GRANT USAGE, CREATE ON SCHEMA public TO clawql_state_admin WITH GRANT OPTION;
GRANT USAGE ON SCHEMA public TO clawql_worm_app, clawql_pending_app, clawql_state_app, clawql_state_system_login, supabase_auth_admin;
REVOKE CREATE ON SCHEMA public FROM clawql_worm_app, clawql_pending_app, clawql_state_app, clawql_state_system_login, supabase_auth_admin;
