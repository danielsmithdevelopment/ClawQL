/**
 * Wire tests for `/api/managed/documents` and `/api/managed/documents/jobs` (T44).
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createOrg } from "clawql-payments";
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  enqueueDocumentConversionJobEffect,
  getDocumentJobEffect,
  processNextDocumentJobEffect,
} from "@/lib/managed/live/document-jobs";
import { readFile, writeFile } from "node:fs/promises";
import type { ManagedSession } from "@/lib/managed/session";

const cleanupDirs: string[] = [];

const testSession: ManagedSession = {
  mode: "mock",
  userId: "user_wire_alice",
  orgId: "org_wire_docs",
  orgName: "org_wire_docs",
  planLabel: "Team plan",
  initials: "AW",
  email: "alice@wire.example",
  displayName: "Alice Wire",
  role: "Org admin",
};

let activeSession: ManagedSession = testSession;

vi.mock("@/lib/console-surface", () => ({
  isManagedConsole: () => true,
}));

vi.mock("@/lib/api-auth", () => ({
  requireManagedOrgSession: async () => ({ ok: true as const, session: activeSession }),
}));

vi.mock("@/lib/managed/rate-limit", () => ({
  enforceManagedRateLimitAsync: async () => null,
}));

afterEach(async () => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("/api/managed/documents + /jobs wire routes (T44)", () => {
  it("supports multi-file upload, job status/cancel, paginated GET, and full DELETE", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-t44-wire-"));
    cleanupDirs.push(home);

    const prevHome = process.env.CLAWQL_HOME;
    const prevMt = process.env.CLAWQL_MANAGED_MULTI_TENANT;
    const prevDs = process.env.CLAWQL_MANAGED_DATA_SOURCE;
    const prevDb = process.env.CLAWQL_MEMORY_DB;
    const prevStateDb = process.env.CLAWQL_STATE_DATABASE_URL;
    const prevBilling = process.env.CLAWQL_HOSTED_BILLING;

    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    process.env.CLAWQL_MANAGED_DATA_SOURCE = "live";
    process.env.CLAWQL_MEMORY_DB = "0";
    process.env.CLAWQL_HOSTED_BILLING = "0";
    delete process.env.CLAWQL_STATE_DATABASE_URL;

    try {
      await createOrg(
        {
          orgId: testSession.orgId,
          billingAdminTenantId: testSession.userId,
          planId: "internal",
        },
        { ...process.env, CLAWQL_CREDITS_ENABLED: "1" }
      );
      const { GET, POST, DELETE } = await import("./route");
      const jobsRoute = await import("./jobs/route");

      // Multi-file upload (2 valid files + 1 disallowed type)
      const form = new FormData();
      form.set("visibility", "org");
      form.set("localOnly", "1");
      form.append("files", new File(["Hello document one."], "one.txt", { type: "text/plain" }));
      form.append(
        "files",
        new File(["# Heading\nMarkdown two."], "two.md", { type: "text/markdown" })
      );
      form.append("files", new File(["nope"], "bad.exe", { type: "application/octet-stream" }));

      const postRes = await POST(
        new Request("http://127.0.0.1/api/managed/documents", { method: "POST", body: form })
      );
      expect(postRes.status).toBe(202);
      const posted = (await postRes.json()) as {
        ok: boolean;
        jobs: Array<{ id: string; filename: string }>;
        rejected: Array<{ filename: string; error: string }>;
      };
      expect(posted.ok).toBe(true);
      expect(posted.jobs.length).toBe(2);
      expect(posted.rejected.length).toBe(1);

      // Drain and wait for background workers started by POST to finish settling.
      for (let i = 0; i < 40; i++) {
        await Effect.runPromise(
          processNextDocumentJobEffect({ orgId: testSession.orgId, env: process.env })
        );
        const jRes = await jobsRoute.GET(
          new Request("http://127.0.0.1/api/managed/documents/jobs")
        );
        const jBody = (await jRes.json()) as { jobs: Array<{ status: string }> };
        if (jBody.jobs.length === 2 && jBody.jobs.every((j) => j.status === "ready")) {
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }

      const listRes = await GET(
        new Request("http://127.0.0.1/api/managed/documents?offset=0&limit=50")
      );
      expect(listRes.status).toBe(200);
      const listed = (await listRes.json()) as {
        total: number;
        documents: Array<{
          id: string;
          name: string;
          notePath: string | null;
          cloudModelsLabel: string;
        }>;
      };
      expect(listed.total).toBe(2);
      expect(listed.documents.every((d) => d.cloudModelsLabel === "Local only")).toBe(true);

      const jobsGet = await jobsRoute.GET(
        new Request("http://127.0.0.1/api/managed/documents/jobs")
      );
      expect(jobsGet.status).toBe(200);

      // Delete first document completely
      const target = listed.documents[0]!;
      const delRes = await DELETE(
        new Request("http://127.0.0.1/api/managed/documents", {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: target.id, notePath: target.notePath }),
        })
      );
      expect(delRes.status).toBe(200);

      const listAfter = await GET(
        new Request("http://127.0.0.1/api/managed/documents?offset=0&limit=50")
      );
      const afterBody = (await listAfter.json()) as { total: number };
      expect(afterBody.total).toBe(1);

      // Item #1a & #1b: Admin cancelling (or listing/retrying) another user's private job with
      // saved `batchProgress` must NEVER receive page text or `batchProgress`, and cancel clears it!
      const bobSession: ManagedSession = {
        ...testSession,
        userId: "user_wire_bob",
        email: "bob@wire.example",
        displayName: "Bob Wire",
        role: "Member",
      };
      const secretText = "TOP_SECRET_PRIVATE_DOC_PAGE_TEXT_88421";
      const privJob = await Effect.runPromise(
        enqueueDocumentConversionJobEffect({
          session: bobSession,
          filename: "bob-private-scan.pdf",
          bytes: Buffer.from("%PDF-1.4\nprivate content"),
          contentType: "application/pdf",
          visibility: "private",
          env: process.env,
        })
      );
      const privJobFile = join(
        home,
        "orgs",
        testSession.orgId,
        "Auth",
        "document-jobs",
        `${privJob.id}.json`
      );
      const rawPriv = JSON.parse(await readFile(privJobFile, "utf8")) as Record<string, unknown>;
      await writeFile(
        privJobFile,
        JSON.stringify({
          ...rawPriv,
          status: "failed",
          pagesProcessed: 1,
          totalPages: 3,
          batchProgress: {
            pagesProcessed: 1,
            totalPages: 3,
            completedPages: [{ page: 1, text: secretText, fromScan: true }],
            unreadablePages: [],
          },
        }),
        "utf8"
      );

      // T43 + T36 (F-10): Admin must NEVER list, retry, or cancel another user's private job
      // (returns 404 and leaks neither filename nor `batchProgress` / page text).
      const adminListRes = await jobsRoute.GET(
        new Request("http://127.0.0.1/api/managed/documents/jobs")
      );
      const adminListText = await adminListRes.text();
      expect(adminListText).not.toContain(secretText);
      expect(adminListText).not.toContain("batchProgress");
      expect(adminListText).not.toContain("bob-private-scan.pdf");

      const adminRetryRes = await jobsRoute.POST(
        new Request("http://127.0.0.1/api/managed/documents/jobs", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "retry", jobId: privJob.id }),
        })
      );
      expect(adminRetryRes.status).toBe(404);
      const adminRetryText = await adminRetryRes.text();
      expect(adminRetryText).not.toContain(secretText);
      expect(adminRetryText).not.toContain("batchProgress");
      expect(adminRetryText).not.toContain("bob-private-scan.pdf");

      const adminCancelRes = await jobsRoute.POST(
        new Request("http://127.0.0.1/api/managed/documents/jobs", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "cancel", jobId: privJob.id }),
        })
      );
      expect(adminCancelRes.status).toBe(404);
      const adminCancelText = await adminCancelRes.text();
      expect(adminCancelText).not.toContain(secretText);
      expect(adminCancelText).not.toContain("batchProgress");
      expect(adminCancelText).not.toContain("bob-private-scan.pdf");

      // Owner (Bob) CAN retry and cancel their own private job; responses still NEVER leak
      // page text or `batchProgress`, and cancel clears `batchProgress` in storage!
      activeSession = bobSession;
      try {
        const ownerRetryRes = await jobsRoute.POST(
          new Request("http://127.0.0.1/api/managed/documents/jobs", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "retry", jobId: privJob.id }),
          })
        );
        expect(ownerRetryRes.status).toBe(200);
        const ownerRetryText = await ownerRetryRes.text();
        expect(ownerRetryText).not.toContain(secretText);
        expect(ownerRetryText).not.toContain("batchProgress");

        const ownerCancelRes = await jobsRoute.POST(
          new Request("http://127.0.0.1/api/managed/documents/jobs", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "cancel", jobId: privJob.id }),
          })
        );
        expect(ownerCancelRes.status).toBe(200);
        const ownerCancelText = await ownerCancelRes.text();
        expect(ownerCancelText).not.toContain(secretText);
        expect(ownerCancelText).not.toContain("batchProgress");
      } finally {
        activeSession = testSession;
      }

      const storedAfterCancel = await Effect.runPromise(
        getDocumentJobEffect({ orgId: testSession.orgId, jobId: privJob.id, env: process.env })
      );
      expect(storedAfterCancel?.status).toBe("cancelled");
      expect(storedAfterCancel?.batchProgress).toBeUndefined();
    } finally {
      if (prevHome === undefined) delete process.env.CLAWQL_HOME;
      else process.env.CLAWQL_HOME = prevHome;
      if (prevMt === undefined) delete process.env.CLAWQL_MANAGED_MULTI_TENANT;
      else process.env.CLAWQL_MANAGED_MULTI_TENANT = prevMt;
      if (prevDs === undefined) delete process.env.CLAWQL_MANAGED_DATA_SOURCE;
      else process.env.CLAWQL_MANAGED_DATA_SOURCE = prevDs;
      if (prevDb === undefined) delete process.env.CLAWQL_MEMORY_DB;
      else process.env.CLAWQL_MEMORY_DB = prevDb;
      if (prevBilling === undefined) delete process.env.CLAWQL_HOSTED_BILLING;
      else process.env.CLAWQL_HOSTED_BILLING = prevBilling;
      if (prevStateDb === undefined) delete process.env.CLAWQL_STATE_DATABASE_URL;
      else process.env.CLAWQL_STATE_DATABASE_URL = prevStateDb;
    }
  });
});
