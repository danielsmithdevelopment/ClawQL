/**
 * Postgres JSON state helper. Skips unless CLAWQL_STATE_DATABASE_URL is set
 * (CI job provides it).
 */
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  readJsonObjectFile,
  updateJsonObject,
  writeJsonObjectFileAtomic,
} from "./atomic-json-file.js";
import {
  queryStateAsRoleForTests,
  resetStatePostgresPoolForTests,
  stateDatabaseUrl,
  truncateStateTableForTests,
} from "./postgres-json-state.js";
import { hashJsonObject, migrateJsonStateFromFiles } from "./state-migrate.js";

const dbUrl = stateDatabaseUrl();
const workerPath = fileURLToPath(new URL("./state-update-worker.ts", import.meta.url));

async function withHome<T>(fn: (home: string) => Promise<T>): Promise<T> {
  const home = await mkdtemp(join(tmpdir(), "clawql-state-home-"));
  const prevHome = process.env.CLAWQL_HOME;
  const prevUrl = process.env.CLAWQL_STATE_DATABASE_URL;
  process.env.CLAWQL_HOME = home;
  process.env.CLAWQL_STATE_DATABASE_URL = dbUrl!;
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
  }
}

function runWorker(path: string, times: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", workerPath, path, String(times)], {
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
  afterEach(async () => {
    await resetStatePostgresPoolForTests();
  });

  it("round-trips an object as a row and returns null when the row is missing", async () => {
    await withHome(async (home) => {
      const path = join(home, "orgs", "org-a", "store.json");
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
      await writeJsonObjectFileAtomic(join(home, "orgs", "org-a", "store.json"), { org: "a" });
      await writeJsonObjectFileAtomic(join(home, "orgs", "org-b", "store.json"), { org: "b" });
      const asA = await queryStateAsRoleForTests({
        role: "tenant",
        orgId: "org-a",
        sql: "SELECT org_id, body FROM clawql_state",
      });
      expect(asA.rows).toHaveLength(1);
      expect((asA.rows[0] as { org_id: string }).org_id).toBe("org-a");
    });
  });

  it("a query made for an org never returns a row with no org", async () => {
    await withHome(async (home) => {
      await writeJsonObjectFileAtomic(join(home, "Auth", "identities.json"), { users: [] });
      await writeJsonObjectFileAtomic(join(home, "orgs", "org-a", "store.json"), { org: "a" });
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
      const path = join(home, "orgs", "org-a", "store.json");
      await writeJsonObjectFileAtomic(path, { ok: true });
      await resetStatePostgresPoolForTests();
      process.env.CLAWQL_STATE_DATABASE_URL = "postgres://clawql:clawql@127.0.0.1:1/clawql_state";
      await expect(readJsonObjectFile(path)).rejects.toThrow(/state database unavailable/);
    });
  });

  it("two processes making 1,000 changes to one store lose none", async () => {
    await withHome(async (home) => {
      const path = join(home, "orgs", "org-a", "counter.json");
      await updateJsonObject(path, () => ({ n: 0 }));
      await Promise.all([runWorker(path, 500), runWorker(path, 500)]);
      expect(await readJsonObjectFile(path)).toEqual({ n: 1000 });
    });
  }, 60_000);

  it("migration dry run reports count and hash without writing rows", async () => {
    await withHome(async (home) => {
      const path = join(home, "orgs", "org-a", "store.json");
      await mkdir(join(home, "orgs", "org-a"), { recursive: true });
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
      expect(await readJsonObjectFile(secret)).toBeNull();
    });
  });
});
