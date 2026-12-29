/**
 * Company deletion records (`.clawql/erasure-deny.json` and
 * `.clawql/erasure-tombstones.json`) with Postgres state, through the real
 * `POST /api/managed/memory` route.
 *
 * Skips cleanly when `CLAWQL_STATE_DATABASE_URL` is unset.
 */
import { createHash } from "node:crypto";
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  acquireStatePostgresTestLock,
  deletePostgresJsonObject,
  migrateJsonStateFromFiles,
  queryStateAsRoleForTests,
  readJsonObjectFile,
  releaseStatePostgresTestLock,
  resetStatePostgresPoolForTests,
  stateDatabaseUrl,
  truncateStateTableForTests,
} from "clawql-core";
import { opaqueNoteIdForVaultPath } from "clawql-memory/visibility/admin-private";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  applyManagedEnv,
  ensureInternalWireMember,
  makeClawqlHome,
  mintAccessTokenJwt,
  provisionInternalWireOrg,
  startSupabaseStub,
  type SupabaseStub,
} from "@/test-utils/d6b-wire-harness";

const dbUrl = stateDatabaseUrl();
const systemDbUrl =
  process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL ??
  "postgres://clawql_state_system_login:clawql_state_system_login@127.0.0.1:5432/clawql_state";

const ORG = "org_erase_records";
const ADMIN = "usr_erase_admin";

type Entries = { entries: Array<{ path?: string; contentHash?: string; pathId?: string }> };

describe.skipIf(!dbUrl)("note deletion records on Postgres state", () => {
  let home = "";
  let oob = "";
  let token = "";
  let stub: SupabaseStub;
  let savedEnv: NodeJS.ProcessEnv;

  beforeAll(async () => {
    await acquireStatePostgresTestLock();
  }, 90_000);

  afterAll(async () => {
    await releaseStatePostgresTestLock();
  });

  beforeEach(async () => {
    savedEnv = { ...process.env };
    await resetStatePostgresPoolForTests();
    await truncateStateTableForTests();
    home = await makeClawqlHome("clawql-erase-records-");
    oob = await mkdtemp(join(tmpdir(), "clawql-erase-oob-"));
    stub = await startSupabaseStub();
    applyManagedEnv({
      home,
      stub,
      extra: {
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_ERASURE_TOMBSTONES_PATH: join(oob, "tombstones.json"),
        CLAWQL_MEMORY_DB: "0",
        CLAWQL_STATE_DATABASE_URL: undefined,
        CLAWQL_STATE_SYSTEM_DATABASE_URL: undefined,
      },
    });
    token = mintAccessTokenJwt({ sub: ADMIN, auth_time: Math.floor(Date.now() / 1000) });
    stub.users.set(token, {
      id: ADMIN,
      email: "admin@example.test",
      app_metadata: { org_id: ORG },
    });
    await provisionInternalWireOrg(ORG);
    await ensureInternalWireMember({
      orgId: ORG,
      userId: ADMIN,
      email: "admin@example.test",
      orgRole: "billing_admin",
    });
    await mkdir(join(home, "orgs", ORG, "Memory"), { recursive: true });
  });

  afterEach(async () => {
    await stub.close();
    await resetStatePostgresPoolForTests();
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
    await rm(home, { recursive: true, force: true });
    await rm(oob, { recursive: true, force: true });
  });

  const usePostgres = () => {
    process.env.CLAWQL_STATE_DATABASE_URL = dbUrl!;
    process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL = systemDbUrl;
  };
  const notePath = (name: string) => join(home, "orgs", ORG, "Memory", `${name}.md`);
  const writeNote = (name: string) =>
    writeFile(notePath(name), `# ${name}\n\nBody of ${name}.\n`, "utf8");
  const recordPath = (file: string) => join(home, "orgs", ORG, ".clawql", file);

  /** `erasure-deny.json` or `erasure-tombstones.json` as Postgres has it. */
  const readRecords = async (file: string) =>
    ((await readJsonObjectFile(recordPath(file))) as Entries | null)?.entries ?? [];
  const exists = (path: string) =>
    access(path).then(
      () => true,
      () => false
    );
  /** What `state migrate` did to these files before they moved to Postgres. */
  const lockLikeEarlierMigration = async () => {
    for (const file of ["erasure-deny.json", "erasure-tombstones.json"]) {
      await chmod(recordPath(file), 0o444);
    }
  };
  const damageRow = (file: string) =>
    queryStateAsRoleForTests({
      role: "tenant",
      orgId: ORG,
      sql: `INSERT INTO clawql_state (home, path, org_id, version, body)
            VALUES ($1, $2, $3, 1, '{"version": 1}'::jsonb)
            ON CONFLICT (home, path) DO UPDATE SET body = EXCLUDED.body`,
      params: [home, `orgs/${ORG}/.clawql/${file}`, ORG],
    });

  async function post(body: Record<string, unknown>) {
    const { POST } = await import("./route");
    const res = await POST(
      new Request("http://127.0.0.1:3040/api/managed/memory", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          host: "127.0.0.1:3040",
        },
        body: JSON.stringify(body),
      })
    );
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }
  const deleteNote = (name: string) =>
    post({
      action: "erase",
      subject: `Memory/${name}.md`,
      acceptIrreversible: true,
      acceptAuditKept: true,
    });

  it("deletes a note after an earlier migration left the deletion records read-only", async () => {
    await writeNote("first");
    await writeNote("second");
    const first = await deleteNote("first");
    expect(first).toMatchObject({ status: 200, body: { ok: true, certificateReady: true } });
    const firstCertificate = first.body.certificate as { contentHash: string };
    await lockLikeEarlierMigration();
    const oldTombstones = await readFile(recordPath("erasure-tombstones.json"), "utf8");

    usePostgres();
    await migrateJsonStateFromFiles({ home });
    await lockLikeEarlierMigration();
    const second = await deleteNote("second");

    expect(second).toMatchObject({ status: 200, body: { ok: true, certificateReady: true } });
    const certificate = second.body.certificate as { contentHash: string; pathId: string };
    expect(certificate).toMatchObject({
      contentHash: createHash("sha256").update("# second\n\nBody of second.\n").digest("hex"),
      pathId: expect.stringMatching(/.+/),
      notePath: "Memory/second.md",
    });
    expect(await exists(notePath("second"))).toBe(false);

    const denied = await readRecords("erasure-deny.json");
    expect(denied.map((entry) => entry.contentHash)).toEqual([
      firstCertificate.contentHash,
      certificate.contentHash,
    ]);
    const tombstones = await readRecords("erasure-tombstones.json");
    expect(tombstones.map((entry) => entry.path)).toEqual(["Memory/first.md", "Memory/second.md"]);
    expect(await readFile(recordPath("erasure-tombstones.json"), "utf8")).toBe(oldTombstones);
  }, 60_000);

  it.each(["erasure-deny.json", "erasure-tombstones.json"])(
    "keeps the note when %s cannot be saved, and deletes it on a retry",
    async (file) => {
      usePostgres();
      await provisionInternalWireOrg(ORG);
      await ensureInternalWireMember({
        orgId: ORG,
        userId: ADMIN,
        email: "admin@example.test",
        orgRole: "billing_admin",
      });
      await writeNote("kept");
      await damageRow(file);

      const refused = await deleteNote("kept");
      expect(refused).toMatchObject({ status: 400, body: { error: "erase_failed" } });
      expect(String(refused.body.detail)).toMatch(/corrupt deletion records/);
      expect(await exists(notePath("kept"))).toBe(true);

      await deletePostgresJsonObject(recordPath(file));
      expect(await deleteNote("kept")).toMatchObject({ status: 200, body: { ok: true } });
      expect(await exists(notePath("kept"))).toBe(false);
    },
    60_000
  );

  it("does not report a private note as deleted when the delete failed", async () => {
    usePostgres();
    await provisionInternalWireOrg(ORG);
    await ensureInternalWireMember({
      orgId: ORG,
      userId: ADMIN,
      email: "admin@example.test",
      orgRole: "billing_admin",
    });
    await writeFile(
      notePath("private"),
      '---\nvisibility: "private"\nownerUserId: "usr_other"\n---\n# Private\n',
      "utf8"
    );
    const id = await opaqueNoteIdForVaultPath({
      vault: join(home, "orgs", ORG),
      path: "Memory/private.md",
    });
    await damageRow("erasure-tombstones.json");

    const refused = await post({ action: "erase_private", id });
    expect(refused.status).toBe(400);
    expect(String(refused.body.error)).toMatch(/corrupt deletion records/);
    expect(await exists(notePath("private"))).toBe(true);

    await deletePostgresJsonObject(recordPath("erasure-tombstones.json"));
    expect(await post({ action: "erase_private", id })).toEqual({
      status: 200,
      body: { ok: true },
    });
    expect(await exists(notePath("private"))).toBe(false);
  }, 60_000);
});
