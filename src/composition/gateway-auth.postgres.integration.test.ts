/**
 * Gateway issued-key checks against Postgres after old files are deleted.
 * Skips unless CLAWQL_STATE_DATABASE_URL is set.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createIssuedApiKeyStore } from "clawql-auth";
import {
  acquireStatePostgresTestLock,
  releaseStatePostgresTestLock,
  resetStatePostgresPoolForTests,
  stateDatabaseUrl,
  truncateStateTableForTests,
} from "clawql-core";
import { getClawqlGatewayAuth, resetClawqlGatewayAuthForTests } from "./gateway-auth.js";

const dbUrl = stateDatabaseUrl();

describe.skipIf(!dbUrl)("gateway auth issued keys on Postgres", () => {
  const saved = new Map<string, string | undefined>();
  const envKeys = [
    "CLAWQL_HOME",
    "CLAWQL_AUTH_MODE",
    "CLAWQL_MANAGED_MULTI_TENANT",
    "CLAWQL_STATE_DATABASE_URL",
    "CLAWQL_STATE_SYSTEM_DATABASE_URL",
    "CLAWQL_AUTH_API_KEY_STORE_PATH",
    "CLAWQL_API_KEYS_PATH",
    "CLAWQL_API_KEY",
  ] as const;

  beforeAll(async () => {
    await acquireStatePostgresTestLock();
  }, 90_000);

  afterAll(async () => {
    await releaseStatePostgresTestLock();
  });

  afterEach(async () => {
    resetClawqlGatewayAuthForTests();
    await resetStatePostgresPoolForTests();
    for (const key of envKeys) {
      const previous = saved.get(key);
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
    saved.clear();
  });

  it("accepts a new org key and refuses a revoked key after the old files are deleted", async () => {
    for (const key of envKeys) saved.set(key, process.env[key]);
    const home = await mkdtemp(join(tmpdir(), "clawql-gw-keys-pg-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_AUTH_MODE = "apiKey";
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    process.env.CLAWQL_STATE_DATABASE_URL = dbUrl!;
    process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL =
      process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL ??
      "postgres://clawql_state_system_login:clawql_state_system_login@127.0.0.1:5432/clawql_state";
    delete process.env.CLAWQL_AUTH_API_KEY_STORE_PATH;
    delete process.env.CLAWQL_API_KEYS_PATH;
    delete process.env.CLAWQL_API_KEY;
    await resetStatePostgresPoolForTests();
    await truncateStateTableForTests();
    resetClawqlGatewayAuthForTests();

    const path = join(home, "orgs", "org-pg", "Auth", "api-keys.json");
    await mkdir(join(home, "orgs", "org-pg", "Auth"), { recursive: true });
    const store = createIssuedApiKeyStore({ path });
    const issued = await Effect.runPromise(
      store.issue({
        subjectId: "user-pg",
        orgId: "org-pg",
        role: "operator",
        scope: ["execute", "search", "memory"],
      })
    );

    await rm(join(home, "orgs"), { recursive: true, force: true });

    const accepted = await getClawqlGatewayAuth().resolveClaims({
      authorization: `Bearer ${issued.secret}`,
    });
    expect(accepted.ok).toBe(true);
    if (accepted.ok) expect(accepted.claims.orgId).toBe("org-pg");

    await Effect.runPromise(store.revoke(issued.record.id));
    const refused = await getClawqlGatewayAuth().resolveClaims({
      authorization: `Bearer ${issued.secret}`,
    });
    expect(refused.ok).toBe(false);

    await rm(home, { recursive: true, force: true });
  });
});
