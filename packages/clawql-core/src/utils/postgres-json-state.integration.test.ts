/**
 * Postgres JSON state helper. Skips unless CLAWQL_STATE_DATABASE_URL is set
 * (CI job provides it).
 */
import { spawn } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  deleteJsonObjectFile,
  readJsonObjectFile,
  takeJsonObjectFile,
  updateJsonObject,
  writeJsonObjectFileAtomic,
} from "./atomic-json-file.js";
import { decryptConnectionSecret, encryptConnectionSecret } from "./connection-secrets-crypto.js";
import {
  acquireStatePostgresTestLock,
  appendPostgresAuditChainRecord,
  bootstrapStateSchemaAsAdmin,
  consumePostgresRateLimit,
  hashRateLimitBucketKey,
  deleteExpiredControlResultRows,
  deleteExpiredPostgresJsonObjectsByPrefix,
  deletePostgresJsonObjectsByPrefix,
  dropStateTableForTests,
  hasActivePostgresDocumentJobForHash,
  listPostgresJsonObjectsByPaths,
  listPostgresJsonObjectsByPathsCallCountForTests,
  listPostgresJsonObjectsByPathsRowCountForTests,
  listPostgresJsonObjectsByPrefix,
  listPostgresJsonObjectsByPrefixCallCountForTests,
  listPostgresJsonStatePaths,
  listPostgresJsonStatePathsCallCountForTests,
  loadPostgresAuditChainRecords,
  pruneExpiredPostgresRateLimits,
  queryStateAsRoleForTests,
  readPostgresAuditChainTip,
  releaseStatePostgresTestLock,
  resetListPostgresJsonObjectsByPathsStatsForTests,
  resetListPostgresJsonObjectsByPrefixCallCountForTests,
  resetListPostgresJsonStatePathsCallCountForTests,
  resetStatePostgresPoolForTests,
  stateDatabaseUrl,
  truncateStateTableForTests,
  upsertPostgresDocumentJob,
} from "./postgres-json-state.js";
import {
  bumpConnectionSecretsGenerationState,
  readConnectionSecretsGeneration,
} from "./connection-secrets-generation.js";
import { sealHashChainRecord, verifyHashChain } from "../hash-chain/index.js";
import { hashJsonObject, migrateJsonStateFromFiles } from "./state-migrate.js";

const dbUrl = stateDatabaseUrl();
const workerPath = fileURLToPath(new URL("./state-update-worker.ts", import.meta.url));
const bootWorkerPath = fileURLToPath(new URL("./state-schema-boot-worker.ts", import.meta.url));

async function withHome<T>(fn: (home: string) => Promise<T>): Promise<T> {
  const home = await mkdtemp(join(tmpdir(), "clawql-state-home-"));
  const prevHome = process.env.CLAWQL_HOME;
  const prevUrl = process.env.CLAWQL_STATE_DATABASE_URL;
  const prevSystem = process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL;
  process.env.CLAWQL_HOME = home;
  process.env.CLAWQL_STATE_DATABASE_URL = dbUrl!;
  if (!process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL) {
    process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL =
      "postgres://clawql_state_system_login:clawql_state_system_login@127.0.0.1:5432/clawql_state";
  }
  await resetStatePostgresPoolForTests();
  await truncateStateTableForTests();
  try {
    return await fn(home);
  } finally {
    await resetStatePostgresPoolForTests();
    if (prevHome === undefined) delete process.env.CLAWQL_HOME;
    else process.env.CLAWQL_HOME = prevHome;
    if (prevUrl === undefined) delete process.env.CLAWQL_STATE_DATABASE_URL;
    else process.env.CLAWQL_STATE_DATABASE_URL = prevUrl;
    if (prevSystem === undefined) delete process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL;
    else process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL = prevSystem;
  }
}

function runTsWorker(script: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", script, ...args], {
      env: { ...process.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let err = "";
    child.stderr.on("data", (chunk: Buffer) => {
      err += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`worker exited ${code}: ${err}`));
    });
  });
}

describe.skipIf(!dbUrl)("postgres JSON state helper", () => {
  beforeAll(async () => {
    await acquireStatePostgresTestLock();
  }, 90_000);

  afterAll(async () => {
    await releaseStatePostgresTestLock();
  });

  afterEach(async () => {
    await resetStatePostgresPoolForTests();
  });

  it("concurrent schema setup from separate pools does not race", async () => {
    await withHome(async (home) => {
      await resetStatePostgresPoolForTests();
      const paths = Array.from({ length: 8 }, (_, i) =>
        join(home, "orgs", "org-a", "Dashboard", "chats", "threads", `race-${i}`, "meta.json")
      );
      await Promise.all(paths.map((path, i) => writeJsonObjectFileAtomic(path, { i })));
      for (const [i, path] of paths.entries()) {
        expect(await readJsonObjectFile(path)).toEqual({ i });
      }
    });
  });

  it("refuses to drop clawql_state while it still has rows", async () => {
    await withHome(async (home) => {
      const path = join(home, "orgs", "org-a", "Dashboard", "settings.json");
      await writeJsonObjectFileAtomic(path, { keep: true });
      await expect(dropStateTableForTests()).rejects.toMatchObject({
        reason: expect.stringMatching(/still has rows/),
      });
      expect(await readJsonObjectFile(path)).toEqual({ keep: true });
      await truncateStateTableForTests();
      await dropStateTableForTests();
      await bootstrapStateSchemaAsAdmin();
      await resetStatePostgresPoolForTests();
      await writeJsonObjectFileAtomic(path, { keep: false });
      expect(await readJsonObjectFile(path)).toEqual({ keep: false });
    });
  });

  it("refuses schema repair that would drop clawql_state while it has rows", async () => {
    await withHome(async (home) => {
      const path = join(home, "orgs", "org-a", "Dashboard", "settings.json");
      await writeJsonObjectFileAtomic(path, { keep: true });
      const adminUrl = process.env.CLAWQL_STATE_DATABASE_ADMIN_URL?.trim();
      expect(adminUrl).toBeTruthy();
      const { Client } = await import("pg");
      const admin = new Client({ connectionString: adminUrl });
      await admin.connect();
      try {
        await admin.query(`ALTER TABLE clawql_state DROP CONSTRAINT clawql_state_pkey`);
        await expect(bootstrapStateSchemaAsAdmin()).rejects.toThrow(/still has rows/);
        const kept = await admin.query(`SELECT count(*)::int AS n FROM clawql_state`);
        expect(kept.rows[0]?.n).toBeGreaterThan(0);
        await admin.query(`TRUNCATE clawql_state`);
        await admin.query(`DROP TABLE clawql_state`);
      } finally {
        await admin.end();
      }
      await bootstrapStateSchemaAsAdmin();
      await resetStatePostgresPoolForTests();
      await writeJsonObjectFileAtomic(path, { restored: true });
      expect(await readJsonObjectFile(path)).toEqual({ restored: true });
    });
  });

  it("two processes can start schema setup together without racing TRUNCATE", async () => {
    await withHome(async (home) => {
      await dropStateTableForTests();
      await resetStatePostgresPoolForTests();
      const paths = Array.from({ length: 6 }, (_, i) =>
        join(home, "orgs", "org-a", "Dashboard", "chats", "threads", `boot-${i}`, "meta.json")
      );
      try {
        await Promise.all([
          ...paths.map((path) => runTsWorker(bootWorkerPath, [path])),
          truncateStateTableForTests(),
        ]);
      } finally {
        await truncateStateTableForTests();
      }
      for (const path of paths) {
        await writeJsonObjectFileAtomic(path, { boot: true });
        expect(await readJsonObjectFile(path)).toEqual({ boot: true });
      }
    });
  }, 30_000);

  it("round-trips an object as a row and returns null when the row is missing", async () => {
    await withHome(async (home) => {
      const path = join(home, "orgs", "org-a", "Dashboard", "settings.json");
      expect(await readJsonObjectFile(path)).toBeNull();
      await writeJsonObjectFileAtomic(path, { a: 1 });
      expect(await readJsonObjectFile(path)).toEqual({ a: 1 });
    });
  });

  it("keeps file IO for a path outside CLAWQL_HOME", async () => {
    await withHome(async () => {
      const outside = await mkdtemp(join(tmpdir(), "clawql-state-outside-"));
      const path = join(outside, "store.json");
      await writeJsonObjectFileAtomic(path, { file: true });
      expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ file: true });
    });
  });

  it("a query for org A cannot return org B rows", async () => {
    await withHome(async (home) => {
      await writeJsonObjectFileAtomic(join(home, "orgs", "org-a", "Dashboard", "settings.json"), {
        org: "a",
      });
      await writeJsonObjectFileAtomic(join(home, "orgs", "org-b", "Dashboard", "settings.json"), {
        org: "b",
      });
      const asA = await queryStateAsRoleForTests({
        role: "tenant",
        orgId: "org-a",
        sql: "SELECT org_id, body FROM clawql_state",
      });
      expect(asA.rows).toHaveLength(1);
      expect((asA.rows[0] as { org_id: string }).org_id).toBe("org-a");
    });
  });

  it("the login role without an org setting returns no rows", async () => {
    await withHome(async (home) => {
      await writeJsonObjectFileAtomic(join(home, "orgs", "org-a", "Dashboard", "settings.json"), {
        org: "a",
      });
      await writeJsonObjectFileAtomic(join(home, "orgs", "org-b", "Dashboard", "settings.json"), {
        org: "b",
      });
      await writeJsonObjectFileAtomic(join(home, "Auth", "identities.json"), { users: [] });
      const login = await queryStateAsRoleForTests({
        role: "login",
        sql: "SELECT path, org_id FROM clawql_state",
      });
      expect(login.rows).toHaveLength(0);
    });
  });

  it("a login-role query for org A cannot return org B or empty-org rows", async () => {
    await withHome(async (home) => {
      await writeJsonObjectFileAtomic(join(home, "orgs", "org-a", "Dashboard", "settings.json"), {
        org: "a",
      });
      await writeJsonObjectFileAtomic(join(home, "orgs", "org-b", "Dashboard", "settings.json"), {
        org: "b",
      });
      await writeJsonObjectFileAtomic(join(home, "Auth", "identities.json"), { users: [] });
      const asA = await queryStateAsRoleForTests({
        role: "tenant",
        orgId: "org-a",
        sql: "SELECT org_id FROM clawql_state",
      });
      expect(asA.rows).toHaveLength(1);
      expect((asA.rows[0] as { org_id: string }).org_id).toBe("org-a");
    });
  });

  it("org login cannot assume the system role or read empty-org rows", async () => {
    await withHome(async (home) => {
      await writeJsonObjectFileAtomic(join(home, "Auth", "identities.json"), { users: [] });
      await writeJsonObjectFileAtomic(join(home, "orgs", "org-a", "Dashboard", "settings.json"), {
        org: "a",
      });
      const { Client } = await import("pg");
      const client = new Client({ connectionString: dbUrl! });
      await client.connect();
      try {
        await expect(client.query(`SET ROLE clawql_state_system`)).rejects.toThrow(
          /permission denied/
        );
        await client.query(`SET ROLE clawql_state_tenant`);
        await client.query(`SELECT set_config('clawql.org_id', 'org-a', false)`);
        await client.query(`SELECT set_config('clawql.state_access', 'system', false)`);
        const rows = await client.query(`SELECT org_id FROM clawql_state`);
        expect(rows.rows.every((row) => row.org_id === "org-a")).toBe(true);
        expect(rows.rows.some((row) => row.org_id == null)).toBe(false);
      } finally {
        await client.end();
      }
    });
  });

  it("app login cannot disable row-level security", async () => {
    await withHome(async () => {
      const { Client } = await import("pg");
      const client = new Client({ connectionString: dbUrl! });
      await client.connect();
      try {
        await expect(
          client.query(`ALTER TABLE clawql_state DISABLE ROW LEVEL SECURITY`)
        ).rejects.toThrow(/must be owner|permission denied/i);
      } finally {
        await client.end();
      }
    });
  });

  it("refuses a superuser or BYPASSRLS login role", async () => {
    const superuserUrl =
      process.env.CLAWQL_STATE_DATABASE_BOOTSTRAP_URL?.trim() ||
      process.env.CLAWQL_STATE_DATABASE_ADMIN_URL?.trim();
    if (!superuserUrl) return;
    await withHome(async (home) => {
      await resetStatePostgresPoolForTests();
      process.env.CLAWQL_STATE_DATABASE_URL = superuserUrl;
      await expect(
        writeJsonObjectFileAtomic(join(home, "orgs", "org-a", "Dashboard", "settings.json"), {
          org: "a",
        })
      ).rejects.toThrow(/must not be a superuser or BYPASSRLS|must not own clawql_state/);
    });
  });

  it("a non-superuser admin can list key-store paths", async () => {
    const adminUrl = process.env.CLAWQL_STATE_DATABASE_ADMIN_URL?.trim();
    if (!adminUrl) return;
    const { Client } = await import("pg");
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    try {
      const role = await admin.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
        `SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`
      );
      expect(role.rows[0]?.rolsuper).toBe(false);
      expect(role.rows[0]?.rolbypassrls).toBe(false);
      const owner = await admin.query<{ owner: string }>(
        `SELECT pg_get_userbyid(c.relowner) AS owner
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname = 'clawql_state'`
      );
      expect(owner.rows[0]?.owner).toBe(
        (await admin.query<{ current_user: string }>("SELECT current_user")).rows[0]?.current_user
      );
    } finally {
      await admin.end();
    }
    await withHome(async (home) => {
      await writeJsonObjectFileAtomic(join(home, "orgs", "org-a", "Auth", "api-keys.json"), {
        version: 1,
        keys: [],
      });
      await writeJsonObjectFileAtomic(join(home, "orgs", "org-b", "Auth", "api-keys.json"), {
        version: 1,
        keys: [],
      });
      const paths = await listPostgresJsonStatePaths();
      expect(paths).toEqual(
        expect.arrayContaining(["orgs/org-a/Auth/api-keys.json", "orgs/org-b/Auth/api-keys.json"])
      );
    });
  });

  it("a query made for an org never returns a row with no org", async () => {
    await withHome(async (home) => {
      await writeJsonObjectFileAtomic(join(home, "Auth", "identities.json"), { users: [] });
      await writeJsonObjectFileAtomic(join(home, "orgs", "org-a", "Dashboard", "settings.json"), {
        org: "a",
      });
      const asA = await queryStateAsRoleForTests({
        role: "tenant",
        orgId: "org-a",
        sql: "SELECT org_id FROM clawql_state",
      });
      expect(asA.rows.every((row) => (row as { org_id: string | null }).org_id === "org-a")).toBe(
        true
      );
      expect(asA.rows.some((row) => (row as { org_id: string | null }).org_id == null)).toBe(false);
    });
  });

  it("only the system role may read rows with empty org_id", async () => {
    await withHome(async (home) => {
      await writeJsonObjectFileAtomic(join(home, "Auth", "identities.json"), { users: [] });
      const system = await queryStateAsRoleForTests({
        role: "system",
        sql: "SELECT path FROM clawql_state WHERE org_id IS NULL",
      });
      expect(system.rows.length).toBeGreaterThan(0);
      const tenant = await queryStateAsRoleForTests({
        role: "tenant",
        orgId: "org-a",
        sql: "SELECT path FROM clawql_state WHERE org_id IS NULL",
      });
      expect(tenant.rows).toHaveLength(0);
    });
  });

  it("database down gives a clear error and never an empty org", async () => {
    await withHome(async (home) => {
      const path = join(home, "orgs", "org-a", "Dashboard", "settings.json");
      await writeJsonObjectFileAtomic(path, { ok: true });
      await resetStatePostgresPoolForTests();
      process.env.CLAWQL_STATE_DATABASE_URL = "postgres://clawql:clawql@127.0.0.1:1/clawql_state";
      await expect(readJsonObjectFile(path)).rejects.toThrow(/state database unavailable/);
    });
  });

  it("two processes making 1,000 changes to one store lose none", async () => {
    await withHome(async (home) => {
      const path = join(home, "orgs", "org-a", "Dashboard", "usage-limits.json");
      await updateJsonObject(path, () => ({ n: 0 }));
      await Promise.all([
        runTsWorker(workerPath, [path, "500"]),
        runTsWorker(workerPath, [path, "500"]),
      ]);
      expect(await readJsonObjectFile(path)).toEqual({ n: 1000 });
    });
  }, 60_000);

  it("migration dry run reports count and hash without writing rows", async () => {
    await withHome(async (home) => {
      const path = join(home, "orgs", "org-a", "Dashboard", "settings.json");
      await mkdir(join(home, "orgs", "org-a", "Dashboard"), { recursive: true });
      await writeFile(path, `${JSON.stringify({ keys: [1] }, null, 2)}\n`, "utf8");
      const result = await migrateJsonStateFromFiles({ home, dryRun: true });
      const store = result.stores.find((row) => row.path === path);
      expect(store?.count).toBe(1);
      expect(store?.hash).toBe(hashJsonObject({ keys: [1] }));
      expect(await readJsonObjectFile(path)).toBeNull();
    });
  });

  it("migration twice is safe and leaves files as a read-only copy", async () => {
    await withHome(async (home) => {
      const path = join(home, "Auth", "identities.json");
      await mkdir(join(home, "Auth"), { recursive: true });
      await writeFile(path, `${JSON.stringify({ version: 1, users: [] }, null, 2)}\n`, "utf8");
      const first = await migrateJsonStateFromFiles({ home });
      const second = await migrateJsonStateFromFiles({ home });
      expect(first.stores[0]?.hash).toBe(second.stores[0]?.hash);
      expect(await readJsonObjectFile(path)).toEqual({ version: 1, users: [] });
      const mode = (await import("node:fs/promises").then((fs) => fs.stat(path))).mode & 0o777;
      expect(mode).toBe(0o444);
    });
  });

  it("a corrupt file stops the migration", async () => {
    await withHome(async (home) => {
      const path = join(home, "Auth", "identities.json");
      await mkdir(join(home, "Auth"), { recursive: true });
      await writeFile(path, '{"half":', "utf8");
      await expect(migrateJsonStateFromFiles({ home })).rejects.toThrow(/corrupt JSON object file/);
    });
  });

  it("does not write connection secret files into the table", async () => {
    await withHome(async (home) => {
      const secret = join(home, "vault", "providers.json");
      await mkdir(join(home, "vault"), { recursive: true });
      await writeFile(secret, `${JSON.stringify({ githubToken: "not-a-real-secret" }, null, 2)}\n`);
      const result = await migrateJsonStateFromFiles({ home });
      expect(result.stores.some((row) => row.skipped && row.path === secret)).toBe(true);
      await chmod(secret, 0o600);
      expect(await readJsonObjectFile(secret)).toEqual({ githubToken: "not-a-real-secret" });
    });
  });

  it("helper writes of vault secret files stay on disk and create no table row", async () => {
    await withHome(async (home) => {
      const files = [
        join(home, "vault", "providers.json"),
        join(home, "vault", "connection-secrets.json"),
        join(home, "vault", "secrets-manager.json"),
        join(home, "orgs", "org-a", "vault", "connection-secrets.json"),
      ];
      for (const file of files) {
        await mkdir(join(file, ".."), { recursive: true });
        await writeJsonObjectFileAtomic(file, { kept: "on-disk" });
        expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ kept: "on-disk" });
        expect(await readJsonObjectFile(file)).toEqual({ kept: "on-disk" });
      }
      const rows = await queryStateAsRoleForTests({
        role: "system",
        sql: "SELECT path FROM clawql_state WHERE path LIKE 'vault/%' OR path LIKE '%/vault/%'",
      });
      expect(rows.rows).toHaveLength(0);
    });
  });

  it("helper writes of oauth-pending.json stay on disk and create no table row", async () => {
    await withHome(async (home) => {
      const file = join(home, "Connections", "oauth-pending.json");
      await mkdir(join(home, "Connections"), { recursive: true });
      await writeJsonObjectFileAtomic(file, {
        pending: [{ codeVerifier: "pkce-not-real", clientSecret: "oauth-not-real" }],
      });
      expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
        pending: [{ codeVerifier: "pkce-not-real", clientSecret: "oauth-not-real" }],
      });
      const migrated = await migrateJsonStateFromFiles({ home, dryRun: true });
      expect(migrated.stores.some((row) => row.skipped && row.path === file)).toBe(true);
      const rows = await queryStateAsRoleForTests({
        role: "system",
        sql: "SELECT path FROM clawql_state WHERE path LIKE '%oauth-pending.json'",
      });
      expect(rows.rows).toHaveLength(0);
    });
  });

  it("helper writes of step-up-totp.json stay on disk and create no table row", async () => {
    await withHome(async (home) => {
      const files = [
        join(home, "Payments", "step-up-totp.json"),
        join(home, "orgs", "org-a", "Payments", "step-up-totp.json"),
      ];
      const body = {
        subjects: {
          usr_inventory: {
            subjectId: "usr_inventory",
            secretBase32: "totp-not-real",
            enrolledAt: "2026-01-01T00:00:00.000Z",
          },
        },
      };
      for (const file of files) {
        await mkdir(join(file, ".."), { recursive: true });
        await writeJsonObjectFileAtomic(file, body);
        expect(JSON.parse(await readFile(file, "utf8"))).toEqual(body);
        expect(await readJsonObjectFile(file)).toEqual(body);
      }
      const migrated = await migrateJsonStateFromFiles({ home });
      for (const file of files) {
        expect(migrated.stores.some((row) => row.skipped && row.path === file)).toBe(true);
        expect(JSON.parse(await readFile(file, "utf8"))).toEqual(body);
      }
      const systemRows = await queryStateAsRoleForTests({
        role: "system",
        sql: "SELECT path, body FROM clawql_state WHERE path LIKE '%step-up-totp.json' OR body::text LIKE '%totp-not-real%'",
      });
      expect(systemRows.rows).toHaveLength(0);
      const orgRows = await queryStateAsRoleForTests({
        role: "tenant",
        orgId: "org-a",
        sql: "SELECT path, body FROM clawql_state WHERE path LIKE '%step-up-totp.json' OR body::text LIKE '%totp-not-real%'",
      });
      expect(orgRows.rows).toHaveLength(0);
    });
  });

  it("helper writes of payments.json and push-devices.json stay on disk and create no table row", async () => {
    await withHome(async (home) => {
      const cases = [
        {
          file: join(home, "Payments", "payments.json"),
          body: { stripe: { webhookSecret: "whsec-not-real" } },
          needle: "whsec-not-real",
        },
        {
          file: join(home, "orgs", "org-a", "Payments", "payments.json"),
          body: { stripe: { webhookSecret: "whsec-org-not-real" } },
          needle: "whsec-org-not-real",
        },
        {
          file: join(home, "Auth", "push-devices.json"),
          body: { version: 1, devices: [{ token: "push-not-real" }] },
          needle: "push-not-real",
        },
        {
          file: join(home, "orgs", "org-a", "Auth", "push-devices.json"),
          body: { version: 1, devices: [{ token: "push-org-not-real" }] },
          needle: "push-org-not-real",
        },
      ];
      for (const row of cases) {
        await mkdir(join(row.file, ".."), { recursive: true });
        await writeJsonObjectFileAtomic(row.file, row.body);
        expect(JSON.parse(await readFile(row.file, "utf8"))).toEqual(row.body);
        expect(await readJsonObjectFile(row.file)).toEqual(row.body);
      }
      const migrated = await migrateJsonStateFromFiles({ home });
      for (const row of cases) {
        expect(migrated.stores.some((store) => store.skipped && store.path === row.file)).toBe(
          true
        );
        expect(JSON.parse(await readFile(row.file, "utf8"))).toEqual(row.body);
      }
      const needles = cases.map((row) => `body::text LIKE '%${row.needle}%'`).join(" OR ");
      const systemRows = await queryStateAsRoleForTests({
        role: "system",
        sql: `SELECT path, body FROM clawql_state WHERE path LIKE '%payments.json' OR path LIKE '%push-devices.json' OR ${needles}`,
      });
      expect(systemRows.rows).toHaveLength(0);
      const orgRows = await queryStateAsRoleForTests({
        role: "tenant",
        orgId: "org-a",
        sql: `SELECT path, body FROM clawql_state WHERE path LIKE '%payments.json' OR path LIKE '%push-devices.json' OR ${needles}`,
      });
      expect(orgRows.rows).toHaveLength(0);
    });
  });

  it("helper writes of agent-chat-automations.json stay on disk and create no table row", async () => {
    await withHome(async (home) => {
      const cases = [
        {
          file: join(home, "Dashboard", "agent-chat-automations.json"),
          body: {
            version: 1,
            automations: [{ id: "auto_1", webhookToken: "webhook-not-real" }],
            triggers: [],
          },
          needle: "webhook-not-real",
        },
        {
          file: join(home, "orgs", "org-a", "Dashboard", "agent-chat-automations.json"),
          body: {
            version: 1,
            automations: [{ id: "auto_org", webhookToken: "webhook-org-not-real" }],
            triggers: [],
          },
          needle: "webhook-org-not-real",
        },
      ];
      for (const row of cases) {
        await mkdir(join(row.file, ".."), { recursive: true });
        await writeJsonObjectFileAtomic(row.file, row.body);
        expect(JSON.parse(await readFile(row.file, "utf8"))).toEqual(row.body);
        expect(await readJsonObjectFile(row.file)).toEqual(row.body);
      }
      const migrated = await migrateJsonStateFromFiles({ home });
      for (const row of cases) {
        expect(migrated.stores.some((store) => store.skipped && store.path === row.file)).toBe(
          true
        );
        expect(JSON.parse(await readFile(row.file, "utf8"))).toEqual(row.body);
      }
      const needles = cases.map((row) => `body::text LIKE '%${row.needle}%'`).join(" OR ");
      const systemRows = await queryStateAsRoleForTests({
        role: "system",
        sql: `SELECT path, body FROM clawql_state WHERE path LIKE '%agent-chat-automations.json' OR ${needles}`,
      });
      expect(systemRows.rows).toHaveLength(0);
      const orgRows = await queryStateAsRoleForTests({
        role: "tenant",
        orgId: "org-a",
        sql: `SELECT path, body FROM clawql_state WHERE path LIKE '%agent-chat-automations.json' OR ${needles}`,
      });
      expect(orgRows.rows).toHaveLength(0);
    });
  });

  it("helper writes of sources, pending-sources, and subscriptions stay on disk and create no table row", async () => {
    await withHome(async (home) => {
      const cases = [
        {
          file: join(home, "sources.json"),
          body: {
            version: 1,
            sources: [
              {
                id: "stdio",
                mcpEnv: { TOKEN: "mcp-env-not-real" },
                cliEnv: { TOKEN: "cli-env-not-real" },
              },
            ],
          },
          needles: ["mcp-env-not-real", "cli-env-not-real"],
        },
        {
          file: join(home, "orgs", "org-a", "sources.json"),
          body: {
            version: 1,
            sources: [
              {
                id: "stdio-org",
                mcpEnv: { TOKEN: "mcp-env-org-not-real" },
                cliEnv: { TOKEN: "cli-env-org-not-real" },
              },
            ],
          },
          needles: ["mcp-env-org-not-real", "cli-env-org-not-real"],
        },
        {
          file: join(home, "pending-sources", "psp_abcdefgh.json"),
          body: {
            version: 1,
            proposalId: "psp_abcdefgh",
            entry: {
              id: "stdio",
              mcpEnv: { TOKEN: "pending-mcp-not-real" },
              cliEnv: { TOKEN: "pending-cli-not-real" },
            },
          },
          needles: ["pending-mcp-not-real", "pending-cli-not-real"],
        },
        {
          file: join(home, "orgs", "org-a", "pending-sources", "psp_orgabcd.json"),
          body: {
            version: 1,
            proposalId: "psp_orgabcd",
            entry: {
              id: "stdio-org",
              mcpEnv: { TOKEN: "pending-mcp-org-not-real" },
              cliEnv: { TOKEN: "pending-cli-org-not-real" },
            },
          },
          needles: ["pending-mcp-org-not-real", "pending-cli-org-not-real"],
        },
        {
          file: join(home, "mcp-events", "subscriptions.json"),
          body: {
            version: 1,
            subscriptions: [
              {
                id: "sub_1",
                secret: "whsec-events-not-real",
                previousSecret: "whsec-prev-not-real",
                accessToken: "access-not-real",
              },
            ],
          },
          needles: ["whsec-events-not-real", "whsec-prev-not-real", "access-not-real"],
        },
        {
          file: join(home, ".clawql", "mcp-events", "subscriptions.json"),
          body: {
            version: 1,
            subscriptions: [
              {
                id: "sub_dot",
                secret: "whsec-dot-not-real",
                previousSecret: "whsec-dot-prev-not-real",
                accessToken: "access-dot-not-real",
              },
            ],
          },
          needles: ["whsec-dot-not-real", "whsec-dot-prev-not-real", "access-dot-not-real"],
        },
        {
          file: join(home, "orgs", "org-a", "mcp-events", "subscriptions.json"),
          body: {
            version: 1,
            subscriptions: [
              {
                id: "sub_org",
                secret: "whsec-org-not-real",
                previousSecret: "whsec-org-prev-not-real",
                accessToken: "access-org-not-real",
              },
            ],
          },
          needles: ["whsec-org-not-real", "whsec-org-prev-not-real", "access-org-not-real"],
        },
      ];
      for (const row of cases) {
        await mkdir(join(row.file, ".."), { recursive: true });
        await writeJsonObjectFileAtomic(row.file, row.body);
        expect(JSON.parse(await readFile(row.file, "utf8"))).toEqual(row.body);
        expect(await readJsonObjectFile(row.file)).toEqual(row.body);
      }
      const migrated = await migrateJsonStateFromFiles({ home });
      for (const row of cases) {
        expect(migrated.stores.some((store) => store.skipped && store.path === row.file)).toBe(
          true
        );
        expect(JSON.parse(await readFile(row.file, "utf8"))).toEqual(row.body);
      }
      const needles = cases
        .flatMap((row) => row.needles)
        .map((needle) => `body::text LIKE '%${needle}%'`)
        .join(" OR ");
      const systemRows = await queryStateAsRoleForTests({
        role: "system",
        sql: `SELECT path, body FROM clawql_state WHERE path LIKE '%sources.json' OR path LIKE '%pending-sources/%' OR path LIKE '%subscriptions.json' OR ${needles}`,
      });
      expect(systemRows.rows).toHaveLength(0);
      const orgRows = await queryStateAsRoleForTests({
        role: "tenant",
        orgId: "org-a",
        sql: `SELECT path, body FROM clawql_state WHERE path LIKE '%sources.json' OR path LIKE '%pending-sources/%' OR path LIKE '%subscriptions.json' OR ${needles}`,
      });
      expect(orgRows.rows).toHaveLength(0);
    });
  });

  it("helper writes of pending-actions and pending-executions stay on disk and create no table row", async () => {
    await withHome(async (home) => {
      const cases = [
        {
          file: join(home, "Payments", "pending-actions", "act_1.json"),
          body: {
            actionId: "act_1",
            confirmationCode: "code-not-real",
            args: { note: "staged-args-not-real" },
          },
          needles: ["code-not-real", "staged-args-not-real"],
        },
        {
          file: join(home, "orgs", "org-a", "Payments", "pending-actions", "act_org.json"),
          body: {
            actionId: "act_org",
            confirmationCode: "code-org-not-real",
            args: { note: "staged-args-org-not-real" },
          },
          needles: ["code-org-not-real", "staged-args-org-not-real"],
        },
        {
          file: join(home, "pending-executions", "pex_1.json"),
          body: {
            version: 1,
            executionId: "pex_1",
            args: { apiKey: "pending-exec-not-real" },
          },
          needles: ["pending-exec-not-real"],
        },
        {
          file: join(home, "orgs", "org-a", "pending-executions", "pex_org.json"),
          body: {
            version: 1,
            executionId: "pex_org",
            args: { apiKey: "pending-exec-org-not-real" },
          },
          needles: ["pending-exec-org-not-real"],
        },
      ];
      for (const row of cases) {
        await mkdir(join(row.file, ".."), { recursive: true });
        await writeJsonObjectFileAtomic(row.file, row.body);
        expect(JSON.parse(await readFile(row.file, "utf8"))).toEqual(row.body);
        expect(await readJsonObjectFile(row.file)).toEqual(row.body);
      }
      const migrated = await migrateJsonStateFromFiles({ home });
      for (const row of cases) {
        expect(migrated.stores.some((store) => store.skipped && store.path === row.file)).toBe(
          true
        );
        expect(JSON.parse(await readFile(row.file, "utf8"))).toEqual(row.body);
      }
      const needles = cases
        .flatMap((row) => row.needles)
        .map((needle) => `body::text LIKE '%${needle}%'`)
        .join(" OR ");
      const systemRows = await queryStateAsRoleForTests({
        role: "system",
        sql: `SELECT path, body FROM clawql_state WHERE path LIKE '%pending-actions/%' OR path LIKE '%pending-executions/%' OR ${needles}`,
      });
      expect(systemRows.rows).toHaveLength(0);
      const orgRows = await queryStateAsRoleForTests({
        role: "tenant",
        orgId: "org-a",
        sql: `SELECT path, body FROM clawql_state WHERE path LIKE '%pending-actions/%' OR path LIKE '%pending-executions/%' OR ${needles}`,
      });
      expect(orgRows.rows).toHaveLength(0);
    });
  });

  it("helper writes of challenges, checkpoints, and density bags stay on disk and create no table row", async () => {
    await withHome(async (home) => {
      const cases = [
        {
          file: join(home, "Dashboard", "approve-challenges", "abcd.json"),
          body: { challenge: "challenge-not-real", userId: "u" },
          needles: ["challenge-not-real"],
        },
        {
          file: join(home, "orgs", "org-a", "Dashboard", "approve-challenges", "efgh.json"),
          body: { challenge: "challenge-org-not-real", userId: "u" },
          needles: ["challenge-org-not-real"],
        },
        {
          file: join(home, "Dashboard", "agent-checkpoints", "acs_1", "ckpt_1.json"),
          body: {
            id: "ckpt_1",
            beforeFiles: { ".env": { text: "TOKEN=checkpoint-env-not-real", kind: "text" } },
          },
          needles: ["checkpoint-env-not-real"],
        },
        {
          file: join(home, "Dashboard", "agent-checkpoints", "acs_1", "tip-snapshot.json"),
          body: {
            sessionId: "acs_1",
            files: { ".env": { text: "TOKEN=tip-env-not-real", kind: "text" } },
          },
          needles: ["tip-env-not-real"],
        },
        {
          file: join(
            home,
            "orgs",
            "org-a",
            "Dashboard",
            "agent-checkpoints",
            "acs_1",
            "ckpt_org.json"
          ),
          body: {
            id: "ckpt_org",
            beforeFiles: { ".env": { text: "TOKEN=checkpoint-org-not-real", kind: "text" } },
          },
          needles: ["checkpoint-org-not-real"],
        },
        {
          file: join(home, "density-bags", "bag_00000001_abcd.json"),
          body: {
            agentId: "bag_00000001_abcd",
            pendingTool: { arguments: { apiKey: "bag-arg-not-real" } },
          },
          needles: ["bag-arg-not-real"],
        },
        {
          file: join(home, "orgs", "org-a", "density-bags", "dens_00000001_abcd.json"),
          body: {
            agentId: "dens_00000001_abcd",
            pendingTool: { arguments: { apiKey: "bag-arg-org-not-real" } },
          },
          needles: ["bag-arg-org-not-real"],
        },
      ];
      for (const row of cases) {
        await mkdir(join(row.file, ".."), { recursive: true });
        await writeJsonObjectFileAtomic(row.file, row.body);
        expect(JSON.parse(await readFile(row.file, "utf8"))).toEqual(row.body);
        expect(await readJsonObjectFile(row.file)).toEqual(row.body);
      }
      const migrated = await migrateJsonStateFromFiles({ home });
      for (const row of cases) {
        expect(migrated.stores.some((store) => store.skipped && store.path === row.file)).toBe(
          true
        );
        expect(JSON.parse(await readFile(row.file, "utf8"))).toEqual(row.body);
      }
      const needles = cases
        .flatMap((row) => row.needles)
        .map((needle) => `body::text LIKE '%${needle}%'`)
        .join(" OR ");
      const systemRows = await queryStateAsRoleForTests({
        role: "system",
        sql: `SELECT path, body FROM clawql_state WHERE path LIKE '%approve-challenges/%' OR path LIKE '%agent-checkpoints/%' OR path LIKE '%density-bags/%' OR ${needles}`,
      });
      expect(systemRows.rows).toHaveLength(0);
      const orgRows = await queryStateAsRoleForTests({
        role: "tenant",
        orgId: "org-a",
        sql: `SELECT path, body FROM clawql_state WHERE path LIKE '%approve-challenges/%' OR path LIKE '%agent-checkpoints/%' OR path LIKE '%density-bags/%' OR ${needles}`,
      });
      expect(orgRows.rows).toHaveLength(0);
    });
  });

  it("migrates agent-sessions.json into one encrypted row per thread", async () => {
    await withHome(async (home) => {
      process.env.CLAWQL_CONNECTION_SECRETS_KEY = "b".repeat(64);
      const file = join(home, "orgs", "org-a", "Dashboard", "agent-sessions.json");
      const body = {
        version: 2,
        sessions: [
          {
            id: "acs_org",
            title: "Org thread",
            messages: [{ text: "session-msg-org-not-real" }],
            lastCommandResult: { output: "session-cmd-org-not-real" },
            pendingPermission: { argumentsJson: "session-args-org-not-real" },
            browserCaptures: [{ html: "session-html-org-not-real" }],
          },
        ],
      };
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, `${JSON.stringify(body, null, 2)}\n`, "utf8");
      const first = await migrateJsonStateFromFiles({ home });
      const second = await migrateJsonStateFromFiles({ home });
      expect(first.stores.some((store) => store.path === file && !store.skipped)).toBe(true);
      expect(second.stores.some((store) => store.path === file && !store.skipped)).toBe(true);
      const thread = await readJsonObjectFile(
        join(home, "orgs", "org-a", "Dashboard", "agent-sessions", "acs_org.json")
      );
      expect(thread?.encryptedSecrets).toEqual(expect.stringContaining("clawql-conn-v1:"));
      expect(JSON.stringify(thread)).not.toContain("session-msg-org-not-real");
      const wrongOrg = await queryStateAsRoleForTests({
        role: "tenant",
        orgId: "org-b",
        sql: `SELECT path FROM clawql_state WHERE path LIKE '%agent-sessions%'`,
      });
      expect(wrongOrg.rows).toHaveLength(0);
      const needles = [
        "session-msg-org-not-real",
        "session-cmd-org-not-real",
        "session-args-org-not-real",
        "session-html-org-not-real",
      ]
        .map((needle) => `body::text LIKE '%${needle}%'`)
        .join(" OR ");
      const leaked = await queryStateAsRoleForTests({
        role: "tenant",
        orgId: "org-a",
        sql: `SELECT path FROM clawql_state WHERE ${needles}`,
      });
      expect(leaked.rows).toHaveLength(0);
    });
  });

  it("helper writes of money-requests, repositories, and acp-agents stay on disk and create no table row", async () => {
    await withHome(async (home) => {
      const cases = [
        {
          file: join(home, "Payments", "money-requests.json"),
          body: {
            version: 1,
            requests: {
              r1: {
                inviteUrl:
                  "https://pay.example/credits/request/invite?request_id=r1&token=invite-token-not-real",
              },
            },
          },
          needles: ["invite-token-not-real"],
        },
        {
          file: join(home, "orgs", "org-a", "Payments", "money-requests.json"),
          body: {
            version: 1,
            requests: {
              r2: {
                inviteUrl:
                  "https://pay.example/credits/request/invite?request_id=r2&token=invite-token-org-not-real",
              },
            },
          },
          needles: ["invite-token-org-not-real"],
        },
        {
          file: join(home, "Dashboard", "repositories.json"),
          body: {
            version: 1,
            repositories: [{ setupCommand: "export TOKEN=repo-cmd-not-real" }],
          },
          needles: ["repo-cmd-not-real"],
        },
        {
          file: join(home, "orgs", "org-a", "Dashboard", "repositories.json"),
          body: {
            version: 1,
            repositories: [{ setupCommand: "export TOKEN=repo-org-not-real" }],
          },
          needles: ["repo-org-not-real"],
        },
        {
          file: join(home, "Dashboard", "acp-agents.json"),
          body: {
            version: 1,
            agents: [
              {
                command: "agent --token acp-token-not-real",
                argv: ["agent", "--token", "acp-token-not-real"],
              },
            ],
          },
          needles: ["acp-token-not-real"],
        },
        {
          file: join(home, "orgs", "org-a", "Dashboard", "acp-agents.json"),
          body: {
            version: 1,
            agents: [
              {
                command: "agent --token acp-token-org-not-real",
                argv: ["agent", "--token", "acp-token-org-not-real"],
              },
            ],
          },
          needles: ["acp-token-org-not-real"],
        },
      ];
      for (const row of cases) {
        await mkdir(join(row.file, ".."), { recursive: true });
        await writeJsonObjectFileAtomic(row.file, row.body);
        expect(JSON.parse(await readFile(row.file, "utf8"))).toEqual(row.body);
        expect(await readJsonObjectFile(row.file)).toEqual(row.body);
      }
      const migrated = await migrateJsonStateFromFiles({ home });
      for (const row of cases) {
        expect(migrated.stores.some((store) => store.skipped && store.path === row.file)).toBe(
          true
        );
        expect(JSON.parse(await readFile(row.file, "utf8"))).toEqual(row.body);
      }
      const needles = cases
        .flatMap((row) => row.needles)
        .map((needle) => `body::text LIKE '%${needle}%'`)
        .join(" OR ");
      const systemRows = await queryStateAsRoleForTests({
        role: "system",
        sql: `SELECT path, body FROM clawql_state WHERE path LIKE '%money-requests.json' OR path LIKE '%repositories.json' OR path LIKE '%acp-agents.json' OR ${needles}`,
      });
      expect(systemRows.rows).toHaveLength(0);
      const orgRows = await queryStateAsRoleForTests({
        role: "tenant",
        orgId: "org-a",
        sql: `SELECT path, body FROM clawql_state WHERE path LIKE '%money-requests.json' OR path LIKE '%repositories.json' OR path LIKE '%acp-agents.json' OR ${needles}`,
      });
      expect(orgRows.rows).toHaveLength(0);
    });
  });

  it("migrates org-credits.json into one encrypted row per org", async () => {
    await withHome(async (home) => {
      process.env.CLAWQL_CONNECTION_SECRETS_KEY = "b".repeat(64);
      const file = join(home, "Payments", "org-credits.json");
      const body = {
        version: 1,
        orgs: {
          "org-a": {
            orgId: "org-a",
            storeOriginalTransactionId: "purchase-token-not-real",
            stripeCheckoutSessionId: "cs_test_not_real",
          },
          "org-b": {
            orgId: "org-b",
            storeOriginalTransactionId: "purchase-token-b-not-real",
          },
        },
      };
      await mkdir(join(home, "Payments"), { recursive: true });
      await writeFile(file, `${JSON.stringify(body, null, 2)}\n`, "utf8");
      const first = await migrateJsonStateFromFiles({ home });
      const second = await migrateJsonStateFromFiles({ home });
      expect(first.stores.some((store) => store.path === file && !store.skipped)).toBe(true);
      expect(second.stores.some((store) => store.path === file && !store.skipped)).toBe(true);
      const orgA = await readJsonObjectFile(
        join(home, "orgs", "org-a", "Payments", "org-credits.json")
      );
      expect(JSON.stringify(orgA)).not.toContain("purchase-token-not-real");
      expect(JSON.stringify(orgA)).toContain("clawql-conn-v1:");
      const wrongOrg = await queryStateAsRoleForTests({
        role: "tenant",
        orgId: "org-b",
        sql: `SELECT path, body FROM clawql_state WHERE path = 'orgs/org-a/Payments/org-credits.json'`,
      });
      expect(wrongOrg.rows).toHaveLength(0);
      const leaked = await queryStateAsRoleForTests({
        role: "system",
        sql: `SELECT path FROM clawql_state WHERE body::text LIKE '%purchase-token-not-real%' OR body::text LIKE '%cs_test_not_real%'`,
      });
      expect(leaked.rows).toHaveLength(0);
    });
  });

  it("helper writes of path-map stay on disk and create no table row", async () => {
    await withHome(async (home) => {
      const cases = [
        {
          file: join(home, ".clawql", "path-map.json"),
          body: {
            version: 1,
            entries: [{ pathId: "p1", path: "Memory/a.md", hmacKey: "hmac-key-not-real" }],
          },
          needles: ["hmac-key-not-real"],
        },
        {
          file: join(home, "Memory", ".clawql", "path-map.json"),
          body: {
            version: 1,
            entries: [{ pathId: "p2", path: "Memory/b.md", hmacKey: "hmac-key-memory-not-real" }],
          },
          needles: ["hmac-key-memory-not-real"],
        },
        {
          file: join(home, "orgs", "org-a", ".clawql", "path-map.json"),
          body: {
            version: 1,
            entries: [{ pathId: "p3", path: "Memory/c.md", hmacKey: "hmac-key-org-not-real" }],
          },
          needles: ["hmac-key-org-not-real"],
        },
        {
          file: join(home, "orgs", "org-a", "Memory", ".clawql", "path-map.json"),
          body: {
            version: 1,
            entries: [
              { pathId: "p4", path: "Memory/d.md", hmacKey: "hmac-key-org-memory-not-real" },
            ],
          },
          needles: ["hmac-key-org-memory-not-real"],
        },
      ];
      for (const row of cases) {
        await mkdir(join(row.file, ".."), { recursive: true });
        await writeJsonObjectFileAtomic(row.file, row.body);
        expect(JSON.parse(await readFile(row.file, "utf8"))).toEqual(row.body);
        expect(await readJsonObjectFile(row.file)).toEqual(row.body);
      }
      const migrated = await migrateJsonStateFromFiles({ home });
      for (const row of cases) {
        expect(migrated.stores.some((store) => store.skipped && store.path === row.file)).toBe(
          true
        );
        expect(JSON.parse(await readFile(row.file, "utf8"))).toEqual(row.body);
      }
      const needles = cases
        .flatMap((row) => row.needles)
        .map((needle) => `body::text LIKE '%${needle}%'`)
        .join(" OR ");
      const systemRows = await queryStateAsRoleForTests({
        role: "system",
        sql: `SELECT path, body FROM clawql_state WHERE path LIKE '%path-map.json' OR ${needles}`,
      });
      expect(systemRows.rows).toHaveLength(0);
      const orgRows = await queryStateAsRoleForTests({
        role: "tenant",
        orgId: "org-a",
        sql: `SELECT path, body FROM clawql_state WHERE path LIKE '%path-map.json' OR ${needles}`,
      });
      expect(orgRows.rows).toHaveLength(0);
    });
  });

  it("releases the connection when the role check fails and recovers", async () => {
    const adminUrl =
      process.env.CLAWQL_STATE_DATABASE_BOOTSTRAP_URL?.trim() ||
      process.env.CLAWQL_STATE_DATABASE_ADMIN_URL?.trim();
    if (!adminUrl) return;
    await withHome(async (home) => {
      const path = join(home, "Auth", "identities.json");
      await writeJsonObjectFileAtomic(path, { users: [] });
      const prevSystem = process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL;
      process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL = adminUrl;
      await resetStatePostgresPoolForTests();
      for (let i = 0; i < 9; i++) {
        const started = Date.now();
        await expect(readJsonObjectFile(path)).rejects.toThrow(
          /must not be a superuser or BYPASSRLS|must not own clawql_state/
        );
        expect(Date.now() - started).toBeLessThan(4_000);
      }
      process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL = prevSystem;
      await resetStatePostgresPoolForTests();
      expect(await readJsonObjectFile(path)).toEqual({ users: [] });
      await writeJsonObjectFileAtomic(path, { users: [{ id: "recovered" }] });
      expect(await readJsonObjectFile(path)).toEqual({ users: [{ id: "recovered" }] });
    });
  }, 30_000);

  it("eight updates that read another store complete", async () => {
    await withHome(async (home) => {
      const other = join(home, "orgs", "org-a", "Dashboard", "usage-limits.json");
      await writeJsonObjectFileAtomic(other, { n: 7 });
      const paths = Array.from({ length: 8 }, (_, i) =>
        join(home, "orgs", "org-a", "Dashboard", "chats", "threads", `nest-${i}`, "meta.json")
      );
      await Promise.all(
        paths.map((path) =>
          updateJsonObject(path, async () => {
            const seen = await readJsonObjectFile(other);
            return { saw: seen?.n ?? null };
          })
        )
      );
      for (const path of paths) {
        expect(await readJsonObjectFile(path)).toEqual({ saw: 7 });
      }
    });
  }, 20_000);

  it("a stuck connection attempt times out", async () => {
    await withHome(async (home) => {
      const path = join(home, "orgs", "org-a", "Dashboard", "settings.json");
      await writeJsonObjectFileAtomic(path, { ok: true });
      await resetStatePostgresPoolForTests();
      process.env.CLAWQL_STATE_DATABASE_URL =
        "postgres://clawql_state_app:clawql_state_app@192.0.2.1:5432/clawql_state";
      const started = Date.now();
      await expect(readJsonObjectFile(path)).rejects.toThrow(/state database unavailable/);
      const elapsed = Date.now() - started;
      expect(elapsed).toBeLessThan(12_000);
    });
  }, 20_000);

  it("shares agent-chat-cloud-turn signals across hosts via CLAWQL_STATE_HOME", async () => {
    await withHome(async (homeA) => {
      const homeB = await mkdtemp(join(tmpdir(), "clawql-state-cloud-turn-b-"));
      const clusterKey = await mkdtemp(join(tmpdir(), "clawql-state-cluster-"));
      const pathA = join(
        homeA,
        "orgs",
        "org-a",
        "Dashboard",
        "agent-chat-cloud-turn",
        "sess-shared.json"
      );
      const pathB = join(
        homeB,
        "orgs",
        "org-a",
        "Dashboard",
        "agent-chat-cloud-turn",
        "sess-shared.json"
      );
      const relativePath = "orgs/org-a/Dashboard/agent-chat-cloud-turn/sess-shared.json";
      const heartbeatAt = "2026-12-26T00:00:00.000Z";
      const stopAt = "2026-12-26T00:00:05.000Z";

      const prevHome = process.env.CLAWQL_HOME;
      const prevCluster = process.env.CLAWQL_STATE_HOME;
      process.env.CLAWQL_STATE_HOME = clusterKey;
      try {
        process.env.CLAWQL_HOME = homeA;
        await resetStatePostgresPoolForTests();
        await writeJsonObjectFileAtomic(pathA, {
          sessionId: "sess-shared",
          heartbeatAt,
        });
        await expect(access(pathA)).rejects.toMatchObject({ code: "ENOENT" });
        await expect(access(pathB)).rejects.toMatchObject({ code: "ENOENT" });

        process.env.CLAWQL_HOME = homeB;
        await resetStatePostgresPoolForTests();
        expect(await readJsonObjectFile(pathB)).toMatchObject({ heartbeatAt });

        await updateJsonObject(pathB, (current) => ({
          ...(current ?? {}),
          sessionId: "sess-shared",
          turnStopRequestedAt: stopAt,
        }));

        process.env.CLAWQL_HOME = homeA;
        await resetStatePostgresPoolForTests();
        expect(await readJsonObjectFile(pathA)).toMatchObject({
          heartbeatAt,
          turnStopRequestedAt: stopAt,
        });

        const orgARows = await queryStateAsRoleForTests({
          role: "tenant",
          orgId: "org-a",
          sql: `SELECT home, path FROM clawql_state
                WHERE path = $1 AND home = $2`,
          params: [relativePath, clusterKey],
        });
        expect(orgARows.rows).toHaveLength(1);

        const orgBRows = await queryStateAsRoleForTests({
          role: "tenant",
          orgId: "org-b",
          sql: `SELECT path FROM clawql_state
                WHERE path = $1`,
          params: [relativePath],
        });
        expect(orgBRows.rows).toHaveLength(0);
      } finally {
        if (prevHome === undefined) delete process.env.CLAWQL_HOME;
        else process.env.CLAWQL_HOME = prevHome;
        if (prevCluster === undefined) delete process.env.CLAWQL_STATE_HOME;
        else process.env.CLAWQL_STATE_HOME = prevCluster;
        await resetStatePostgresPoolForTests();
      }
    });
  });

  it("keys rows by the path relative to CLAWQL_HOME for two homes", async () => {
    await withHome(async (homeA) => {
      const homeB = await mkdtemp(join(tmpdir(), "clawql-state-home-b-"));
      const pathA = join(homeA, "Auth", "identities.json");
      const pathB = join(homeB, "Auth", "identities.json");
      await writeJsonObjectFileAtomic(pathA, { home: "a" });
      const prev = process.env.CLAWQL_HOME;
      process.env.CLAWQL_HOME = homeB;
      await resetStatePostgresPoolForTests();
      try {
        await writeJsonObjectFileAtomic(pathB, { home: "b" });
        expect(await readJsonObjectFile(pathB)).toEqual({ home: "b" });
      } finally {
        process.env.CLAWQL_HOME = prev;
        await resetStatePostgresPoolForTests();
      }
      expect(await readJsonObjectFile(pathA)).toEqual({ home: "a" });
      const rows = await queryStateAsRoleForTests({
        role: "system",
        sql: "SELECT home, path FROM clawql_state WHERE path = 'Auth/identities.json' ORDER BY home",
      });
      expect(rows.rows).toHaveLength(2);
      const homes = (rows.rows as Array<{ home: string; path: string }>).map((row) => row.home);
      expect(homes).toContain(homeA);
      expect(homes).toContain(homeB);
      expect(
        (rows.rows as Array<{ path: string }>).every((row) => row.path === "Auth/identities.json")
      ).toBe(true);
    });
  });

  it("migration --home copies that home when CLAWQL_HOME points elsewhere", async () => {
    await withHome(async () => {
      const migrateHome = await mkdtemp(join(tmpdir(), "clawql-state-migrate-home-"));
      const path = join(migrateHome, "Auth", "identities.json");
      await mkdir(join(migrateHome, "Auth"), { recursive: true });
      await writeFile(path, `${JSON.stringify({ version: 1, users: [] }, null, 2)}\n`, "utf8");
      const result = await migrateJsonStateFromFiles({ home: migrateHome });
      expect(result.stores.some((row) => row.path === path && !row.skipped)).toBe(true);
      const prev = process.env.CLAWQL_HOME;
      process.env.CLAWQL_HOME = migrateHome;
      await resetStatePostgresPoolForTests();
      try {
        expect(await readJsonObjectFile(path)).toEqual({ version: 1, users: [] });
        const rows = await queryStateAsRoleForTests({
          role: "system",
          sql: "SELECT home, path FROM clawql_state WHERE path = 'Auth/identities.json'",
        });
        expect(rows.rows).toEqual([{ home: migrateHome, path: "Auth/identities.json" }]);
      } finally {
        process.env.CLAWQL_HOME = prev;
        await resetStatePostgresPoolForTests();
      }
    });
  });

  it("migration copies only the allowlist and leaves other JSON writable", async () => {
    await withHome(async (home) => {
      const allowed = join(home, "Auth", "identities.json");
      const other = join(home, "notes.json");
      const secret = join(home, "Payments", "money-requests.json");
      await mkdir(join(home, "Auth"), { recursive: true });
      await mkdir(join(home, "Payments"), { recursive: true });
      await writeFile(allowed, `${JSON.stringify({ version: 1, users: [] }, null, 2)}\n`, "utf8");
      await writeFile(other, `${JSON.stringify({ keep: true }, null, 2)}\n`, "utf8");
      await writeFile(
        secret,
        `${JSON.stringify({ token: "invite-token-not-real" }, null, 2)}\n`,
        "utf8"
      );
      const result = await migrateJsonStateFromFiles({ home });
      expect(result.stores.some((row) => row.path === allowed && !row.skipped)).toBe(true);
      expect(result.stores.some((row) => row.path === other && row.skipped)).toBe(true);
      expect(result.stores.some((row) => row.path === secret && row.skipped)).toBe(true);
      const allowedMode =
        (await import("node:fs/promises").then((fs) => fs.stat(allowed))).mode & 0o777;
      const otherMode =
        (await import("node:fs/promises").then((fs) => fs.stat(other))).mode & 0o777;
      const secretMode =
        (await import("node:fs/promises").then((fs) => fs.stat(secret))).mode & 0o777;
      expect(allowedMode).toBe(0o444);
      expect(otherMode).not.toBe(0o444);
      expect(secretMode).not.toBe(0o444);
      expect(JSON.parse(await readFile(other, "utf8"))).toEqual({ keep: true });
      const rows = await queryStateAsRoleForTests({
        role: "system",
        sql: "SELECT path FROM clawql_state",
      });
      expect((rows.rows as Array<{ path: string }>).map((row) => row.path)).toEqual([
        "Auth/identities.json",
      ]);
    });
  });

  it("shares rows across two distinct CLAWQL_HOME disks when CLAWQL_STATE_HOME matches", async () => {
    await withHome(async (homeA) => {
      const homeB = await mkdtemp(join(tmpdir(), "clawql-state-home-shared-b-"));
      const prevHome = process.env.CLAWQL_HOME;
      const prevKey = process.env.CLAWQL_STATE_HOME;
      process.env.CLAWQL_STATE_HOME = "shared-two-server-cluster";
      try {
        const pathA = join(homeA, "orgs", "org-shared", "Dashboard", "data-policy.json");
        const pathB = join(homeB, "orgs", "org-shared", "Dashboard", "data-policy.json");
        await writeJsonObjectFileAtomic(pathA, { documents: "local_only", version: 1 });
        process.env.CLAWQL_HOME = homeB;
        expect(await readJsonObjectFile(pathB)).toEqual({ documents: "local_only", version: 1 });
        await writeJsonObjectFileAtomic(pathB, { documents: "selected_providers", version: 1 });
        process.env.CLAWQL_HOME = homeA;
        expect(await readJsonObjectFile(pathA)).toEqual({
          documents: "selected_providers",
          version: 1,
        });
      } finally {
        if (prevHome === undefined) delete process.env.CLAWQL_HOME;
        else process.env.CLAWQL_HOME = prevHome;
        if (prevKey === undefined) delete process.env.CLAWQL_STATE_HOME;
        else process.env.CLAWQL_STATE_HOME = prevKey;
      }
    });
  });

  it("writes encrypted control result on Server A, stores ciphertext only, Server B reads+decrypts, second read returns null", async () => {
    await withHome(async (homeA) => {
      const homeB = await mkdtemp(join(tmpdir(), "clawql-state-ctrl-b-"));
      const prevHome = process.env.CLAWQL_HOME;
      const prevStateHome = process.env.CLAWQL_STATE_HOME;
      const prevKey = process.env.CLAWQL_CONNECTION_SECRETS_KEY;
      process.env.CLAWQL_STATE_HOME = "shared-control-results-cluster";
      process.env.CLAWQL_CONNECTION_SECRETS_KEY = "c".repeat(64);
      const orgId = "org-ctrl";
      const requestId = "ctrl_0123456789abcdef";
      const plaintextFileContent = "SECRET_WORKSPACE_FILE_CONTENT_TWO_SERVER_9911";
      const aad = { orgId, accountId: `agent-chat-control-result:${requestId}` };
      try {
        const pathA = join(
          homeA,
          "orgs",
          orgId,
          "Dashboard",
          "agent-chat-control-results",
          `${requestId}.json`
        );
        const pathB = join(
          homeB,
          "orgs",
          orgId,
          "Dashboard",
          "agent-chat-control-results",
          `${requestId}.json`
        );
        const encrypted = encryptConnectionSecret(
          JSON.stringify({
            ok: true,
            error: null,
            payloadJson: JSON.stringify({ path: "src/app.ts", content: plaintextFileContent }),
          }),
          process.env,
          aad
        );
        await writeJsonObjectFileAtomic(pathA, {
          version: 1,
          kind: "agent-chat-control-result",
          requestId,
          runnerId: "rnr_0123456789abcdef",
          at: new Date().toISOString(),
          encryptedResult: encrypted,
        });

        // Postgres must contain ciphertext only — never plaintext file content.
        const rawRows = await queryStateAsRoleForTests({
          role: "tenant",
          orgId,
          sql: `SELECT path, body FROM clawql_state WHERE path = $1`,
          params: [`orgs/${orgId}/Dashboard/agent-chat-control-results/${requestId}.json`],
        });
        expect(rawRows.rows).toHaveLength(1);
        const rawJson = JSON.stringify(rawRows.rows[0]);
        expect(rawJson).toContain("clawql-conn-v1:");
        expect(rawJson).not.toContain(plaintextFileContent);

        // Server B on a completely separate disk reads, decrypts, and deletes the row.
        process.env.CLAWQL_HOME = homeB;
        const consumed = await takeJsonObjectFile(pathB);
        expect(consumed).not.toBeNull();
        expect(typeof consumed?.encryptedResult).toBe("string");
        const decrypted = JSON.parse(
          decryptConnectionSecret(consumed!.encryptedResult as string, process.env, aad)
        ) as { ok: boolean; payloadJson: string };
        expect(decrypted.ok).toBe(true);
        expect(decrypted.payloadJson).toContain(plaintextFileContent);

        // Second read returns null (deleted once read).
        expect(await takeJsonObjectFile(pathB)).toBeNull();
        expect(await readJsonObjectFile(pathB)).toBeNull();
        expect(await deleteJsonObjectFile(pathB)).toBe(false);

        const afterRows = await queryStateAsRoleForTests({
          role: "tenant",
          orgId,
          sql: `SELECT path FROM clawql_state WHERE path = $1`,
          params: [`orgs/${orgId}/Dashboard/agent-chat-control-results/${requestId}.json`],
        });
        expect(afterRows.rows).toHaveLength(0);

        // Unread results older than 5 minutes are deleted by prefix sweep, while fresh ones stay.
        process.env.CLAWQL_HOME = homeA;
        const expiredId = "ctrl_expired01234567";
        const freshId = "ctrl_fresh0123456789";
        const now = new Date("2026-12-26T16:10:00.000Z");
        await writeJsonObjectFileAtomic(
          join(
            homeA,
            "orgs",
            orgId,
            "Dashboard",
            "agent-chat-control-results",
            `${expiredId}.json`
          ),
          {
            version: 1,
            kind: "agent-chat-control-result",
            requestId: expiredId,
            runnerId: "rnr_0123456789abcdef",
            at: "2026-12-26T16:00:00.000Z",
            expiresAt: "2026-12-26T16:05:00.000Z",
            encryptedResult: encrypted,
          }
        );
        await writeJsonObjectFileAtomic(
          join(homeA, "orgs", orgId, "Dashboard", "agent-chat-control-results", `${freshId}.json`),
          {
            version: 1,
            kind: "agent-chat-control-result",
            requestId: freshId,
            runnerId: "rnr_0123456789abcdef",
            at: "2026-12-26T16:09:00.000Z",
            expiresAt: "2026-12-26T16:14:00.000Z",
            encryptedResult: encrypted,
          }
        );
        const deleted = await deleteExpiredPostgresJsonObjectsByPrefix({
          orgId,
          pathPrefix: `orgs/${orgId}/Dashboard/agent-chat-control-results/`,
          nowIso: now.toISOString(),
        });
        expect(deleted).toBe(1);
        expect(
          await readJsonObjectFile(
            join(
              homeA,
              "orgs",
              orgId,
              "Dashboard",
              "agent-chat-control-results",
              `${expiredId}.json`
            )
          )
        ).toBeNull();
        expect(
          await readJsonObjectFile(
            join(homeA, "orgs", orgId, "Dashboard", "agent-chat-control-results", `${freshId}.json`)
          )
        ).not.toBeNull();

        // Cross-org prefix+expiry sweep deletes expired control-result rows across orgs + host
        // without calling listPostgresJsonStatePaths and without touching non-expired or other stores.
        const orgB = "org-ctrl-b";
        await writeJsonObjectFileAtomic(
          join(homeA, "orgs", orgId, "Dashboard", "agent-chat-control-results", "ctrl_exp_a.json"),
          {
            version: 1,
            kind: "agent-chat-control-result",
            requestId: "ctrl_exp_a",
            runnerId: "rnr_0123456789abcdef",
            at: "2026-12-26T16:00:00.000Z",
            expiresAt: "2026-12-26T16:05:00.000Z",
            encryptedResult: encrypted,
          }
        );
        await writeJsonObjectFileAtomic(
          join(homeA, "orgs", orgB, "Dashboard", "agent-chat-control-results", "ctrl_exp_b.json"),
          {
            version: 1,
            kind: "agent-chat-control-result",
            requestId: "ctrl_exp_b",
            runnerId: "rnr_0123456789abcdef",
            at: "2026-12-26T16:00:00.000Z",
            expiresAt: "2026-12-26T16:05:00.000Z",
            encryptedResult: encrypted,
          }
        );
        await writeJsonObjectFileAtomic(
          join(homeA, "Dashboard", "agent-chat-control-results", "ctrl_exp_host.json"),
          {
            version: 1,
            kind: "agent-chat-control-result",
            requestId: "ctrl_exp_host",
            runnerId: "rnr_0123456789abcdef",
            at: "2026-12-26T16:00:00.000Z",
            expiresAt: "2026-12-26T16:05:00.000Z",
            encryptedResult: encrypted,
          }
        );
        await writeJsonObjectFileAtomic(
          join(homeA, "orgs", orgB, "Dashboard", "agent-chat-control-results", "ctrl_fresh_b.json"),
          {
            version: 1,
            kind: "agent-chat-control-result",
            requestId: "ctrl_fresh_b",
            runnerId: "rnr_0123456789abcdef",
            at: "2026-12-26T16:09:00.000Z",
            expiresAt: "2026-12-26T16:14:00.000Z",
            encryptedResult: encrypted,
          }
        );
        // Other store rows that happen to carry an expired `expiresAt` must NEVER be deleted.
        await writeJsonObjectFileAtomic(join(homeA, "orgs", orgId, "Dashboard", "settings.json"), {
          keep: true,
          expiresAt: "2026-12-26T16:01:00.000Z",
        });

        resetListPostgresJsonStatePathsCallCountForTests();
        const sweptCount = await deleteExpiredControlResultRows({
          nowIso: now.toISOString(),
        });
        expect(sweptCount).toBe(3);
        expect(listPostgresJsonStatePathsCallCountForTests()).toBe(0);

        expect(
          await readJsonObjectFile(
            join(homeA, "orgs", orgId, "Dashboard", "agent-chat-control-results", "ctrl_exp_a.json")
          )
        ).toBeNull();
        expect(
          await readJsonObjectFile(
            join(homeA, "orgs", orgB, "Dashboard", "agent-chat-control-results", "ctrl_exp_b.json")
          )
        ).toBeNull();
        expect(
          await readJsonObjectFile(
            join(homeA, "Dashboard", "agent-chat-control-results", "ctrl_exp_host.json")
          )
        ).toBeNull();
        expect(
          await readJsonObjectFile(
            join(homeA, "orgs", orgId, "Dashboard", "agent-chat-control-results", `${freshId}.json`)
          )
        ).not.toBeNull();
        expect(
          await readJsonObjectFile(
            join(
              homeA,
              "orgs",
              orgB,
              "Dashboard",
              "agent-chat-control-results",
              "ctrl_fresh_b.json"
            )
          )
        ).not.toBeNull();
        expect(
          await readJsonObjectFile(join(homeA, "orgs", orgId, "Dashboard", "settings.json"))
        ).toEqual({
          keep: true,
          expiresAt: "2026-12-26T16:01:00.000Z",
        });

        // Tenant app login cannot call clawql_delete_expired_control_results directly.
        await expect(
          queryStateAsRoleForTests({
            role: "tenant",
            orgId,
            sql: `SELECT clawql_delete_expired_control_results($1, $2)`,
            params: [process.env.CLAWQL_STATE_HOME, now.toISOString()],
          })
        ).rejects.toMatchObject({
          reason: expect.stringMatching(/permission denied/i),
        });
      } finally {
        if (prevHome === undefined) delete process.env.CLAWQL_HOME;
        else process.env.CLAWQL_HOME = prevHome;
        if (prevStateHome === undefined) delete process.env.CLAWQL_STATE_HOME;
        else process.env.CLAWQL_STATE_HOME = prevStateHome;
        if (prevKey === undefined) delete process.env.CLAWQL_CONNECTION_SECRETS_KEY;
        else process.env.CLAWQL_CONNECTION_SECRETS_KEY = prevKey;
      }
    });
  });

  it("enforces tenant RLS, append-only grants/triggers, and linear concurrent appends on clawql_audit_chain", async () => {
    await withHome(async () => {
      const env = { ...process.env, CLAWQL_STATE_HOME: "audit-chain-rls-cluster" };
      const sealEntry = (orgId: string, id: string, outcome: string) =>
        appendPostgresAuditChainRecord({
          orgId,
          recordId: id,
          env,
          seal: (prev) =>
            sealHashChainRecord(
              {
                id,
                orgId,
                time: "12:00:00",
                actor: "tester@example.com",
                action: "audit.test",
                outcome,
                tone: "ok",
                writtenAt: new Date().toISOString(),
              },
              prev.seq + 1,
              prev.hash
            ),
        });

      await Promise.all([
        ...Array.from({ length: 8 }, (_, i) => sealEntry("org-audit-a", `a_${i}`, `val-${i}`)),
        sealEntry("org-audit-b", "b_0", "other-tenant"),
      ]);

      // Idempotent retry returns the original sealed record without duplicating.
      const firstA = (await loadPostgresAuditChainRecords({ orgId: "org-audit-a", env }))[0]!;
      const retried = await appendPostgresAuditChainRecord({
        orgId: "org-audit-a",
        recordId: String(firstA.id),
        retry: true,
        env,
        seal: (prev) =>
          sealHashChainRecord(
            {
              id: String(firstA.id),
              orgId: "org-audit-a",
              time: "12:00:00",
              actor: "tester@example.com",
              action: "audit.test",
              outcome: "should-not-insert",
              tone: "ok",
              writtenAt: new Date().toISOString(),
            },
            prev.seq + 1,
            prev.hash
          ),
      });
      expect(retried.seq).toBe(firstA.seq);
      expect(retried.hash).toBe(firstA.hash);

      const chainA = await loadPostgresAuditChainRecords({ orgId: "org-audit-a", env });
      expect(chainA).toHaveLength(8);
      const verifiedA = verifyHashChain(
        chainA as unknown as ReadonlyArray<
          Record<string, unknown> & { seq: number; prev_hash: string; hash: string }
        >,
        { requireGenesis: true }
      );
      expect(verifiedA.ok).toBe(true);
      const tipA = await readPostgresAuditChainTip({ orgId: "org-audit-a", env });
      expect(tipA.seq).toBe(8);
      expect(tipA.hash).toBe(verifiedA.head_hash);

      // Tenant RLS: org-audit-a cannot read org-audit-b rows; login without org sees none.
      const rowsForA = await queryStateAsRoleForTests({
        role: "tenant",
        orgId: "org-audit-a",
        sql: "SELECT org_id, seq FROM clawql_audit_chain ORDER BY seq",
        env,
      });
      expect(rowsForA.rows).toHaveLength(8);
      expect(rowsForA.rows.every((r) => (r as { org_id: string }).org_id === "org-audit-a")).toBe(
        true
      );
      const rowsNoOrg = await queryStateAsRoleForTests({
        role: "login",
        sql: "SELECT org_id FROM clawql_audit_chain",
        env,
      });
      expect(rowsNoOrg.rows).toEqual([]);

      // Least-privilege: tenant role cannot UPDATE or DELETE rows.
      await expect(
        queryStateAsRoleForTests({
          role: "tenant",
          orgId: "org-audit-a",
          sql: "UPDATE clawql_audit_chain SET hash = 'tampered' WHERE seq = 1",
          env,
        })
      ).rejects.toMatchObject({ reason: expect.stringMatching(/permission denied/i) });
      await expect(
        queryStateAsRoleForTests({
          role: "tenant",
          orgId: "org-audit-a",
          sql: "DELETE FROM clawql_audit_chain WHERE seq = 1",
          env,
        })
      ).rejects.toMatchObject({ reason: expect.stringMatching(/permission denied/i) });

      // Append-only triggers block UPDATE and DELETE even for the table owner (admin).
      const adminUrl = process.env.CLAWQL_STATE_DATABASE_ADMIN_URL?.trim();
      expect(adminUrl).toBeTruthy();
      const { Client } = await import("pg");
      const admin = new Client({ connectionString: adminUrl });
      await admin.connect();
      try {
        await expect(
          admin.query(
            "UPDATE clawql_audit_chain SET hash = 'tampered' WHERE org_id = 'org-audit-a'"
          )
        ).rejects.toThrow(/append-only/i);
        await expect(
          admin.query("DELETE FROM clawql_audit_chain WHERE org_id = 'org-audit-a'")
        ).rejects.toThrow(/append-only/i);
      } finally {
        await admin.end();
      }
    });
  });

  it("shares monotonic connection-secrets generation across distinct disks with zero secrets in Postgres", async () => {
    await withHome(async (homeA) => {
      const homeB = await mkdtemp(join(tmpdir(), "clawql-gen-home-b-"));
      const clusterKey = "shared-conn-gen-cluster";
      const envA = { ...process.env, CLAWQL_HOME: homeA, CLAWQL_STATE_HOME: clusterKey };
      const envB = { ...process.env, CLAWQL_HOME: homeB, CLAWQL_STATE_HOME: clusterKey };
      const orgHomeA = join(homeA, "orgs", "org-gen");
      const orgHomeB = join(homeB, "orgs", "org-gen");

      expect(await readConnectionSecretsGeneration({ orgHome: orgHomeB, env: envB })).toBe(0);
      const first = await bumpConnectionSecretsGenerationState({ orgHome: orgHomeA, env: envA });
      expect(first.generation).toBe(1);
      expect(await readConnectionSecretsGeneration({ orgHome: orgHomeB, env: envB })).toBe(1);

      const second = await bumpConnectionSecretsGenerationState({ orgHome: orgHomeB, env: envB });
      expect(second.generation).toBe(2);
      expect(await readConnectionSecretsGeneration({ orgHome: orgHomeA, env: envA })).toBe(2);

      const raw = await queryStateAsRoleForTests({
        role: "tenant",
        orgId: "org-gen",
        sql: "SELECT path, body FROM clawql_state WHERE home = $1 AND path = $2",
        params: [clusterKey, "orgs/org-gen/Connections/secrets-generation.json"],
        env: envA,
      });
      expect(raw.rows).toHaveLength(1);
      const body = (raw.rows[0] as { body: Record<string, unknown> }).body;
      expect(Object.keys(body).sort()).toEqual(["generation", "updatedAt", "version"]);
      expect(body.version).toBe(1);
      expect(body.generation).toBe(2);
    });
  });

  it("enforces atomic per-key increments, window resets, expiry pruning, and system-only RLS on clawql_rate_limits", async () => {
    await withHome(async () => {
      const env = { ...process.env, CLAWQL_STATE_HOME: "rate-limit-rls-cluster" };
      const t0 = 1_760_000_000_000;

      // 8 concurrent hits against limit=3 -> strictly counts 1..8, exactly 3 allowed and 5 denied.
      const results = await Promise.all(
        Array.from({ length: 8 }, () =>
          consumePostgresRateLimit({
            scope: "console:org-export:user",
            bucketKey: "user-race",
            windowMs: 60_000,
            limit: 3,
            nowMs: t0,
            env,
          })
        )
      );
      expect(results.map((r) => r.count).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
      expect(results.filter((r) => r.allowed)).toHaveLength(3);
      expect(results.filter((r) => !r.allowed)).toHaveLength(5);

      // Independent bucket keys do not collide.
      const other = await consumePostgresRateLimit({
        scope: "console:org-export:user",
        bucketKey: "user-other",
        windowMs: 60_000,
        limit: 3,
        nowMs: t0,
        env,
      });
      expect(other).toMatchObject({ allowed: true, count: 1, windowStartMs: t0 });

      // Window expiry resets count atomically to 1.
      const reset = await consumePostgresRateLimit({
        scope: "console:org-export:user",
        bucketKey: "user-race",
        windowMs: 60_000,
        limit: 3,
        nowMs: t0 + 60_000,
        env,
      });
      expect(reset).toMatchObject({ allowed: true, count: 1, windowStartMs: t0 + 60_000 });

      // Expired rows are pruned cleanly.
      const pruned = await pruneExpiredPostgresRateLimits({ nowMs: t0 + 120_000, env });
      expect(pruned).toBe(2);

      // Least-privilege: tenant role cannot read or write clawql_rate_limits.
      await expect(
        queryStateAsRoleForTests({
          role: "tenant",
          orgId: "org-a",
          sql: "SELECT * FROM clawql_rate_limits",
          env,
        })
      ).rejects.toMatchObject({ reason: expect.stringMatching(/permission denied/i) });

      // Keyed HMAC bucket keys store zero plaintext email or IP in clawql_rate_limits.
      const hmacEnv = {
        ...env,
        CLAWQL_RATE_LIMIT_HMAC_SECRET: "pg-test-hmac-secret-0123456789abcdef",
      };
      const rawEmail = "secret.alice@company.example";
      const rawIp = "198.51.100.77";
      const hashedKeys = [
        {
          scope: "auth:pw-fail:pair",
          key: hashRateLimitBucketKey(`pair:${rawEmail}|${rawIp}`, hmacEnv),
        },
        { scope: "auth:pw-fail:email", key: hashRateLimitBucketKey(`email:${rawEmail}`, hmacEnv) },
        { scope: "auth:pw-fail:ip", key: hashRateLimitBucketKey(`ip:${rawIp}`, hmacEnv) },
        { scope: "console:auth-login:ip", key: hashRateLimitBucketKey(`ip:${rawIp}`, hmacEnv) },
        {
          scope: "console:auth-magic:user",
          key: hashRateLimitBucketKey(`email:${rawEmail}`, hmacEnv),
        },
        {
          scope: "console:auth-reset:user",
          key: hashRateLimitBucketKey(`email:${rawEmail}`, hmacEnv),
        },
      ];
      for (const item of hashedKeys) {
        await consumePostgresRateLimit({
          scope: item.scope,
          bucketKey: item.key,
          windowMs: 15 * 60_000,
          limit: 5,
          nowMs: t0 + 200_000,
          env: hmacEnv,
        });
      }
      const storedResult = await queryStateAsRoleForTests({
        role: "system",
        sql: "SELECT scope, bucket_key FROM clawql_rate_limits WHERE home = $1",
        params: ["rate-limit-rls-cluster"],
        env: hmacEnv,
      });
      const storedRows = storedResult.rows as Array<{ scope: string; bucket_key: string }>;
      expect(storedRows.length).toBe(hashedKeys.length);
      for (const row of storedRows) {
        expect(row.bucket_key).toMatch(/^hmac_v1:[0-9a-f]{64}$/);
        expect(row.bucket_key).not.toContain(rawEmail);
        expect(row.bucket_key).not.toContain(rawIp);
      }
    });
  });

  it("listPostgresJsonObjectsByPrefix and deletePostgresJsonObjectsByPrefix batch read and delete under tenant RLS", async () => {
    await withHome(async (home) => {
      const env = process.env;
      const orgA = "org-prefix-a";
      const orgB = "org-prefix-b";
      for (let seq = 1; seq <= 6; seq += 1) {
        await writeJsonObjectFileAtomic(
          join(
            home,
            "orgs",
            orgA,
            "Dashboard",
            "agent-chat-terminal-chunks",
            "acs_batch",
            `pty_1_${seq}.json`
          ),
          { seq, kind: "agent-chat-terminal-chunk", data: `chunk-${seq}` },
          { env }
        );
      }
      // Sibling session in same org and same session id in another org must not leak or be deleted.
      await writeJsonObjectFileAtomic(
        join(
          home,
          "orgs",
          orgA,
          "Dashboard",
          "agent-chat-terminal-chunks",
          "acs_other",
          "pty_1_1.json"
        ),
        { seq: 1, kind: "agent-chat-terminal-chunk", data: "other-session" },
        { env }
      );
      await writeJsonObjectFileAtomic(
        join(
          home,
          "orgs",
          orgB,
          "Dashboard",
          "agent-chat-terminal-chunks",
          "acs_batch",
          "pty_1_1.json"
        ),
        { seq: 1, kind: "agent-chat-terminal-chunk", data: "other-org" },
        { env }
      );

      resetListPostgresJsonObjectsByPrefixCallCountForTests();
      const rows = await listPostgresJsonObjectsByPrefix({
        orgId: orgA,
        pathPrefix: `orgs/${orgA}/Dashboard/agent-chat-terminal-chunks/acs_batch/pty_1_`,
        env,
      });
      expect(listPostgresJsonObjectsByPrefixCallCountForTests()).toBe(1);
      expect(rows).toHaveLength(6);
      expect(rows.map((row) => row.body.seq).sort((a, b) => Number(a) - Number(b))).toEqual([
        1, 2, 3, 4, 5, 6,
      ]);

      // Tenant RLS prevents orgB from seeing orgA's prefix.
      const crossOrgRows = await listPostgresJsonObjectsByPrefix({
        orgId: orgB,
        pathPrefix: `orgs/${orgA}/Dashboard/agent-chat-terminal-chunks/acs_batch/`,
        env,
      });
      expect(crossOrgRows).toEqual([]);

      // Batch prefix delete removes all 6 chunks for orgA/acs_batch without touching sibling session or orgB.
      const deleted = await deletePostgresJsonObjectsByPrefix({
        orgId: orgA,
        pathPrefix: `orgs/${orgA}/Dashboard/agent-chat-terminal-chunks/acs_batch/`,
        env,
      });
      expect(deleted).toBe(6);

      const remainingA = await listPostgresJsonObjectsByPrefix({
        orgId: orgA,
        pathPrefix: `orgs/${orgA}/Dashboard/agent-chat-terminal-chunks/acs_batch/`,
        env,
      });
      expect(remainingA).toEqual([]);
      const siblingA = await listPostgresJsonObjectsByPrefix({
        orgId: orgA,
        pathPrefix: `orgs/${orgA}/Dashboard/agent-chat-terminal-chunks/acs_other/`,
        env,
      });
      expect(siblingA).toHaveLength(1);
      const untouchedB = await listPostgresJsonObjectsByPrefix({
        orgId: orgB,
        pathPrefix: `orgs/${orgB}/Dashboard/agent-chat-terminal-chunks/acs_batch/`,
        env,
      });
      expect(untouchedB).toHaveLength(1);
    });
  });

  it("listPostgresJsonObjectsByPaths fetches ONLY the requested exact paths in one tenant-RLS query", async () => {
    await withHome(async (home) => {
      const env = process.env;
      const orgA = "org-paths-a";
      const orgB = "org-paths-b";
      for (let seq = 1; seq <= 12; seq += 1) {
        await writeJsonObjectFileAtomic(
          join(
            home,
            "orgs",
            orgA,
            "Dashboard",
            "agent-chat-terminal-chunks",
            "acs_exact",
            `pty_1_${seq}.json`
          ),
          { seq, kind: "agent-chat-terminal-chunk", data: `chunk-${seq}` },
          { env }
        );
      }
      await writeJsonObjectFileAtomic(
        join(
          home,
          "orgs",
          orgB,
          "Dashboard",
          "agent-chat-terminal-chunks",
          "acs_exact",
          "pty_1_12.json"
        ),
        { seq: 12, kind: "agent-chat-terminal-chunk", data: "org-b-chunk" },
        { env }
      );

      resetListPostgresJsonObjectsByPathsStatsForTests();
      const targetPath = `orgs/${orgA}/Dashboard/agent-chat-terminal-chunks/acs_exact/pty_1_12.json`;
      const rows = await listPostgresJsonObjectsByPaths({
        orgId: orgA,
        paths: [targetPath],
        env,
      });
      expect(listPostgresJsonObjectsByPathsCallCountForTests()).toBe(1);
      expect(listPostgresJsonObjectsByPathsRowCountForTests()).toBe(1);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.body).toMatchObject({ seq: 12, data: "chunk-12" });

      // Empty path list executes 0 queries.
      resetListPostgresJsonObjectsByPathsStatsForTests();
      expect(await listPostgresJsonObjectsByPaths({ orgId: orgA, paths: [], env })).toEqual([]);
      expect(listPostgresJsonObjectsByPathsCallCountForTests()).toBe(0);

      // Tenant RLS prevents orgB from fetching orgA's exact path.
      const crossOrg = await listPostgresJsonObjectsByPaths({
        orgId: orgB,
        paths: [targetPath],
        env,
      });
      expect(crossOrg).toEqual([]);
    });
  });

  it("hasActivePostgresDocumentJobForHash checks waiting/reading jobs, honors lease-guarded exclusions, and enforces tenant RLS", async () => {
    await withHome(async () => {
      const env = process.env;
      const orgA = "org-doc-hash-a";
      const orgB = "org-doc-hash-b";
      const hash = "a".repeat(64);
      const nowIso = new Date().toISOString();
      const leaseIso = new Date(Date.now() + 60_000).toISOString();

      await upsertPostgresDocumentJob({
        orgId: orgA,
        env,
        row: {
          jobId: "job_reading_1",
          uploaderUserId: "u1",
          status: "reading",
          leaseOwner: "server-2",
          leaseExpiresAt: leaseIso,
          startedAt: nowIso,
          createdAt: nowIso,
          updatedAt: nowIso,
          payload: { id: "job_reading_1", orgId: orgA, status: "reading", sha256: hash },
        },
      });

      // Active reading job matches in orgA, isolated from orgB by RLS.
      expect(await hasActivePostgresDocumentJobForHash({ orgId: orgA, sha256: hash, env })).toBe(
        true
      );
      expect(await hasActivePostgresDocumentJobForHash({ orgId: orgB, sha256: hash, env })).toBe(
        false
      );

      // Lease-guarded exclusion: stale server-1 does NOT exclude server-2's active lease!
      expect(
        await hasActivePostgresDocumentJobForHash({
          orgId: orgA,
          sha256: hash,
          excludeJobId: "job_reading_1",
          excludeOnlyIfLeaseOwner: "server-1",
          env,
        })
      ).toBe(true);

      // Matching lease owner excludes only that job when no other active job shares the hash.
      expect(
        await hasActivePostgresDocumentJobForHash({
          orgId: orgA,
          sha256: hash,
          excludeJobId: "job_reading_1",
          excludeOnlyIfLeaseOwner: "server-2",
          env,
        })
      ).toBe(false);

      // A second waiting job with the same hash still keeps the guard true even when job_reading_1 is excluded.
      await upsertPostgresDocumentJob({
        orgId: orgA,
        env,
        row: {
          jobId: "job_waiting_2",
          uploaderUserId: "u2",
          status: "waiting",
          leaseOwner: null,
          leaseExpiresAt: null,
          startedAt: null,
          createdAt: nowIso,
          updatedAt: nowIso,
          payload: { id: "job_waiting_2", orgId: orgA, status: "waiting", sha256: hash },
        },
      });
      expect(
        await hasActivePostgresDocumentJobForHash({
          orgId: orgA,
          sha256: hash,
          excludeJobId: "job_reading_1",
          excludeOnlyIfLeaseOwner: "server-2",
          env,
        })
      ).toBe(true);

      // Once both jobs reach terminal states, the guard returns false.
      for (const [jobId, status] of [
        ["job_reading_1", "ready"],
        ["job_waiting_2", "cancelled"],
      ] as const) {
        await upsertPostgresDocumentJob({
          orgId: orgA,
          env,
          row: {
            jobId,
            uploaderUserId: "u1",
            status,
            leaseOwner: null,
            leaseExpiresAt: null,
            startedAt: nowIso,
            createdAt: nowIso,
            updatedAt: nowIso,
            payload: { id: jobId, orgId: orgA, status, sha256: hash },
          },
        });
      }
      expect(await hasActivePostgresDocumentJobForHash({ orgId: orgA, sha256: hash, env })).toBe(
        false
      );
    });
  });
});
