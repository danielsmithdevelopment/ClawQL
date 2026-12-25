/**
 * org-credits against Postgres JSON state. Skips unless CLAWQL_STATE_DATABASE_URL is set.
 */
import { mkdtemp, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  acquireStatePostgresTestLock,
  migrateJsonStateFromFiles,
  queryStateAsRoleForTests,
  readJsonObjectFile,
  releaseStatePostgresTestLock,
  resetStatePostgresPoolForTests,
  stateDatabaseUrl,
  truncateStateTableForTests,
} from "clawql-core";

import { createOrg, getOrg, patchOrgBilling, resetOrgCreditsForTests } from "./org.js";

const dbUrl = stateDatabaseUrl();

describe("org-credits file mode", () => {
  it("keeps the combined file when the database URL is unset", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-org-credits-file-"));
    const previousUrl = process.env.CLAWQL_STATE_DATABASE_URL;
    delete process.env.CLAWQL_STATE_DATABASE_URL;
    const env = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_CREDITS_ENABLED: "1",
    };
    delete env.CLAWQL_STATE_DATABASE_URL;
    await resetOrgCreditsForTests(env);
    await createOrg({ orgId: "org-file", billingAdminTenantId: "admin" }, env);
    const org = await getOrg("org-file", env);
    expect(org?.orgId).toBe("org-file");
    await rm(home, { recursive: true, force: true });
    if (previousUrl === undefined) delete process.env.CLAWQL_STATE_DATABASE_URL;
    else process.env.CLAWQL_STATE_DATABASE_URL = previousUrl;
  });
});

describe.skipIf(!dbUrl)("org-credits Postgres", () => {
  const saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    await acquireStatePostgresTestLock();
  }, 90_000);

  afterAll(async () => {
    await releaseStatePostgresTestLock();
  });

  afterEach(async () => {
    await resetStatePostgresPoolForTests();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    for (const key of Object.keys(saved)) delete saved[key];
  });

  function stash(key: string): void {
    if (!(key in saved)) saved[key] = process.env[key];
  }

  async function withPg<T>(fn: (home: string, env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
    stash("CLAWQL_HOME");
    stash("CLAWQL_STATE_DATABASE_URL");
    stash("CLAWQL_STATE_SYSTEM_DATABASE_URL");
    stash("CLAWQL_STATE_DATABASE_ADMIN_URL");
    stash("CLAWQL_CREDITS_ENABLED");
    stash("CLAWQL_CONNECTION_SECRETS_KEY");
    const home = await mkdtemp(join(tmpdir(), "clawql-org-credits-pg-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_STATE_DATABASE_URL = dbUrl!;
    process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL =
      process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL ??
      "postgres://clawql_state_system_login:clawql_state_system_login@127.0.0.1:5432/clawql_state";
    process.env.CLAWQL_STATE_DATABASE_ADMIN_URL =
      process.env.CLAWQL_STATE_DATABASE_ADMIN_URL ??
      "postgres://clawql_state_admin:clawql_state_admin@127.0.0.1:5432/clawql_state";
    process.env.CLAWQL_CREDITS_ENABLED = "1";
    process.env.CLAWQL_CONNECTION_SECRETS_KEY = "c".repeat(64);
    const env = { ...process.env };
    await resetStatePostgresPoolForTests();
    await truncateStateTableForTests();
    try {
      return await fn(home, env);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }

  it("stores one encrypted row per org and hides the other org", async () => {
    await withPg(async (home, env) => {
      await createOrg(
        {
          orgId: "org-a",
          billingAdminTenantId: "admin-a",
          stripeCheckoutSessionId: "cs_org_a_secret",
        },
        env
      );
      await createOrg({ orgId: "org-b", billingAdminTenantId: "admin-b" }, env);
      await patchOrgBilling(
        { orgId: "org-a", storeOriginalTransactionId: "purchase-token-org-a" },
        env
      );
      expect((await getOrg("org-a", env))?.storeOriginalTransactionId).toBe("purchase-token-org-a");
      expect((await getOrg("org-b", env))?.orgId).toBe("org-b");
      const row = await readJsonObjectFile(
        join(home, "orgs", "org-a", "Payments", "org-credits.json")
      );
      expect(JSON.stringify(row)).not.toContain("purchase-token-org-a");
      expect(JSON.stringify(row)).not.toContain("cs_org_a_secret");
      expect(JSON.stringify(row)).toContain("clawql-conn-v1:");
      const wrong = await queryStateAsRoleForTests({
        role: "tenant",
        orgId: "org-b",
        sql: `SELECT path FROM clawql_state WHERE path = 'orgs/org-a/Payments/org-credits.json'`,
      });
      expect(wrong.rows).toHaveLength(0);
    });
  });

  it("migrates twice, then serves orgs after the old file is deleted", async () => {
    await withPg(async (home, env) => {
      const file = join(home, "Payments", "org-credits.json");
      const { mkdir, writeFile } = await import("node:fs/promises");
      await mkdir(join(home, "Payments"), { recursive: true });
      await writeFile(
        file,
        `${JSON.stringify(
          {
            version: 1,
            orgs: {
              "org-a": {
                orgId: "org-a",
                displayName: "org-a",
                poolTenantId: "org:org-a:pool",
                billingAdminTenantIds: ["admin-a"],
                rolePolicies: [{ roleId: "staff", defaultGrantCents: 5000 }],
                members: [],
                periodEndPolicy: "expire_to_pool",
                stripeCheckoutSessionId: "cs_migrate_secret",
                createdAt: "2026-12-17T08:00:00.000Z",
                updatedAt: "2026-12-17T08:00:00.000Z",
              },
            },
          },
          null,
          2
        )}\n`
      );
      await migrateJsonStateFromFiles({ home, env });
      await migrateJsonStateFromFiles({ home, env });
      await unlink(file);
      expect((await getOrg("org-a", env))?.stripeCheckoutSessionId).toBe("cs_migrate_secret");
    });
  });

  it("database down is a clear error, not an empty org", async () => {
    await withPg(async (_home, env) => {
      await createOrg({ orgId: "org-a", billingAdminTenantId: "admin-a" }, env);
      const down = {
        ...env,
        CLAWQL_STATE_DATABASE_URL:
          "postgres://clawql_state_app:clawql_state_app@127.0.0.1:1/clawql_state",
      };
      process.env.CLAWQL_STATE_DATABASE_URL = down.CLAWQL_STATE_DATABASE_URL;
      await resetStatePostgresPoolForTests();
      await expect(getOrg("org-a", down)).rejects.toThrow(/state database unavailable/);
    });
  });
});
