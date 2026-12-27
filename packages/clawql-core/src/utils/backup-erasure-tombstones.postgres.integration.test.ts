/**
 * Postgres integration test for T32 post-restore erasure tombstone replay.
 *
 * Skips unless CLAWQL_STATE_DATABASE_URL is set (CI `state-postgres-json` job
 * provides it). Proves that replaying out-of-band tombstones after restoring a
 * pre-erasure backup:
 *   - removes resurrected org rows from `clawql_state` (tenant + system rows)
 *     and disk under `$CLAWQL_HOME/orgs/<orgId>`
 *   - removes resurrected erased notes from disk + `Auth/memory-uploads.json`
 *   - preserves surviving org state, notes, and verified `clawql_audit_chain`
 *   - preserves `clawql_audit_chain` append-only triggers (never DELETE/UPDATE)
 */
import { randomBytes } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { sealHashChainRecord, verifyHashChain, type HashChainLink } from "../hash-chain/index.js";
import { readJsonObjectFile, writeJsonObjectFileAtomic } from "./atomic-json-file.js";
import {
  applyBackupErasureTombstones,
  readBackupErasureTombstones,
  recordErasedNoteTombstone,
  recordErasedOrgTombstone,
} from "./backup-erasure-tombstones.js";
import {
  CLAWQL_AUDIT_CHAIN_TABLE,
  acquireStatePostgresTestLock,
  appendPostgresAuditChainRecord,
  listPostgresDocumentJobs,
  listPostgresJsonStatePaths,
  listPostgresJsonStatePathsForOrg,
  loadPostgresAuditChainRecords,
  queryStateAsRoleForTests,
  readPostgresDocumentStagingBytes,
  releaseStatePostgresTestLock,
  resetStatePostgresPoolForTests,
  stateDatabaseUrl,
  truncateStateTableForTests,
  upsertPostgresDocumentJob,
  writePostgresDocumentStagingBytes,
} from "./postgres-json-state.js";

const dbUrl = stateDatabaseUrl();

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!dbUrl)("T32 backup erasure tombstones Postgres post-restore replay", () => {
  beforeAll(async () => {
    await acquireStatePostgresTestLock();
  }, 90_000);

  afterAll(async () => {
    await releaseStatePostgresTestLock();
  });

  afterEach(async () => {
    await resetStatePostgresPoolForTests();
  });

  it("keeps erased orgs and erased notes deleted after restoring pre-erasure state while keeping clawql_audit_chain append-only", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clawql-t32-pg-tomb-"));
    const restoredHome = join(dir, "restored-home");
    const tombstonesPath = join(dir, "external-tombstones.enc.json");

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: restoredHome,
      CLAWQL_STATE_DATABASE_URL: dbUrl!,
      CLAWQL_STATE_SYSTEM_DATABASE_URL:
        process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL ??
        "postgres://clawql_state_system_login:clawql_state_system_login@127.0.0.1:5432/clawql_state",
      CLAWQL_STATE_DATABASE_ADMIN_URL:
        process.env.CLAWQL_STATE_DATABASE_ADMIN_URL ??
        "postgres://clawql_state_admin:clawql_state_admin@127.0.0.1:5432/clawql_state",
      CLAWQL_ERASURE_TOMBSTONES_PATH: tombstonesPath,
      CLAWQL_ERASURE_TOMBSTONES_KEY: randomBytes(32).toString("base64"),
    };

    try {
      await resetStatePostgresPoolForTests();
      await truncateStateTableForTests(env);

      // Simulate restored pre-erasure state in Postgres + disk for org_keep & org_gone
      await mkdir(join(restoredHome, "orgs", "org_keep", "Memory", "uploads"), {
        recursive: true,
      });
      await mkdir(join(restoredHome, "orgs", "org_keep", "Documents"), { recursive: true });
      await mkdir(join(restoredHome, "orgs", "org_gone", "Memory", "uploads"), {
        recursive: true,
      });
      await mkdir(join(restoredHome, "orgs", "org_gone", "Auth", "document-jobs"), {
        recursive: true,
      });
      await mkdir(join(restoredHome, "orgs", "org_gone", "Documents", ".staging"), {
        recursive: true,
      });
      await mkdir(
        join(
          restoredHome,
          "orgs",
          "org_gone",
          "Documents",
          "pages",
          "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        ),
        { recursive: true }
      );

      await writeFile(
        join(restoredHome, "orgs", "org_keep", "Memory", "uploads", "surviving.md"),
        "# Surviving\n",
        "utf8"
      );
      await writeFile(
        join(restoredHome, "orgs", "org_keep", "Documents", "surviving.txt"),
        "surviving original\n",
        "utf8"
      );
      await writeFile(
        join(restoredHome, "orgs", "org_keep", "Memory", "uploads", "doomed-note.md"),
        "# Doomed Note\n",
        "utf8"
      );
      await writeFile(
        join(restoredHome, "orgs", "org_gone", "Memory", "uploads", "gone-org-note.md"),
        "# Gone Org\n",
        "utf8"
      );
      await writeFile(
        join(restoredHome, "orgs", "org_gone", "Auth", "document-jobs", "job_gone.json"),
        '{"id":"job_gone"}\n',
        "utf8"
      );
      await writeFile(
        join(
          restoredHome,
          "orgs",
          "org_gone",
          "Documents",
          "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.pdf"
        ),
        "%PDF gone\n",
        "utf8"
      );
      await writeFile(
        join(restoredHome, "orgs", "org_gone", "Documents", ".staging", "staged.bin"),
        "STAGED_GONE",
        "utf8"
      );
      await writeFile(
        join(
          restoredHome,
          "orgs",
          "org_gone",
          "Documents",
          "pages",
          "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          "page-1.png"
        ),
        "PNG_GONE_PAGE",
        "utf8"
      );

      // Org-scoped rows in clawql_state
      await writeJsonObjectFileAtomic(
        join(restoredHome, "orgs", "org_keep", "Dashboard", "settings.json"),
        { version: 1, orgId: "org_keep" },
        { env }
      );
      await writeJsonObjectFileAtomic(
        join(restoredHome, "orgs", "org_keep", "Auth", "memory-uploads.json"),
        {
          version: 1,
          uploads: [
            {
              id: "Memory/uploads/surviving.md",
              notePath: "Memory/uploads/surviving.md",
              status: "Indexed",
              erased: false,
            },
            {
              id: "Memory/uploads/doomed-note.md",
              notePath: "Memory/uploads/doomed-note.md",
              status: "Indexed",
              erased: false,
            },
          ],
        },
        { env }
      );
      await writeJsonObjectFileAtomic(
        join(restoredHome, "orgs", "org_gone", "Dashboard", "settings.json"),
        { version: 1, orgId: "org_gone" },
        { env }
      );
      await writeJsonObjectFileAtomic(
        join(restoredHome, "orgs", "org_gone", "Dashboard", "agent-sessions.json"),
        { version: 2, sessionIds: ["acs_gone_1"] },
        { env }
      );
      // Terminal output, chunks, and org-scoped cleanup marker for org_gone
      await writeJsonObjectFileAtomic(
        join(
          restoredHome,
          "orgs",
          "org_gone",
          "Dashboard",
          "agent-chat-terminals",
          "acs_gone.json"
        ),
        { version: 1, sessionId: "acs_gone", status: "open" },
        { env }
      );
      await writeJsonObjectFileAtomic(
        join(
          restoredHome,
          "orgs",
          "org_gone",
          "Dashboard",
          "agent-chat-terminal-chunks",
          "acs_gone",
          "00000001.json"
        ),
        { version: 1, seq: 1, data: "secret terminal output" },
        { env }
      );
      await writeJsonObjectFileAtomic(
        join(
          restoredHome,
          "orgs",
          "org_gone",
          "Dashboard",
          "agent-chat-terminal-cleanup",
          "acs_gone.json"
        ),
        {
          version: 1,
          kind: "agent-chat-terminal-cleanup",
          orgId: "org_gone",
          sessionId: "acs_gone",
          deletedAt: new Date().toISOString(),
        },
        { env }
      );

      // System-scoped rows referencing both orgs (including Dashboard/agent-chat-terminal-cleanup-index/* at org_id IS NULL)
      await writeJsonObjectFileAtomic(
        join(restoredHome, "Dashboard", "agent-chat-terminal-cleanup-index", "acs_gone.json"),
        {
          version: 1,
          kind: "agent-chat-terminal-cleanup",
          orgId: "org_gone",
          sessionId: "acs_gone",
          deletedAt: new Date().toISOString(),
        },
        { env }
      );
      await writeJsonObjectFileAtomic(
        join(restoredHome, "Dashboard", "agent-chat-terminal-cleanup-index", "acs_keep.json"),
        {
          version: 1,
          kind: "agent-chat-terminal-cleanup",
          orgId: "org_keep",
          sessionId: "acs_keep",
          deletedAt: new Date().toISOString(),
        },
        { env }
      );
      await writeJsonObjectFileAtomic(
        join(restoredHome, "Payments", "org-credits.json"),
        {
          version: 1,
          orgs: {
            org_keep: { orgId: "org_keep", name: "Keep Co" },
            org_gone: { orgId: "org_gone", name: "Gone Co" },
          },
        },
        { env }
      );
      await writeJsonObjectFileAtomic(
        join(restoredHome, "Payments", "credits-balances", "org_gone.json"),
        { version: 1, balanceCents: 500 },
        { env }
      );
      await writeJsonObjectFileAtomic(
        join(restoredHome, "Auth", "identities.json"),
        {
          version: 1,
          users: [{ userId: "usr_1", orgIds: ["org_keep", "org_gone"] }],
        },
        { env }
      );
      await writeJsonObjectFileAtomic(
        join(restoredHome, "Auth", "issued-api-key-orgs.json"),
        {
          version: 1,
          complete: true,
          keys: {
            k_keep: { orgId: "org_keep", path: "orgs/org_keep/Auth/api-keys.json" },
            k_gone: { orgId: "org_gone", path: "orgs/org_gone/Auth/api-keys.json" },
          },
        },
        { env }
      );

      // Seed clawql_document_jobs & clawql_document_staging for both orgs (including a doomed-note job in org_keep)
      const nowIso = new Date().toISOString();
      await upsertPostgresDocumentJob({
        orgId: "org_keep",
        row: {
          jobId: "job_keep_survive",
          uploaderUserId: "usr_1",
          status: "done",
          leaseOwner: null,
          leaseExpiresAt: null,
          startedAt: nowIso,
          createdAt: nowIso,
          updatedAt: nowIso,
          payload: {
            id: "job_keep_survive",
            notePath: "Memory/uploads/surviving.md",
            filename: "surviving.pdf",
          },
        },
        env,
      });
      await writePostgresDocumentStagingBytes({
        orgId: "org_keep",
        jobId: "job_keep_survive",
        bytes: Buffer.from("KEEP_STAGING_BYTES"),
        env,
      });
      await writePostgresDocumentStagingBytes({
        orgId: "org_keep",
        jobId: "job_keep_survive:page:1",
        bytes: Buffer.from("KEEP_PAGE_1_BYTES"),
        env,
      });
      await upsertPostgresDocumentJob({
        orgId: "org_keep",
        row: {
          jobId: "job_keep_doomed_note",
          uploaderUserId: "usr_1",
          status: "failed",
          leaseOwner: null,
          leaseExpiresAt: null,
          startedAt: nowIso,
          createdAt: nowIso,
          updatedAt: nowIso,
          payload: { notePath: "Memory/uploads/doomed-note.md", filename: "doomed.pdf" },
        },
        env,
      });
      await writePostgresDocumentStagingBytes({
        orgId: "org_keep",
        jobId: "job_keep_doomed_note",
        bytes: Buffer.from("DOOMED_NOTE_STAGING_BYTES"),
        env,
      });
      await writePostgresDocumentStagingBytes({
        orgId: "org_keep",
        jobId: "job_keep_doomed_note:page:1",
        bytes: Buffer.from("DOOMED_NOTE_PAGE_1_BYTES"),
        env,
      });
      await upsertPostgresDocumentJob({
        orgId: "org_gone",
        row: {
          jobId: "job_gone_org",
          uploaderUserId: "usr_1",
          status: "waiting",
          leaseOwner: null,
          leaseExpiresAt: null,
          startedAt: null,
          createdAt: nowIso,
          updatedAt: nowIso,
          payload: { notePath: "Memory/uploads/gone-org-note.md", filename: "gone.pdf" },
        },
        env,
      });
      await writePostgresDocumentStagingBytes({
        orgId: "org_gone",
        jobId: "job_gone_org",
        bytes: Buffer.from("GONE_ORG_STAGING_BYTES"),
        env,
      });
      await writePostgresDocumentStagingBytes({
        orgId: "org_gone",
        jobId: "job_gone_org:page:1",
        bytes: Buffer.from("GONE_ORG_PAGE_1_BYTES"),
        env,
      });

      // Hash-chained clawql_audit_chain entries for both orgs
      await appendPostgresAuditChainRecord({
        orgId: "org_keep",
        recordId: "aud_keep_1",
        env,
        seal: (prev) =>
          sealHashChainRecord(
            {
              id: "aud_keep_1",
              orgId: "org_keep",
              action: "chat.turn",
              outcome: "ok",
              writtenAt: new Date().toISOString(),
            },
            prev.seq + 1,
            prev.hash
          ),
      });
      await appendPostgresAuditChainRecord({
        orgId: "org_gone",
        recordId: "aud_gone_1",
        env,
        seal: (prev) =>
          sealHashChainRecord(
            {
              id: "aud_gone_1",
              orgId: "org_gone",
              action: "org.delete",
              outcome: "Deletion complete",
              writtenAt: new Date().toISOString(),
            },
            prev.seq + 1,
            prev.hash
          ),
      });

      // Record out-of-band tombstones (simulating post-backup erasures)
      await recordErasedOrgTombstone({ orgId: "org_gone", deletionRef: "del_pg_1", env });
      await recordErasedNoteTombstone({
        orgId: "org_keep",
        notePath: "Memory/uploads/doomed-note.md",
        pathId: "pid_doomed_1",
        contentHash: "c".repeat(64),
        env,
      });

      // Replay tombstones against restored Postgres + restored disk
      const report = await applyBackupErasureTombstones({
        tombstonesPath,
        targetHome: restoredHome,
        env,
      });

      expect(report.postgresEnabled).toBe(true);
      expect(report.auditChainPreserved).toBe(true);
      expect(report.erasedOrgsApplied).toEqual(["org_gone"]);
      expect(report.postgresOrgRowsDeleted).toBe(5);
      expect(report.postgresDocumentJobsDeleted).toBe(2);
      expect(report.postgresDocumentStagingDeleted).toBe(4);
      expect(report.postgresSystemRowsDeleted).toBe(2);
      expect(report.postgresSystemRowsScrubbed).toBe(3);

      // org_gone must be completely gone from clawql_state (incl. terminal output/chunks/cleanup),
      // system-level Dashboard/agent-chat-terminal-cleanup-index/*, clawql_document_jobs, clawql_document_staging, & disk
      expect(await listPostgresJsonStatePathsForOrg("org_gone", env)).toEqual([]);
      expect(await listPostgresDocumentJobs({ orgId: "org_gone", env })).toEqual([]);
      expect(
        await readPostgresDocumentStagingBytes({ orgId: "org_gone", jobId: "job_gone_org", env })
      ).toBeNull();
      expect(
        await readPostgresDocumentStagingBytes({
          orgId: "org_gone",
          jobId: "job_gone_org:page:1",
          env,
        })
      ).toBeNull();
      expect(
        await readJsonObjectFile(
          join(restoredHome, "Dashboard", "agent-chat-terminal-cleanup-index", "acs_gone.json"),
          env
        )
      ).toBeNull();
      expect(
        await readJsonObjectFile(
          join(restoredHome, "Dashboard", "agent-chat-terminal-cleanup-index", "acs_keep.json"),
          env
        )
      ).not.toBeNull();
      // org_keep keeps its surviving doc job & staging (including :page:1) while its erased-note doc job & staging (including :page:1) are purged
      const keepJobs = await listPostgresDocumentJobs({ orgId: "org_keep", env });
      expect(keepJobs.map((j) => j.id)).toEqual(["job_keep_survive"]);
      const keepStagingBytes = await readPostgresDocumentStagingBytes({
        orgId: "org_keep",
        jobId: "job_keep_survive",
        env,
      });
      expect(keepStagingBytes).not.toBeNull();
      expect(Buffer.from(keepStagingBytes!).toString("utf8")).toBe("KEEP_STAGING_BYTES");
      const keepPage1Bytes = await readPostgresDocumentStagingBytes({
        orgId: "org_keep",
        jobId: "job_keep_survive:page:1",
        env,
      });
      expect(keepPage1Bytes).not.toBeNull();
      expect(Buffer.from(keepPage1Bytes!).toString("utf8")).toBe("KEEP_PAGE_1_BYTES");
      expect(
        await readPostgresDocumentStagingBytes({
          orgId: "org_keep",
          jobId: "job_keep_doomed_note",
          env,
        })
      ).toBeNull();
      expect(
        await readPostgresDocumentStagingBytes({
          orgId: "org_keep",
          jobId: "job_keep_doomed_note:page:1",
          env,
        })
      ).toBeNull();
      const allPaths = await listPostgresJsonStatePaths(env);
      expect(allPaths.some((p) => p.includes("org_gone"))).toBe(false);
      expect(await exists(join(restoredHome, "orgs", "org_gone"))).toBe(false);

      // System rows keep org_keep and drop org_gone
      const credits = await readJsonObjectFile(
        join(restoredHome, "Payments", "org-credits.json"),
        env
      );
      expect((credits?.orgs as Record<string, unknown>)?.org_keep).toBeDefined();
      expect((credits?.orgs as Record<string, unknown>)?.org_gone).toBeUndefined();

      const identities = await readJsonObjectFile(
        join(restoredHome, "Auth", "identities.json"),
        env
      );
      expect((identities?.users as Array<{ orgIds: string[] }>)[0]?.orgIds).toEqual(["org_keep"]);

      const keyIdx = await readJsonObjectFile(
        join(restoredHome, "Auth", "issued-api-key-orgs.json"),
        env
      );
      expect((keyIdx?.keys as Record<string, unknown>)?.k_keep).toBeDefined();
      expect((keyIdx?.keys as Record<string, unknown>)?.k_gone).toBeUndefined();

      // Doomed note stays deleted; surviving note/doc remain intact
      expect(
        await exists(join(restoredHome, "orgs", "org_keep", "Memory", "uploads", "doomed-note.md"))
      ).toBe(false);
      expect(
        await exists(join(restoredHome, "orgs", "org_keep", "Memory", "uploads", "surviving.md"))
      ).toBe(true);
      expect(
        await readFile(join(restoredHome, "orgs", "org_keep", "Documents", "surviving.txt"), "utf8")
      ).toBe("surviving original\n");

      const uploads = await readJsonObjectFile(
        join(restoredHome, "orgs", "org_keep", "Auth", "memory-uploads.json"),
        env
      );
      const uploadList = uploads?.uploads as Array<{ notePath: string; erased: boolean }>;
      expect(uploadList.find((u) => u.notePath === "Memory/uploads/doomed-note.md")?.erased).toBe(
        true
      );
      expect(uploadList.find((u) => u.notePath === "Memory/uploads/surviving.md")?.erased).toBe(
        false
      );

      // clawql_audit_chain remains verified and append-only (DELETE blocked!)
      const keepAudit = verifyHashChain(
        (await loadPostgresAuditChainRecords({
          orgId: "org_keep",
          env,
        })) as unknown as readonly (HashChainLink & Record<string, unknown>)[]
      );
      expect(keepAudit.ok).toBe(true);
      expect(keepAudit.records).toBe(1);
      expect(keepAudit.fromGenesis).toBe(true);

      const goneAudit = verifyHashChain(
        (await loadPostgresAuditChainRecords({
          orgId: "org_gone",
          env,
        })) as unknown as readonly (HashChainLink & Record<string, unknown>)[]
      );
      expect(goneAudit.ok).toBe(true);
      expect(goneAudit.records).toBe(1);
      expect(goneAudit.fromGenesis).toBe(true);

      await expect(
        queryStateAsRoleForTests({
          role: "tenant",
          orgId: "org_gone",
          sql: `DELETE FROM ${CLAWQL_AUDIT_CHAIN_TABLE} WHERE org_id = 'org_gone'`,
          env,
        })
      ).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("shares erasure tombstones across two separate-disk servers via Postgres clawql_erasure_tombstones and mirrors to out-of-band backup", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clawql-t32-two-srv-tomb-"));
    const homeA = join(dir, "server-a-home");
    const homeB = join(dir, "server-b-home");
    const outOfBandMirrorA = join(dir, "out-of-band-backup", "tombstones.enc.json");
    const emptyLocalPathB = join(dir, "server-b-local-empty", "tombstones.enc.json");
    const sharedNamespace = `two-server-tomb-${Date.now().toString(36)}`;

    const commonPgEnv: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_STATE_HOME: sharedNamespace,
      CLAWQL_STATE_DATABASE_URL: dbUrl!,
      CLAWQL_STATE_SYSTEM_DATABASE_URL:
        process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL ??
        "postgres://clawql_state_system_login:clawql_state_system_login@127.0.0.1:5432/clawql_state",
      CLAWQL_STATE_DATABASE_ADMIN_URL:
        process.env.CLAWQL_STATE_DATABASE_ADMIN_URL ??
        "postgres://clawql_state_admin:clawql_state_admin@127.0.0.1:5432/clawql_state",
      CLAWQL_ERASURE_TOMBSTONES_KEY: randomBytes(32).toString("base64"),
    };

    const envServerA: NodeJS.ProcessEnv = {
      ...commonPgEnv,
      CLAWQL_HOME: homeA,
      CLAWQL_ERASURE_TOMBSTONES_PATH: outOfBandMirrorA,
    };
    const envServerB: NodeJS.ProcessEnv = {
      ...commonPgEnv,
      CLAWQL_HOME: homeB,
      CLAWQL_ERASURE_TOMBSTONES_PATH: emptyLocalPathB,
    };

    try {
      await resetStatePostgresPoolForTests();
      await truncateStateTableForTests(envServerA);

      // Server A records org + note tombstones (writes to Postgres clawql_erasure_tombstones AND out-of-band mirror)
      await recordErasedOrgTombstone({
        orgId: "org_two_srv_gone",
        deletionRef: "del_two_srv_1",
        env: envServerA,
      });
      await recordErasedNoteTombstone({
        orgId: "org_two_srv_keep",
        notePath: "Memory/uploads/two-srv-doc.md",
        originalRelPath:
          "Documents/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.pdf",
        pathId: "pid_two_srv_1",
        env: envServerA,
      });

      // Server B (completely separate disk, empty local tombstone path!) sees BOTH entries from Postgres!
      const seenByServerB = await readBackupErasureTombstones({ env: envServerB });
      expect(
        seenByServerB.entries.some((e) => e.kind === "org" && e.orgId === "org_two_srv_gone")
      ).toBe(true);
      expect(
        seenByServerB.entries.some(
          (e) =>
            e.kind === "note" &&
            e.orgId === "org_two_srv_keep" &&
            e.notePath === "Memory/uploads/two-srv-doc.md" &&
            e.originalRelPath ===
              "Documents/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.pdf"
        )
      ).toBe(true);

      // Out-of-band encrypted backup mirror ALSO has both entries (surviving full DB restore)!
      const fromOutOfBandOnly = await readBackupErasureTombstones({
        tombstonesPath: outOfBandMirrorA,
        fileOnly: true,
        env: envServerA,
      });
      expect(fromOutOfBandOnly.entries).toHaveLength(2);
      const rawMirror = await readFile(outOfBandMirrorA, "utf8");
      expect(rawMirror).toContain("clawql-tombstones-enc-v1");
      expect(rawMirror).not.toContain("org_two_srv_gone");
      expect(rawMirror).not.toContain("two-srv-doc.md");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
