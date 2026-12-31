/**
 * Create the least-privilege Postgres roles and the `clawql_state` schema on a
 * throwaway test database. Safe to run twice. Never point this at a real one:
 * the role passwords are fixed test values.
 */
import pg from "pg";
import { bootstrapStateSchemaAsAdmin } from "clawql-core";

import { STATE_TEST_LOGINS, stateTestUrls } from "./urls.mjs";

export async function bootstrapStateTestDatabase() {
  const urls = stateTestUrls();
  const { host, pathname } = new URL(urls.bootstrap);
  if (!/^(127\.0\.0\.1|localhost)(:|$)/.test(host)) {
    throw new Error(`refusing to create test roles on non-local Postgres host ${host}`);
  }

  const client = new pg.Client({ connectionString: urls.bootstrap });
  await client.connect();
  try {
    const { admin, app, system } = STATE_TEST_LOGINS;
    for (const [login, extra] of [
      [admin, "CREATEROLE"],
      [app, "NOCREATEROLE"],
      [system, "NOCREATEROLE"],
    ]) {
      const found = await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [login]);
      const verb = found.rowCount ? "ALTER" : "CREATE";
      await client.query(
        `${verb} ROLE ${login} LOGIN PASSWORD '${login}' NOSUPERUSER NOBYPASSRLS ${extra}`
      );
    }
    const database = client.escapeIdentifier(decodeURIComponent(pathname.slice(1)));
    await client.query(`GRANT CONNECT ON DATABASE ${database} TO ${admin}, ${app}, ${system}`);
    await client.query(`GRANT USAGE, CREATE ON SCHEMA public TO ${admin} WITH GRANT OPTION`);
    await client.query(`GRANT USAGE ON SCHEMA public TO ${app}, ${system}`);
    await client.query(`REVOKE CREATE ON SCHEMA public FROM ${app}, ${system}`);
  } finally {
    await client.end();
  }

  await bootstrapStateSchemaAsAdmin({
    ...process.env,
    CLAWQL_STATE_DATABASE_ADMIN_URL: urls.admin,
  });
}
