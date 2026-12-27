import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_REQUIRED_ROLES,
  sanitizeRolesDumpForRestore,
  verifyRolesDump,
} from "./postgres-roles-dump.mjs";

const SAMPLE_ROLES_SQL = `
SET default_transaction_read_only = off;
SET transaction_timeout = 0;

CREATE ROLE clawql;
ALTER ROLE clawql WITH SUPERUSER INHERIT CREATEROLE CREATEDB LOGIN REPLICATION BYPASSRLS;
CREATE ROLE clawql_backup_reader;
ALTER ROLE clawql_backup_reader WITH NOSUPERUSER INHERIT NOCREATEROLE NOCREATEDB LOGIN NOREPLICATION BYPASSRLS;
CREATE ROLE clawql_state_admin;
ALTER ROLE clawql_state_admin WITH NOSUPERUSER INHERIT CREATEROLE NOCREATEDB LOGIN NOREPLICATION NOBYPASSRLS;
CREATE ROLE clawql_state_app;
ALTER ROLE clawql_state_app WITH NOSUPERUSER INHERIT NOCREATEROLE NOCREATEDB LOGIN NOREPLICATION NOBYPASSRLS;
CREATE ROLE clawql_state_control_sweeper;
ALTER ROLE clawql_state_control_sweeper WITH NOSUPERUSER INHERIT NOCREATEROLE NOCREATEDB NOLOGIN NOREPLICATION NOBYPASSRLS;
CREATE ROLE clawql_state_path_reader;
ALTER ROLE clawql_state_path_reader WITH NOSUPERUSER INHERIT NOCREATEROLE NOCREATEDB NOLOGIN NOREPLICATION NOBYPASSRLS;
CREATE ROLE clawql_state_system;
ALTER ROLE clawql_state_system WITH NOSUPERUSER INHERIT NOCREATEROLE NOCREATEDB NOLOGIN NOREPLICATION NOBYPASSRLS;
CREATE ROLE clawql_state_system_login;
ALTER ROLE clawql_state_system_login WITH NOSUPERUSER INHERIT NOCREATEROLE NOCREATEDB LOGIN NOREPLICATION NOBYPASSRLS;
CREATE ROLE clawql_state_tenant;
ALTER ROLE clawql_state_tenant WITH NOSUPERUSER INHERIT NOCREATEROLE NOCREATEDB NOLOGIN NOREPLICATION NOBYPASSRLS;

GRANT clawql_state_tenant TO clawql_state_app WITH INHERIT TRUE GRANTED BY clawql_state_admin;
GRANT clawql_state_system TO clawql_state_system_login WITH INHERIT TRUE GRANTED BY clawql_state_admin;
GRANT pg_read_all_data TO clawql_backup_reader WITH INHERIT TRUE GRANTED BY clawql;
`;

test("verifyRolesDump passes when all required ClawQL roles are present without passwords", () => {
  const res = verifyRolesDump(SAMPLE_ROLES_SQL, DEFAULT_REQUIRED_ROLES);
  assert.equal(res.ok, true);
  assert.equal(res.requiredCount, DEFAULT_REQUIRED_ROLES.length);
  assert.ok(res.rolesFound.includes("clawql_state_control_sweeper"));
});

test("verifyRolesDump fails loudly when a required role is missing", () => {
  const missingControlSweeper = SAMPLE_ROLES_SQL.replace(/CREATE ROLE clawql_state_control_sweeper;/g, "");
  assert.throws(
    () => verifyRolesDump(missingControlSweeper, DEFAULT_REQUIRED_ROLES),
    /missing required ClawQL roles: clawql_state_control_sweeper/
  );
});

test("verifyRolesDump fails loudly if PASSWORD clauses leaked into dump", () => {
  const withPassword = `${SAMPLE_ROLES_SQL}\nALTER ROLE clawql_state_app PASSWORD 'SCRAM-SHA-256$leak';\n`;
  assert.throws(() => verifyRolesDump(withPassword, DEFAULT_REQUIRED_ROLES), /PASSWORD clauses/);
});

test("sanitizeRolesDumpForRestore makes CREATE ROLE idempotent, strips passwords, drops GRANTED BY, and skips superuser roles", () => {
  const dirty = `${SAMPLE_ROLES_SQL}\nALTER ROLE clawql_state_app WITH NOSUPERUSER LOGIN PASSWORD 'secret';\n`;
  const prepared = sanitizeRolesDumpForRestore(dirty, {
    currentUser: "postgres",
    sourceSuperuser: "clawql",
  });
  assert.ok(!prepared.includes("PASSWORD 'secret'"));
  assert.ok(!prepared.includes("SET transaction_timeout = 0;"));
  assert.ok(!prepared.includes("GRANTED BY"));
  assert.ok(!prepared.includes("ALTER ROLE clawql WITH SUPERUSER"));
  assert.ok(
    prepared.includes(
      "IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'clawql_state_control_sweeper') THEN CREATE ROLE \"clawql_state_control_sweeper\";"
    )
  );
  assert.ok(prepared.includes("GRANT clawql_state_tenant TO clawql_state_app WITH INHERIT TRUE;"));
});
