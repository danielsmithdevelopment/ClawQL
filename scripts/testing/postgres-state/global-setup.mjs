/**
 * Proves the Postgres state run was real. A trigger on every state table notes
 * who wrote each row; after the suite, the notes must show that
 *  - rows were written at all;
 *  - only the least-privilege logins wrote them, under a role that row-level
 *    security applies to;
 *  - no `home` partition was written by more than one test file.
 */
import pg from "pg";

import { bootstrapStateTestDatabase } from "./bootstrap.mjs";
import { STATE_TEST_LOGINS, STATE_TEST_ROLES, stateTestUrls } from "./urls.mjs";

const LEDGER = "clawql_state_test_ledger";
/** Rows here make matching writes fail; tests add them through `state-store.mjs`. */
const FAULTS = "clawql_state_test_faults";
const TABLES = [
  "clawql_state",
  "clawql_audit_chain",
  "clawql_rate_limits",
  "clawql_erasure_tombstones",
  "clawql_document_jobs",
  "clawql_document_staging",
  "clawql_preview_frames",
];

async function asAdmin(run) {
  const client = new pg.Client({ connectionString: stateTestUrls().admin });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

const dropTestTables = `
  DROP TABLE IF EXISTS ${LEDGER}, ${FAULTS};
  DROP FUNCTION IF EXISTS ${LEDGER}_note(), ${FAULTS}_check() CASCADE;
`;

export async function setup() {
  await bootstrapStateTestDatabase();
  await asAdmin(async (client) => {
    const bypass = await client.query(
      "SELECT rolname FROM pg_roles WHERE rolname = ANY($1) AND (rolsuper OR rolbypassrls)",
      [Object.values(STATE_TEST_LOGINS)]
    );
    if (bypass.rowCount) {
      throw new Error(`these logins bypass row-level security: ${JSON.stringify(bypass.rows)}`);
    }
    await client.query(`
      ${dropTestTables}
      CREATE UNLOGGED TABLE ${LEDGER} (
        store text, home text, test_file text, login text, role text, org_id text, org_setting text
      );
      GRANT INSERT ON ${LEDGER} TO PUBLIC;
      CREATE FUNCTION ${LEDGER}_note() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO public.${LEDGER} VALUES (
          TG_TABLE_NAME, NEW.home, current_setting('application_name'), session_user, current_user,
          to_jsonb(NEW)->>'org_id', NULLIF(current_setting('clawql.org_id', true), '')
        );
        RETURN NULL;
      END $$;
      CREATE UNLOGGED TABLE ${FAULTS} (store text, home text, key text);
      GRANT SELECT, INSERT, DELETE ON ${FAULTS} TO PUBLIC;
      CREATE FUNCTION ${FAULTS}_check() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF EXISTS (
          SELECT 1 FROM public.${FAULTS} f
          WHERE f.store = TG_TABLE_NAME AND f.home = NEW.home
            AND f.key IN (to_jsonb(NEW)->>'path', to_jsonb(NEW)->>'org_id')
        ) THEN
          RAISE EXCEPTION 'injected write failure';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER ${FAULTS} BEFORE INSERT OR UPDATE ON clawql_state
        FOR EACH ROW EXECUTE FUNCTION ${FAULTS}_check();
      CREATE TRIGGER ${FAULTS} BEFORE INSERT ON clawql_audit_chain
        FOR EACH ROW EXECUTE FUNCTION ${FAULTS}_check();
      ${TABLES.map(
        (table) => `CREATE TRIGGER ${LEDGER} AFTER INSERT OR UPDATE ON ${table}
          FOR EACH ROW EXECUTE FUNCTION ${LEDGER}_note();`
      ).join("\n")}
    `);
  });
}

export async function teardown() {
  const problems = [];
  await asAdmin(async (client) => {
    const totals = await client.query(
      `SELECT store, login, role, count(*)::int AS writes,
              count(DISTINCT test_file)::int AS files, count(DISTINCT home)::int AS homes
       FROM ${LEDGER} GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`
    );
    console.log("\nPostgres state writes seen by the database:");
    console.table(totals.rows);
    if (totals.rowCount === 0)
      problems.push("no test wrote a row, so state did not reach Postgres");

    const roles = await client.query(
      `SELECT DISTINCT login, role FROM ${LEDGER}
       WHERE login <> ALL($1) OR role <> ALL($2)`,
      [[STATE_TEST_LOGINS.app, STATE_TEST_LOGINS.system], STATE_TEST_ROLES]
    );
    for (const row of roles.rows) problems.push(`${row.login} wrote as ${row.role}`);

    const wrongOrg = await client.query(
      `SELECT DISTINCT test_file, store FROM ${LEDGER}
       WHERE role = 'clawql_state_tenant' AND org_id IS DISTINCT FROM org_setting`
    );
    for (const row of wrongOrg.rows) {
      problems.push(`${row.test_file} wrote ${row.store} for an org other than the one it set`);
    }

    const shared = await client.query(
      `SELECT home, array_agg(DISTINCT test_file ORDER BY test_file) AS files
       FROM ${LEDGER} GROUP BY home HAVING count(DISTINCT test_file) > 1`
    );
    for (const row of shared.rows) {
      problems.push(`rows under ${row.home} are shared by:\n    ${row.files.join("\n    ")}`);
    }
    await client.query(dropTestTables);
  });
  if (problems.length > 0) {
    throw new Error(`Postgres state mode check failed:\n  ${problems.join("\n  ")}`);
  }
}
