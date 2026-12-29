import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createOrg } from "clawql-payments";
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  enqueueDocumentConversionJobEffect,
  getDocumentJobEffect,
} from "@/lib/managed/live/document-jobs";
import type { ManagedSession } from "@/lib/managed/session";

const cleanupDirs: string[] = [];

afterEach(async () => {
  vi.resetModules();
  vi.doUnmock("clawql-payments/retention");
  delete process.env.CLAWQL_TEST_BOOT_DOCUMENT_JOBS;
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("dashboard boot resumes waiting document jobs (T44 item #6)", () => {
  it("resumes waiting jobs on server startup without needing a new upload", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-boot-jobs-"));
    const tombDir = await mkdtemp(join(tmpdir(), "clawql-boot-tomb-"));
    cleanupDirs.push(home, tombDir);

    const prevEnv = {
      NEXT_RUNTIME: process.env.NEXT_RUNTIME,
      CLAWQL_HOME: process.env.CLAWQL_HOME,
      CLAWQL_ERASURE_TOMBSTONES_PATH: process.env.CLAWQL_ERASURE_TOMBSTONES_PATH,
      CLAWQL_MANAGED_MULTI_TENANT: process.env.CLAWQL_MANAGED_MULTI_TENANT,
      CLAWQL_MANAGED_DATA_SOURCE: process.env.CLAWQL_MANAGED_DATA_SOURCE,
      CLAWQL_MEMORY_DB: process.env.CLAWQL_MEMORY_DB,
      CLAWQL_HOSTED_BILLING: process.env.CLAWQL_HOSTED_BILLING,
      CLAWQL_STATE_DATABASE_URL: process.env.CLAWQL_STATE_DATABASE_URL,
      CLAWQL_CONSOLE_SURFACE: process.env.CLAWQL_CONSOLE_SURFACE,
      CLAWQL_CONSOLE_ORIGIN: process.env.CLAWQL_CONSOLE_ORIGIN,
      CLAWQL_PASSKEY_RP_ID: process.env.CLAWQL_PASSKEY_RP_ID,
      CLAWQL_RATE_LIMIT_HMAC_SECRET: process.env.CLAWQL_RATE_LIMIT_HMAC_SECRET,
      CLAWQL_SUPABASE_SERVICE_ROLE_KEY: process.env.CLAWQL_SUPABASE_SERVICE_ROLE_KEY,
    };

    process.env.NEXT_RUNTIME = "nodejs";
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_ERASURE_TOMBSTONES_PATH = join(tombDir, "erasure-tombstones.json");
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    process.env.CLAWQL_MANAGED_DATA_SOURCE = "live";
    process.env.CLAWQL_MEMORY_DB = "0";
    process.env.CLAWQL_HOSTED_BILLING = "0";
    process.env.CLAWQL_CONSOLE_SURFACE = "self-hosted";
    process.env.CLAWQL_CONSOLE_ORIGIN = "https://cloud.ontologiql.com";
    process.env.CLAWQL_PASSKEY_RP_ID = "cloud.ontologiql.com";
    process.env.CLAWQL_RATE_LIMIT_HMAC_SECRET = "boot-resume-test-hmac-secret-0123456789abcdef";
    process.env.CLAWQL_SUPABASE_SERVICE_ROLE_KEY = "boot-resume-test-service-role-key";
    delete process.env.CLAWQL_STATE_DATABASE_URL;
    process.env.CLAWQL_TEST_BOOT_DOCUMENT_JOBS = "1";

    try {
      const orgId = "org_boot_resume";
      const session: ManagedSession = {
        mode: "mock",
        userId: "user_boot",
        orgId,
        orgName: orgId,
        planLabel: "Team plan",
        initials: "UB",
        email: "boot@example.com",
        displayName: "Boot User",
        role: "Org admin",
      };
      await createOrg(
        { orgId, billingAdminTenantId: session.userId, planId: "internal" },
        { ...process.env, CLAWQL_CREDITS_ENABLED: "1" }
      );

      const job = await Effect.runPromise(
        enqueueDocumentConversionJobEffect({
          session,
          filename: "resume-on-boot.txt",
          bytes: Buffer.from("Boot resumed text BOOT_RESUME_OK_44."),
          env: process.env,
        })
      );
      expect(job.status).toBe("waiting");

      vi.doMock("clawql-payments/retention", () => ({
        startCancelledOrgRetentionDailyJob: vi.fn(() => () => undefined),
        startCreditsTransferRecoveryJob: vi.fn(() => () => undefined),
      }));

      const { register } = await import("./instrumentation");
      await register();

      // Poll briefly for background drain triggered by startup recovery to complete.
      let latest = job;
      for (let i = 0; i < 40; i++) {
        const fetched = await Effect.runPromise(
          getDocumentJobEffect({ orgId, jobId: job.id, env: process.env })
        );
        if (fetched) latest = fetched;
        if (latest.status === "ready") break;
        await new Promise((r) => setTimeout(r, 50));
      }

      expect(latest.status).toBe("ready");
      expect(latest.notePath).toMatch(/^Memory\/uploads\/.+\.md$/);
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
