/** Login roles the Postgres test mode uses. None may bypass row-level security. */
export const STATE_TEST_LOGINS = {
  admin: "clawql_state_admin",
  app: "clawql_state_app",
  system: "clawql_state_system_login",
};

const DEFAULT_BOOTSTRAP_URL = "postgres://clawql:clawql@127.0.0.1:5432/clawql_state";

/**
 * Connection strings for the test database. Everything derives from the
 * superuser bootstrap URL so the logins cannot point at different databases.
 */
export function stateTestUrls(env = process.env) {
  const bootstrap = env.CLAWQL_STATE_DATABASE_BOOTSTRAP_URL?.trim() || DEFAULT_BOOTSTRAP_URL;
  const as = (login) => {
    const url = new URL(bootstrap);
    url.username = login;
    url.password = login;
    return url.toString();
  };
  return {
    bootstrap,
    admin: as(STATE_TEST_LOGINS.admin),
    app: as(STATE_TEST_LOGINS.app),
    system: as(STATE_TEST_LOGINS.system),
  };
}

/** Roles that state writes may run as. Row-level security is forced for each. */
export const STATE_TEST_ROLES = ["clawql_state_tenant", "clawql_state_system"];

/** Postgres cuts application names at 63 bytes; keep the end, which names the test. */
export function applicationNameFor(testFile) {
  return testFile.slice(-63);
}
