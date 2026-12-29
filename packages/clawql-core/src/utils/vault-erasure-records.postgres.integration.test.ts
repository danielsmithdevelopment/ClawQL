/**
 * Deletion records with Postgres state, and what a second `state migrate` does.
 * Skips unless CLAWQL_STATE_DATABASE_URL is set.
 */
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { readJsonObjectFile, updateJsonObject } from "./atomic-json-file.js";
import {
  acquireStatePostgresTestLock,
  deletePostgresJsonObject,
  queryStateAsRoleForTests,
  releaseStatePostgresTestLock,
  resetStatePostgresPoolForTests,
  stateDatabaseUrl,
  truncateStateTableForTests,
} from "./postgres-json-state.js";
import { migrateJsonStateFromFiles } from "./state-migrate.js";
import {
  appendErasureDenyRecordEffect,
  appendErasureTombstoneRecordEffect,
  clearErasureTombstoneRecordEffect,
  readAllOrgErasureDenyHashesEffect,
  readErasureDenyRecordsEffect,
  readErasureTombstoneRecordsEffect,
} from "./vault-erasure-records.js";

const dbUrl = stateDatabaseUrl();
const systemDbUrl =
  process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL ??
  "postgres://clawql_state_system_login:clawql_state_system_login@127.0.0.1:5432/clawql_state";
const worker = fileURLToPath(new URL("./vault-erasure-records-worker.ts", import.meta.url));
const at = "2026-01-01T00:00:00.000Z";

describe.skipIf(!dbUrl)("vault deletion records on Postgres", () => {
  const dirs: string[] = [];
  let home = "";
  let vault = "";
  let env: NodeJS.ProcessEnv = {};

  beforeAll(() => acquireStatePostgresTestLock(), 90_000);
  afterAll(() => releaseStatePostgresTestLock());

  const makeHome = async () => {
    const dir = await mkdtemp(join(tmpdir(), "clawql-erasure-records-pg-"));
    dirs.push(dir);
    return dir;
  };

  beforeEach(async () => {
    await resetStatePostgresPoolForTests();
    await truncateStateTableForTests();
    home = await makeHome();
    vault = join(home, "orgs", "org-a");
    env = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_STATE_DATABASE_URL: dbUrl!,
      CLAWQL_STATE_SYSTEM_DATABASE_URL: systemDbUrl,
    };
    delete env.CLAWQL_STATE_HOME;
  });
  afterEach(async () => {
    await resetStatePostgresPoolForTests();
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  const save = async (path: string, body: unknown, mode = 0o600) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `${JSON.stringify(body, null, 2)}\n`, "utf8");
    await chmod(path, mode);
  };
  const modeOf = async (path: string) => (await stat(path)).mode & 0o777;
  const tombstonesFile = (root = vault) => join(root, ".clawql", "erasure-tombstones.json");
  const tombstoneBody = (...paths: string[]) => ({
    version: 1,
    entries: paths.map((path) => ({ path, erasedAt: at })),
  });
  const erasedPaths = async (root = vault, from = env) =>
    (await Effect.runPromise(readErasureTombstoneRecordsEffect(root, from))).entries.map(
      (entry) => entry.path
    );

  it("loses no record when two processes delete in one company at once", async () => {
    const run = (name: string) =>
      new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, ["--import", "tsx", worker, vault, name, "100"], {
          env,
          stdio: ["ignore", "ignore", "inherit"],
        });
        child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`exit ${code}`))));
      });
    await Promise.all([run("a"), run("b")]);

    expect(new Set(await erasedPaths()).size).toBe(200);
    const denied = await Effect.runPromise(readErasureDenyRecordsEffect(vault, env));
    expect(new Set(denied.entries.map((entry) => entry.contentHash)).size).toBe(200);
    await expect(stat(tombstonesFile())).rejects.toMatchObject({ code: "ENOENT" });
  }, 120_000);

  it("keeps one company's records away from another", async () => {
    await Effect.runPromise(
      appendErasureDenyRecordEffect(vault, { contentHash: "hash-a", pathId: "p" }, env)
    );
    const seen = await queryStateAsRoleForTests({
      role: "tenant",
      orgId: "org-b",
      env,
      sql: "SELECT path FROM clawql_state WHERE path LIKE '%erasure-deny.json'",
    });
    expect(seen.rows).toEqual([]);
    expect(await erasedPaths(join(home, "orgs", "org-b"))).toEqual([]);
  });

  it("takes in records from a leftover file once, so a cleared path stays cleared", async () => {
    await save(tombstonesFile(), tombstoneBody("Memory/old.md", "Memory/reused.md"), 0o444);
    expect(await erasedPaths()).toEqual(["Memory/old.md", "Memory/reused.md"]);

    await Effect.runPromise(clearErasureTombstoneRecordEffect(vault, "Memory/reused.md", env));
    expect(await erasedPaths()).toEqual(["Memory/old.md"]);

    // A server on the previous version still writes the file during a rolling deploy.
    await rm(tombstonesFile());
    await save(tombstonesFile(), tombstoneBody("Memory/old.md", "Memory/late.md"));
    expect(await erasedPaths()).toEqual(["Memory/old.md", "Memory/late.md"]);
  });

  it("takes in the leftover files of two servers with separate disks", async () => {
    const shared = { ...env, CLAWQL_STATE_HOME: "erasure-records-cluster" };
    const otherHome = await makeHome();
    const otherVault = join(otherHome, "orgs", "org-a");
    const other = { ...shared, CLAWQL_HOME: otherHome };
    await save(tombstonesFile(), tombstoneBody("Memory/on-a.md"));
    await save(tombstonesFile(otherVault), tombstoneBody("Memory/on-b.md"));

    expect(await erasedPaths(vault, shared)).toEqual(["Memory/on-a.md"]);
    expect(await erasedPaths(otherVault, other)).toEqual(["Memory/on-a.md", "Memory/on-b.md"]);
    await Effect.runPromise(clearErasureTombstoneRecordEffect(vault, "Memory/on-b.md", shared));
    expect(await erasedPaths(otherVault, other)).toEqual(["Memory/on-a.md"]);
  });

  it("fails when the database is down, and never answers from the file", async () => {
    await save(tombstonesFile(), tombstoneBody("Memory/old.md"));
    const down = {
      ...env,
      CLAWQL_STATE_DATABASE_URL: "postgres://clawql_state_app:x@127.0.0.1:1/clawql_state",
      CLAWQL_STATE_SYSTEM_DATABASE_URL:
        "postgres://clawql_state_system_login:x@127.0.0.1:1/clawql_state",
    };
    await expect(erasedPaths(vault, down)).rejects.toThrow(/state database unavailable/);
    await expect(Effect.runPromise(readAllOrgErasureDenyHashesEffect(down))).rejects.toThrow(
      /state database unavailable/
    );
    await expect(
      Effect.runPromise(appendErasureTombstoneRecordEffect(vault, { path: "Memory/x.md" }, down))
    ).rejects.toThrow(/state database unavailable/);
  });

  it("keeps files for a vault outside CLAWQL_HOME", async () => {
    const outside = await makeHome();
    await Effect.runPromise(
      appendErasureTombstoneRecordEffect(outside, { path: "Memory/x.md" }, env)
    );
    expect(await readFile(tombstonesFile(outside), "utf8")).toContain("Memory/x.md");
    expect(await erasedPaths(outside)).toEqual(["Memory/x.md"]);
  });

  it("finds every company's deny list, in rows and in files not yet taken in", async () => {
    await Effect.runPromise(
      appendErasureDenyRecordEffect(vault, { contentHash: "in-row", pathId: "p" }, env)
    );
    await save(join(home, "orgs", "org-b", ".clawql", "erasure-deny.json"), {
      version: 1,
      entries: [{ contentHash: "in-file", pathId: "p", erasedAt: at }],
    });
    const hashes = await Effect.runPromise(readAllOrgErasureDenyHashesEffect(env));
    expect([...hashes].sort()).toEqual(["in-file", "in-row"]);
  });

  describe("running state migrate again", () => {
    it("merges deletion records from both places and leaves the file writable", async () => {
      await save(tombstonesFile(), tombstoneBody("Memory/in-file.md"), 0o444);
      await updateJsonObject(tombstonesFile(), () => tombstoneBody("Memory/in-row.md"), env);

      const result = await migrateJsonStateFromFiles({ home, env });
      expect(result.repaired).toEqual([tombstonesFile()]);
      expect(await modeOf(tombstonesFile())).toBe(0o600);
      expect(await erasedPaths()).toEqual(["Memory/in-row.md", "Memory/in-file.md"]);

      await Effect.runPromise(clearErasureTombstoneRecordEffect(vault, "Memory/in-file.md", env));
      expect((await migrateJsonStateFromFiles({ home, env })).repaired).toEqual([]);
      expect(await erasedPaths()).toEqual(["Memory/in-row.md"]);
    });

    it("unlocks files that never should have moved, without touching their contents", async () => {
      const files = [
        join(home, "sync.json"),
        join(home, "network", "network.json"),
        join(home, "Payments", "audit.meta.json"),
        join(home, "orgs", "org-a", "sources", "crm", "openapi.json"),
      ];
      for (const file of files) await save(file, { from: "file" }, 0o444);

      const dry = await migrateJsonStateFromFiles({ home, env, dryRun: true });
      expect([...dry.repaired].sort()).toEqual([...files].sort());
      for (const file of files) expect(await modeOf(file)).toBe(0o444);

      const result = await migrateJsonStateFromFiles({ home, env });
      expect([...result.repaired].sort()).toEqual([...files].sort());
      for (const file of files) {
        expect(await modeOf(file)).toBe(0o600);
        expect(await readJsonObjectFile(file, env)).toEqual({ from: "file" });
        await updateJsonObject(file, () => ({ from: "a later write" }), env);
        expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ from: "a later write" });
      }
    });

    it("keeps rows that changed or were deleted after the first run", async () => {
      const changed = join(home, "Auth", "identities.json");
      const deleted = join(vault, "Dashboard", "settings.json");
      await save(changed, { version: 1, users: [] });
      await save(deleted, { timeZone: "UTC" });
      await migrateJsonStateFromFiles({ home, env });
      expect(await modeOf(changed)).toBe(0o444);

      const current = { version: 1, users: [{ userId: "usr_new" }] };
      await updateJsonObject(changed, () => current, env);
      await deletePostgresJsonObject(deleted, env);

      const again = await migrateJsonStateFromFiles({ home, env });
      expect(
        again.stores
          .filter((store) => store.alreadyMigrated)
          .map((store) => store.path)
          .sort()
      ).toEqual([changed, deleted].sort());
      expect(await readJsonObjectFile(changed, env)).toEqual(current);
      expect(await readJsonObjectFile(deleted, env)).toBeNull();
    });

    it("still refuses a writable file that disagrees with the database, after the repair", async () => {
      const conflict = join(home, "Auth", "identities.json");
      await save(conflict, { version: 1, users: [] });
      await updateJsonObject(conflict, () => ({ version: 1, users: [{ userId: "u" }] }), env);
      await save(tombstonesFile(), tombstoneBody("Memory/a.md"), 0o444);

      await expect(migrateJsonStateFromFiles({ home, env })).rejects.toThrow(/hash mismatch/);
      expect(await modeOf(tombstonesFile())).toBe(0o600);
    });

    it("copies read-only files again into a new, empty database", async () => {
      const file = join(home, "Auth", "identities.json");
      await save(file, { version: 1, users: [] }, 0o444);
      await migrateJsonStateFromFiles({ home, env });
      expect(await readJsonObjectFile(file, env)).toEqual({ version: 1, users: [] });
    });
  });
});
