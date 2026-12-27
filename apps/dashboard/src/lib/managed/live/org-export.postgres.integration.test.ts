/**
 * Live Postgres 16 integration tests for T35-1 org & member export.
 * Verifies Postgres `clawql_state` + `clawql_document_jobs` export, strict
 * allow-list omission of non-allowlisted Postgres state rows, T43 private
 * filtering, member self-export, and `Dashboard/org-exports/<id>.json` persistence.
 *
 * Skips unless CLAWQL_STATE_DATABASE_URL is set.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createIssuedApiKeyStore } from "clawql-auth";
import {
  acquireStatePostgresTestLock,
  listPostgresJsonStatePathsForOrg,
  releaseStatePostgresTestLock,
  resetStatePostgresPoolForTests,
  stateDatabaseUrl,
  truncateStateTableForTests,
  upsertPostgresDocumentJob,
  writeJsonObjectFileAtomic,
} from "clawql-core";
import { Effect } from "effect";
import { strFromU8, unzipSync } from "fflate";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { MOCK_MANAGED_SESSION } from "@/lib/managed/session";

import {
  createAgentChatSession,
  listAgentChatSessionsEffect,
  mutateAgentChatJournalEffect,
} from "./agent-session-journal";
import {
  buildOrgDataExportZipEffect,
  getOrgExportJobEffect,
  type OrgExportReport,
} from "./org-export";

const dbUrl = stateDatabaseUrl();

describe.skipIf(!dbUrl)("T35-1 Org Export against live Postgres 16", () => {
  const saved = new Map<string, string | undefined>();
  const envKeys = [
    "CLAWQL_HOME",
    "CLAWQL_MANAGED_DATA_SOURCE",
    "CLAWQL_MANAGED_MULTI_TENANT",
    "CLAWQL_CONNECTION_SECRETS_KEY",
    "CLAWQL_STATE_DATABASE_URL",
    "CLAWQL_STATE_SYSTEM_DATABASE_URL",
    "CLAWQL_STATE_DATABASE_ADMIN_URL",
  ] as const;

  beforeAll(async () => {
    await acquireStatePostgresTestLock();
  }, 90_000);

  afterAll(async () => {
    await releaseStatePostgresTestLock();
  });

  afterEach(async () => {
    await resetStatePostgresPoolForTests();
    for (const key of envKeys) {
      const previous = saved.get(key);
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
    saved.clear();
  });

  it("exports allow-listed Postgres clawql_state + clawql_document_jobs, strips secrets/batchProgress, omits non-allowlisted rows, and persists export job state in Postgres", async () => {
    for (const key of envKeys) saved.set(key, process.env[key]);
    const home = await mkdtemp(join(tmpdir(), "clawql-export-pg-full-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_DATA_SOURCE = "live";
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    process.env.CLAWQL_STATE_DATABASE_URL = dbUrl!;
    process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL =
      process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL ??
      "postgres://clawql_state_system_login:clawql_state_system_login@127.0.0.1:5432/clawql_state";
    process.env.CLAWQL_CONNECTION_SECRETS_KEY = "e".repeat(64);
    await resetStatePostgresPoolForTests();
    await truncateStateTableForTests();

    const orgId = "org_export_pg_full";
    const orgRoot = join(home, "orgs", orgId);
    await mkdir(join(orgRoot, "Memory"), { recursive: true });
    await writeFile(
      join(orgRoot, "Memory", "org-note.md"),
      `---\ntitle: "PG Shared Note"\nownerUserId: "user-admin"\nvisibility: "org"\n---\n# PG Shared Note\n\nShared note body.\n`,
      "utf8"
    );

    // Populate allow-listed Postgres `clawql_state` rows (ZERO local files on disk for these!)
    await writeJsonObjectFileAtomic(
      join(orgRoot, "Dashboard", "settings.json"),
      { name: "Postgres Full Org", timeZone: "America/Los_Angeles", securityContact: "sec@pg.example" },
      { env: process.env }
    );
    await writeJsonObjectFileAtomic(
      join(orgRoot, "Dashboard", "data-policy.json"),
      { allowCloudDocumentRead: true, allowedCloudProviders: ["openai"] },
      { env: process.env }
    );
    await writeJsonObjectFileAtomic(
      join(orgRoot, "Dashboard", "usage-limits.json"),
      { monthlyBudgetUsd: 500 },
      { env: process.env }
    );
    await writeJsonObjectFileAtomic(
      join(orgRoot, "Dashboard", "agent-chat-usage.json"),
      { totalTurns: 42 },
      { env: process.env }
    );
    await writeJsonObjectFileAtomic(
      join(orgRoot, "Dashboard", "agent-models.json"),
      { defaultModel: "gpt-5" },
      { env: process.env }
    );
    await writeJsonObjectFileAtomic(
      join(orgRoot, "Dashboard", "local-inference.json"),
      { enabled: false },
      { env: process.env }
    );
    await writeJsonObjectFileAtomic(
      join(orgRoot, "Auth", "review-evidence.json"),
      { version: 1, items: [{ id: "pg_ev_1" }] },
      { env: process.env }
    );
    await writeJsonObjectFileAtomic(
      join(orgRoot, "sources", "stripe", "openapi.json"),
      { openapi: "3.1.0" },
      { env: process.env }
    );
    await writeJsonObjectFileAtomic(
      join(orgRoot, "ManagedGateway", "gateway.json"),
      { enabled: true },
      { env: process.env }
    );
    await writeJsonObjectFileAtomic(
      join(orgRoot, "Inference", "pipeline.json"),
      { stages: ["route"] },
      { env: process.env }
    );
    await writeJsonObjectFileAtomic(
      join(orgRoot, "Connections", "accounts.json"),
      {
        version: 1,
        accounts: [
          {
            id: "acc_pg_1",
            connectionId: "github",
            providerId: "github",
            label: "PG GitHub",
            handle: "pg-org",
            scopes: ["repo:read"],
            status: "connected",
            lastFour: "4321",
            accessToken: "ghp_PG_SECRET_SHOULD_NOT_EXPORT",
          },
        ],
      },
      { env: process.env }
    );
    await writeJsonObjectFileAtomic(
      join(orgRoot, "Payments", "org-credits.json"),
      {
        version: 1,
        orgs: {
          [orgId]: {
            orgId,
            planId: "team",
            storeOriginalTransactionId: "pg-purchase-token-secret",
            stripeCheckoutSessionId: "cs_live_pg_secret",
          },
        },
      },
      { env: process.env }
    );
    await writeJsonObjectFileAtomic(
      join(orgRoot, "Dashboard", "runners.json"),
      {
        runners: [
          {
            id: "rnr_pg_1",
            ownerUserId: "user-admin",
            label: "PG Build Mac",
            platform: "darwin",
            tokenHash: "pg-runner-token-hash-secret",
            createdAt: "2026-12-26T00:00:00.000Z",
            lastSeenAt: null,
            revokedAt: null,
            capabilities: null,
          },
        ],
        pairingCodes: [
          {
            codeHash: "pg-pairing-code-hash-secret",
            ownerUserId: "user-admin",
            expiresAt: "2026-12-27T00:00:00.000Z",
            usedAt: null,
          },
        ],
      },
      { env: process.env }
    );
    await writeJsonObjectFileAtomic(
      join(orgRoot, "Auth", "memory-uploads.json"),
      {
        version: 1,
        uploads: [
          {
            id: "upl_pg_shared",
            file: "org-note.md",
            uploaderUserId: "user-admin",
            notePath: "Memory/org-note.md",
            visibility: "org",
          },
        ],
      },
      { env: process.env }
    );

    // Issue API key stored in Postgres
    const keyStore = createIssuedApiKeyStore({ path: join(orgRoot, "Auth", "api-keys.json") });
    const issued = await Effect.runPromise(
      keyStore.issue({
        subjectId: "user-admin",
        orgId,
        role: "member",
        scope: ["execute"],
        label: "export-pg-key",
      })
    );

    // Populate NON-allowlisted Postgres `clawql_state` rows that MUST be omitted & reported!
    await writeJsonObjectFileAtomic(
      join(orgRoot, "Dashboard", "agent-chat-partials", "turn_1.json"),
      { partialText: "PG_LEAK_PARTIAL_111" },
      { env: process.env }
    );
    await writeJsonObjectFileAtomic(
      join(orgRoot, "Dashboard", "runner-channel", "rnr_pg_1", "commands.json"),
      { command: "PG_LEAK_RUNNER_CMD_222" },
      { env: process.env }
    );
    await writeJsonObjectFileAtomic(
      join(orgRoot, "Dashboard", "agent-chat-terminal-chunks", "term_1", "0.json"),
      { chunk: "PG_LEAK_TERM_CHUNK_333" },
      { env: process.env }
    );
    await writeJsonObjectFileAtomic(
      join(orgRoot, "Dashboard", "agent-chat-control-results", "ctrl_1.json"),
      { stdout: "PG_LEAK_CTRL_RESULT_444" },
      { env: process.env }
    );

    // Populate `clawql_document_jobs` in Postgres (one shared with sensitive batchProgress, one private belonging to Alice)
    const nowIso = "2026-12-26T00:00:00.000Z";
    await upsertPostgresDocumentJob({
      orgId,
      env: process.env,
      row: {
        jobId: "docjob_pg_shared",
        uploaderUserId: "user-admin",
        status: "reading",
        leaseOwner: "replica-a",
        leaseExpiresAt: "2026-12-26T00:01:00.000Z",
        startedAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
        payload: {
          id: "docjob_pg_shared",
          orgId,
          filename: "pg-handbook.pdf",
          ext: ".pdf",
          contentType: "application/pdf",
          sizeBytes: 2048,
          uploaderUserId: "user-admin",
          uploaderEmail: "admin@pg.example",
          uploaderDisplayName: "Admin",
          visibility: "org",
          localOnly: false,
          status: "reading",
          retries: 0,
          attempts: 1,
          createdAt: nowIso,
          updatedAt: nowIso,
          stagingRelPath: "pg:docjob_pg_shared",
          leaseOwner: "replica-a",
          leaseExpiresAt: "2026-12-26T00:01:00.000Z",
          batchProgress: {
            pagesProcessed: 1,
            totalPages: 4,
            pages: [{ page: 1, text: "PG_LEAK_BATCH_PROGRESS_555" }],
          },
        },
      },
    });
    await upsertPostgresDocumentJob({
      orgId,
      env: process.env,
      row: {
        jobId: "docjob_pg_alice_private",
        uploaderUserId: "user-alice",
        status: "ready",
        leaseOwner: null,
        leaseExpiresAt: null,
        startedAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
        payload: {
          id: "docjob_pg_alice_private",
          orgId,
          filename: "alice-private.pdf",
          ext: ".pdf",
          contentType: "application/pdf",
          sizeBytes: 512,
          uploaderUserId: "user-alice",
          uploaderEmail: "alice@pg.example",
          uploaderDisplayName: "Alice",
          visibility: "private",
          localOnly: false,
          status: "ready",
          retries: 0,
          attempts: 1,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      },
    });

    const session = {
      ...MOCK_MANAGED_SESSION,
      userId: "user-admin",
      orgId,
      orgName: "Postgres Full Org",
      role: "Billing admin",
    };

    const result = await Effect.runPromise(
      buildOrgDataExportZipEffect({ session, scope: "org", env: process.env })
    );
    const unzipped = unzipSync(result.bytes);
    const names = Object.keys(unzipped).sort();

    // All allow-listed Postgres stores are exported!
    expect(names).toContain("export-report.json");
    expect(names).toContain("settings/settings.json");
    expect(names).toContain("settings/data-policy.json");
    expect(names).toContain("settings/usage-limits.json");
    expect(names).toContain("settings/agent-chat-usage.json");
    expect(names).toContain("settings/agent-models.json");
    expect(names).toContain("settings/local-inference.json");
    expect(names).toContain("organization/review-evidence.json");
    expect(names).toContain("sources/stripe/openapi.json");
    expect(names).toContain("config/managed-gateway.json");
    expect(names).toContain("config/inference-pipeline.json");
    expect(names).toContain("connections/accounts.json");
    expect(names).toContain("organization/org-credits.json");
    expect(names).toContain("organization/runners.json");
    expect(names).toContain("metadata/api-keys.json");
    expect(names).toContain("metadata/audit-view.json");
    expect(names).toContain("documents/uploads.json");
    expect(names).toContain("documents/jobs.json");
    expect(names).toContain("notes/org-note.md");

    // Verify exported contents & sanitized fields
    expect(strFromU8(unzipped["settings/settings.json"]!)).toContain("Postgres Full Org");
    expect(strFromU8(unzipped["settings/data-policy.json"]!)).toContain("openai");
    expect(strFromU8(unzipped["settings/usage-limits.json"]!)).toContain("500");
    expect(strFromU8(unzipped["settings/agent-chat-usage.json"]!)).toContain("42");
    expect(strFromU8(unzipped["connections/accounts.json"]!)).toContain("PG GitHub");
    expect(strFromU8(unzipped["organization/runners.json"]!)).toContain("PG Build Mac");
    expect(strFromU8(unzipped["metadata/api-keys.json"]!)).toContain(issued.record.id);
    expect(strFromU8(unzipped["documents/jobs.json"]!)).toContain("docjob_pg_shared");
    expect(strFromU8(unzipped["documents/jobs.json"]!)).not.toContain("docjob_pg_alice_private");

    // Verify ZERO secrets / non-allowlisted rows / batchProgress anywhere in zip
    const zipText = Object.values(unzipped)
      .map((u8) => strFromU8(u8))
      .join("\n");
    expect(zipText).not.toContain(issued.secret);
    expect(zipText).not.toContain(issued.record.secretHash);
    expect(zipText).not.toContain(issued.record.salt);
    expect(zipText).not.toContain("ghp_PG_SECRET_SHOULD_NOT_EXPORT");
    expect(zipText).not.toContain("pg-purchase-token-secret");
    expect(zipText).not.toContain("cs_live_pg_secret");
    expect(zipText).not.toContain("pg-runner-token-hash-secret");
    expect(zipText).not.toContain("pg-pairing-code-hash-secret");
    expect(zipText).not.toContain("PG_LEAK_PARTIAL_111");
    expect(zipText).not.toContain("PG_LEAK_RUNNER_CMD_222");
    expect(zipText).not.toContain("PG_LEAK_TERM_CHUNK_333");
    expect(zipText).not.toContain("PG_LEAK_CTRL_RESULT_444");
    expect(zipText).not.toContain("PG_LEAK_BATCH_PROGRESS_555");

    // Report lists non-allowlisted Postgres rows & Alice's omitted private job
    const report = JSON.parse(strFromU8(unzipped["export-report.json"]!)) as OrgExportReport;
    expect(report.storageMode).toBe("postgres");
    expect(report.omittedPaths).toContain("Dashboard/agent-chat-partials/*");
    expect(report.omittedPaths).toContain("Dashboard/runner-channel/*");
    expect(report.omittedPaths).toContain("Dashboard/agent-chat-terminal-chunks/*");
    expect(report.omittedPaths).toContain("Dashboard/agent-chat-control-results/*");
    expect(report.omittedPaths).toContain("clawql_document_staging");
    expect(report.omittedOtherMembersPrivateItems.jobs).toBe(1);

    // Export job state itself was persisted in Postgres `clawql_state` under `Dashboard/org-exports/<id>.json`
    const pgPaths = await listPostgresJsonStatePathsForOrg(orgId, process.env);
    expect(pgPaths).toContain(`orgs/${orgId}/Dashboard/org-exports/${result.exportId}.json`);
    const reloadedJob = await Effect.runPromise(
      getOrgExportJobEffect({ session, exportId: result.exportId, env: process.env })
    );
    expect(reloadedJob.status).toBe("ready");

    await rm(home, { recursive: true, force: true });
  });

  it("omits another member's private-note thread from Postgres journal export while including it in their self-export", async () => {
    for (const key of envKeys) saved.set(key, process.env[key]);
    const home = await mkdtemp(join(tmpdir(), "clawql-export-pg-private-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_DATA_SOURCE = "live";
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    process.env.CLAWQL_STATE_DATABASE_URL = dbUrl!;
    process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL =
      process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL ??
      "postgres://clawql_state_system_login:clawql_state_system_login@127.0.0.1:5432/clawql_state";
    process.env.CLAWQL_CONNECTION_SECRETS_KEY = "e".repeat(64);
    await resetStatePostgresPoolForTests();
    await truncateStateTableForTests();

    const orgId = "org_export_pg_private";
    const orgRoot = join(home, "orgs", orgId);
    await writeJsonObjectFileAtomic(
      join(orgRoot, "Dashboard", "agent-chat-private-threads.json"),
      {
        version: 1,
        sessions: {
          acs_pg_private: { usedPrivateNote: true, markedAt: "2026-12-25T00:00:00.000Z" },
        },
      },
      { env: process.env }
    );

    const chatSession = {
      ...createAgentChatSession({
        title: "Private recall thread",
        codingAgent: "Cursor",
        providerId: "cursor",
        providerLabel: "Cursor",
        modelId: "Agent default",
        createdByUserId: "user-a",
      }),
      id: "acs_pg_private",
      usedPrivateNote: true,
      messages: [
        {
          id: "m1",
          role: "agent" as const,
          text: "DECRYPTED_ALICE_PG_THREAD_MESSAGE",
          at: "2026-12-26T00:00:00.000Z",
        },
      ],
    };

    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId,
        env: process.env,
        mutate: () => ({ sessions: [chatSession], result: chatSession }),
      })
    );
    const listed = await Effect.runPromise(
      listAgentChatSessionsEffect({ orgId, env: process.env })
    );
    expect(listed.map((row) => row.id)).toContain("acs_pg_private");

    // Admin org export omits user-a's private thread and reports count (and drops threads/agent-sessions.json)
    const adminSession = {
      ...MOCK_MANAGED_SESSION,
      userId: "user-b",
      orgId,
      orgName: "Export Postgres Private",
      role: "Billing admin",
    };
    const adminResult = await Effect.runPromise(
      buildOrgDataExportZipEffect({ session: adminSession, scope: "org", env: process.env })
    );
    const adminZip = unzipSync(adminResult.bytes);
    expect(adminZip["threads/agent-sessions.json"]).toBeUndefined();
    expect(adminZip["threads/acs_pg_private.json"]).toBeUndefined();
    const adminText = Object.values(adminZip)
      .map((u8) => strFromU8(u8))
      .join("\n");
    expect(adminText).not.toContain("DECRYPTED_ALICE_PG_THREAD_MESSAGE");
    expect(adminResult.report.omittedOtherMembersPrivateItems.threads).toBe(1);

    // user-a's own member self-export includes the decrypted private thread individually!
    const aliceSession = {
      ...MOCK_MANAGED_SESSION,
      userId: "user-a",
      orgId,
      orgName: "Export Postgres Private",
      role: "Member",
    };
    const aliceResult = await Effect.runPromise(
      buildOrgDataExportZipEffect({ session: aliceSession, scope: "self", env: process.env })
    );
    const aliceZip = unzipSync(aliceResult.bytes);
    expect(aliceZip["threads/agent-sessions.json"]).toBeUndefined();
    expect(aliceZip["threads/acs_pg_private.json"]).toBeDefined();
    expect(strFromU8(aliceZip["threads/acs_pg_private.json"]!)).toContain(
      "DECRYPTED_ALICE_PG_THREAD_MESSAGE"
    );

    await rm(home, { recursive: true, force: true });
  });
});
