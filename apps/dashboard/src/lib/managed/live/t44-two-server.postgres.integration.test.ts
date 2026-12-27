/**
 * T44 — Live Postgres 16 two-server integration test for document conversion jobs.
 *
 * Proves:
 * 1. One row per job in `clawql_document_jobs` with forced tenant RLS (Org B cannot see Org A).
 * 2. Shared staging in `clawql_document_staging` (`bytea` + RLS): Server A (disk `homeA`)
 *    enqueues a file and Server B (completely separate disk `homeB`) reads and completes it,
 *    then removes the staging row immediately.
 * 3. Active multi-server leases: Server B does NOT steal or recover Server A's active `reading`
 *    job while `leaseExpiresAt > now`, and DOES recover & complete it once `leaseExpiresAt < now`.
 * 4. Concurrent multi-user enqueues (`Promise.all`) lose zero rows and schedule fairly.
 *
 * Skips cleanly when `CLAWQL_STATE_DATABASE_URL` is unset.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  acquireStatePostgresTestLock,
  deletePostgresOrgStateRows,
  readPostgresDocumentStagingBytes,
  releaseStatePostgresTestLock,
  resetStatePostgresPoolForTests,
  stateDatabaseUrl,
  truncateStateTableForTests,
  upsertPostgresDocumentJob,
} from "clawql-core";
import { createOrg } from "clawql-payments";
import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  enqueueDocumentConversionJobEffect,
  getDocumentJobEffect,
  processNextDocumentJobEffect,
  pruneExpiredFailedDocumentStagingEffect,
  readDocumentJobsEffect,
  recoverInterruptedDocumentJobsEffect,
  runDocumentJobSweepOnce,
  updateDocumentJobProgressCasEffect,
} from "@/lib/managed/live/document-jobs";
import type { ManagedSession } from "@/lib/managed/session";

const dbUrl = stateDatabaseUrl();
const defaultSystemDbUrl =
  "postgres://clawql_state_system_login:clawql_state_system_login@127.0.0.1:5432/clawql_state";
const defaultAdminDbUrl =
  "postgres://clawql_state_admin:clawql_state_admin@127.0.0.1:5432/clawql_state";

describe.skipIf(!dbUrl)("T44 two-server Postgres 16 document jobs & shared staging", () => {
  const tempDirs: string[] = [];

  beforeAll(async () => {
    process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL =
      process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL ?? defaultSystemDbUrl;
    process.env.CLAWQL_STATE_DATABASE_ADMIN_URL =
      process.env.CLAWQL_STATE_DATABASE_ADMIN_URL ?? defaultAdminDbUrl;
    await acquireStatePostgresTestLock(process.env);
    await truncateStateTableForTests(process.env);
  });

  afterAll(async () => {
    await truncateStateTableForTests(process.env).catch(() => undefined);
    await releaseStatePostgresTestLock().catch(() => undefined);
    await resetStatePostgresPoolForTests().catch(() => undefined);
    for (const dir of tempDirs) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("shares staging bytes across separate-disk servers, enforces leases, isolates orgs via RLS, and schedules fairly", async () => {
    const homeA = await mkdtemp(join(tmpdir(), "clawql-t44-pg-a-"));
    const homeB = await mkdtemp(join(tmpdir(), "clawql-t44-pg-b-"));
    tempDirs.push(homeA, homeB);

    const sharedNamespace = `t44-two-server-${Date.now()}`;
    const envA: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: homeA,
      CLAWQL_STATE_HOME: sharedNamespace,
      CLAWQL_CREDITS_ENABLED: "1",
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_MEMORY_DB: "0",
      CLAWQL_HOSTED_BILLING: "0",
      CLAWQL_CONSOLE_SURFACE: "self-hosted",
    };
    const envB: NodeJS.ProcessEnv = {
      ...envA,
      CLAWQL_HOME: homeB, // Completely separate disk!
    };

    const orgA = "org_t44_pg_alpha";
    const orgB = "org_t44_pg_beta";
    const aliceA: ManagedSession = {
      mode: "mock",
      userId: "user_alice",
      orgId: orgA,
      orgName: orgA,
      planLabel: "Team plan",
      initials: "AA",
      email: "alice@alpha.test",
      displayName: "Alice",
      role: "Org admin",
    };
    const bobA: ManagedSession = {
      ...aliceA,
      userId: "user_bob",
      email: "bob@alpha.test",
      displayName: "Bob",
      role: "Member",
    };

    await createOrg(
      { orgId: orgA, billingAdminTenantId: aliceA.userId, planId: "internal" },
      { ...envA, CLAWQL_CREDITS_ENABLED: "1" }
    );
    await createOrg(
      { orgId: orgA, billingAdminTenantId: aliceA.userId, planId: "internal" },
      { ...envB, CLAWQL_CREDITS_ENABLED: "1" }
    ).catch(() => undefined);

    // 1. Server A enqueues on homeA; bytes go to Postgres `clawql_document_staging` (not homeB).
    const job1 = await Effect.runPromise(
      enqueueDocumentConversionJobEffect({
        session: aliceA,
        filename: "cross-server.txt",
        bytes: Buffer.from("Enqueued on Server A, read on Server B: PG_CROSS_DISK_OK."),
        env: envA,
      })
    );
    expect(job1.stagingRelPath).toBe(`pg:${job1.id}`);

    // Org B cannot see Org A's job or staging bytes (forced tenant RLS!).
    const orgBJobs = await Effect.runPromise(readDocumentJobsEffect({ orgId: orgB, env: envB }));
    expect(orgBJobs).toEqual([]);
    const orgBStaging = await readPostgresDocumentStagingBytes({
      orgId: orgB,
      jobId: job1.id,
      env: envB,
    });
    expect(orgBStaging).toBeNull();

    // 2. Server B (separate disk homeB!) claims and completes job1 from shared Postgres staging.
    const completedOnB = await Effect.runPromise(
      processNextDocumentJobEffect({
        orgId: orgA,
        env: envB,
        leaseOwner: "server-b",
      })
    );
    expect(completedOnB?.id).toBe(job1.id);
    expect(completedOnB?.status, `completedOnB=${JSON.stringify(completedOnB)}`).toBe("ready");
    expect(completedOnB?.notePath).toMatch(/^Memory\/uploads\/.+\.md$/);

    // Staging row is deleted immediately after completion.
    const stagingAfter = await readPostgresDocumentStagingBytes({
      orgId: orgA,
      jobId: job1.id,
      env: envA,
    });
    expect(stagingAfter).toBeNull();

    // 3. Active lease protection: Server A holds an active lease while reading -> Server B does NOT steal it!
    const leasedJob = await Effect.runPromise(
      enqueueDocumentConversionJobEffect({
        session: aliceA,
        filename: "leased-doc.txt",
        bytes: Buffer.from("Held by Server A lease."),
        env: envA,
      })
    );
    let releaseServerA!: () => void;
    const serverAHold = new Promise<void>((r) => {
      releaseServerA = r;
    });
    let enteredServerA!: () => void;
    const serverAEntered = new Promise<void>((r) => {
      enteredServerA = r;
    });

    const serverATask = Effect.runPromise(
      processNextDocumentJobEffect({
        orgId: orgA,
        env: envA,
        leaseOwner: "server-a",
        leaseTtlMs: 60_000,
        uploadImpl: () =>
          Effect.tryPromise({
            try: async () => {
              enteredServerA();
              await serverAHold;
              return {
                notePath: "Memory/uploads/leased-doc.md",
                upload: {
                  id: "up_leased",
                  file: "leased-doc.txt",
                  meta: "TXT",
                  addedBy: "Alice",
                  uploaderUserId: aliceA.userId,
                  pipeline: "Console upload",
                  added: new Date().toISOString(),
                  status: "Indexed",
                  tone: "ok",
                  source: "people",
                  notePath: "Memory/uploads/leased-doc.md",
                  labels: [],
                  sizeBytes: 24,
                  contentType: "text/plain",
                },
              };
            },
            catch: (e) => (e instanceof Error ? e : new Error(String(e))),
          }),
      })
    );

    await serverAEntered;

    // Server B checks recovery AND tries to claim while Server A's 60s lease is active.
    const recActive = await Effect.runPromise(
      recoverInterruptedDocumentJobsEffect({ orgId: orgA, env: envB })
    );
    expect(recActive.requeued).toBe(0);
    expect(recActive.failed).toBe(0);

    const stolen = await Effect.runPromise(
      processNextDocumentJobEffect({ orgId: orgA, env: envB, leaseOwner: "server-b" })
    );
    expect(stolen).toBeNull();

    // If lease time advances past expiry (+120s), Server B recovers it!
    const recExpired = await Effect.runPromise(
      recoverInterruptedDocumentJobsEffect({
        orgId: orgA,
        env: envB,
        nowMs: Date.now() + 120_000,
      })
    );
    expect(recExpired.requeued).toBe(1);

    releaseServerA();
    await serverATask;

    // 4. Concurrent multi-user enqueues (1 row per job — zero lost rows) + fair claiming!
    const [a1, a2, b1] = await Promise.all([
      Effect.runPromise(
        enqueueDocumentConversionJobEffect({
          session: aliceA,
          filename: "alice-1.txt",
          bytes: Buffer.from("Alice batch 1"),
          env: envA,
        })
      ),
      Effect.runPromise(
        enqueueDocumentConversionJobEffect({
          session: aliceA,
          filename: "alice-2.txt",
          bytes: Buffer.from("Alice batch 2"),
          env: envA,
        })
      ),
      Effect.runPromise(
        enqueueDocumentConversionJobEffect({
          session: bobA,
          filename: "bob-1.txt",
          bytes: Buffer.from("Bob urgent 1"),
          env: envB,
        })
      ),
    ]);

    const fetched = await Promise.all([
      Effect.runPromise(getDocumentJobEffect({ orgId: orgA, jobId: a1.id, env: envB })),
      Effect.runPromise(getDocumentJobEffect({ orgId: orgA, jobId: a2.id, env: envA })),
      Effect.runPromise(getDocumentJobEffect({ orgId: orgA, jobId: b1.id, env: envA })),
    ]);
    expect(fetched.every((row) => row !== null)).toBe(true);

    // Since Alice already started earlier jobs and Bob has never been served, Bob MUST be claimed first!
    const nextFair = await Effect.runPromise(
      processNextDocumentJobEffect({ orgId: orgA, env: envB, leaseOwner: "server-b" })
    );
    expect(nextFair?.id).toBe(b1.id);
    expect(nextFair?.uploaderUserId).toBe(bobA.userId);
    expect(nextFair?.status).toBe("ready");

    // 5. Periodic sweep picks up an expired lease automatically without any new upload (Item #6)
    //    AND prunes failed staging older than 7 days (Item #7)!
    const oldFailedPg = await Effect.runPromise(
      enqueueDocumentConversionJobEffect({
        session: aliceA,
        filename: "pg-old-failed.txt",
        bytes: Buffer.from("Stale failed Postgres bytea payload"),
        env: envA,
      })
    );
    const eightDaysAgoIso = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    await upsertPostgresDocumentJob({
      orgId: orgA,
      env: envA,
      row: {
        jobId: oldFailedPg.id,
        uploaderUserId: aliceA.userId,
        status: "failed",
        leaseOwner: null,
        leaseExpiresAt: null,
        startedAt: eightDaysAgoIso,
        createdAt: eightDaysAgoIso,
        updatedAt: eightDaysAgoIso,
        payload: {
          ...oldFailedPg,
          status: "failed",
          updatedAt: eightDaysAgoIso,
          finishedAt: eightDaysAgoIso,
          batchProgress: {
            pagesProcessed: 2,
            totalPages: 5,
            completedPages: [{ page: 1, text: "STALE_PG_BATCH_TEXT", fromScan: true }],
            unreadablePages: [],
          },
        },
      },
    });
    const prunedPg = await Effect.runPromise(
      pruneExpiredFailedDocumentStagingEffect({ orgId: orgA, env: envB })
    );
    expect(prunedPg).toBe(1);
    expect(
      await readPostgresDocumentStagingBytes({ orgId: orgA, jobId: oldFailedPg.id, env: envB })
    ).toBeNull();
    const prunedJobRow = await Effect.runPromise(
      getDocumentJobEffect({ orgId: orgA, jobId: oldFailedPg.id, env: envB })
    );
    expect(prunedJobRow?.batchProgress).toBeUndefined();
    expect(prunedJobRow?.stagingRelPath).toBeUndefined();

    // Item #3 live Postgres 16 test: stale server with old leaseOwner CANNOT overwrite Server B's progress!
    const casPgJob = await Effect.runPromise(
      enqueueDocumentConversionJobEffect({
        session: aliceA,
        filename: "pg-cas-lease.txt",
        bytes: Buffer.from("Postgres CAS lease check"),
        env: envA,
      })
    );
    const activeLeaseIso = new Date(Date.now() + 60_000).toISOString();
    const nowIso = new Date().toISOString();
    await upsertPostgresDocumentJob({
      orgId: orgA,
      env: envB,
      row: {
        jobId: casPgJob.id,
        uploaderUserId: aliceA.userId,
        status: "reading",
        leaseOwner: "server-b",
        leaseExpiresAt: activeLeaseIso,
        startedAt: nowIso,
        createdAt: casPgJob.createdAt,
        updatedAt: nowIso,
        payload: {
          ...casPgJob,
          status: "reading",
          leaseOwner: "server-b",
          leaseExpiresAt: activeLeaseIso,
          pagesProcessed: 30,
          totalPages: 100,
        },
      },
    });
    const stalePgCas = await Effect.runPromise(
      updateDocumentJobProgressCasEffect({
        orgId: orgA,
        jobId: casPgJob.id,
        leaseOwner: "server-a-stale",
        progress: {
          pagesProcessed: 10,
          totalPages: 100,
          completedPages: [{ page: 1, text: "STALE_PG_WRITE", fromScan: false }],
          unreadablePages: [],
        },
        env: envA,
      })
    );
    expect(stalePgCas).toBe(false);
    const livePgCas = await Effect.runPromise(
      updateDocumentJobProgressCasEffect({
        orgId: orgA,
        jobId: casPgJob.id,
        leaseOwner: "server-b",
        progress: {
          pagesProcessed: 40,
          totalPages: 100,
          completedPages: [{ page: 1, text: "SERVER_B_VALID", fromScan: false }],
          unreadablePages: [],
        },
        env: envB,
      })
    );
    expect(livePgCas).toBe(true);
    const afterPgCas = await Effect.runPromise(
      getDocumentJobEffect({ orgId: orgA, jobId: casPgJob.id, env: envA })
    );
    expect(afterPgCas?.leaseOwner).toBe("server-b");
    expect(afterPgCas?.pagesProcessed).toBe(40);
    expect(afterPgCas?.batchProgress?.completedPages[0]?.text).toBe("SERVER_B_VALID");

    const sweepRes = await runDocumentJobSweepOnce({ env: envB });
    expect(sweepRes.orgsResumed).toContain(orgA);

    // 6. Company deletion wipes ALL rows in `clawql_document_jobs` and `clawql_document_staging` (Item #7)!
    const doomed = await Effect.runPromise(
      enqueueDocumentConversionJobEffect({
        session: aliceA,
        filename: "doomed-org-file.txt",
        bytes: Buffer.from("Must be wiped on company deletion"),
        env: envA,
      })
    );
    const wiped = await deletePostgresOrgStateRows({ orgId: orgA, env: envA });
    expect(wiped.jobsDeleted).toBeGreaterThan(0);
    expect(wiped.stagingDeleted).toBeGreaterThan(0);
    expect(await Effect.runPromise(readDocumentJobsEffect({ orgId: orgA, env: envB }))).toEqual([]);
    expect(
      await readPostgresDocumentStagingBytes({ orgId: orgA, jobId: doomed.id, env: envB })
    ).toBeNull();
  });
});
