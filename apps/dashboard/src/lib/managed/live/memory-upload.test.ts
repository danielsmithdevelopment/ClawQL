import { Effect } from "effect";
import { readFile } from "node:fs/promises";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { listManagedMemoryEffect, eraseManagedMemorySubjectEffect } from "./memory";
import {
  MEMORY_CONSOLE_PDF_MAX_PAGES_DEFAULT,
  MEMORY_CONSOLE_UPLOAD_IFC_LABELS,
  MEMORY_CONSOLE_UPLOAD_MAX_BYTES_DEFAULT,
  MEMORY_CONSOLE_UPLOAD_MULTIPART_SLACK_BYTES,
  classifyUploadFile,
  extractPdfPlaintext,
  getMemoryConsolePdfMaxPages,
  getMemoryConsoleUploadMaxBytes,
  isContentLengthOverUploadCap,
  stampConsoleUploadIfcLabels,
  uploadManagedMemoryFileEffect,
} from "./memory-upload";
import { CLAWQL_TAINTED_TAG } from "./memory-vault";
import { createOrg } from "clawql-payments";

async function seedBillingOrg(
  orgId: string,
  env: NodeJS.ProcessEnv,
  billingAdminTenantId = "user_1"
) {
  const next = { ...env, CLAWQL_CREDITS_ENABLED: "1" };
  await createOrg(
    {
      orgId,
      billingAdminTenantId,
      planId: "internal",
    },
    next
  );
}

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), "fixtures");

function mockSession(
  overrides: Partial<{
    userId: string;
    email: string;
    displayName: string;
    role: string;
    orgId: string;
  }> = {}
) {
  return {
    mode: "mock" as const,
    userId: overrides.userId ?? "user_1",
    email: overrides.email ?? "ops@example.com",
    displayName: overrides.displayName ?? "Ops User",
    role: overrides.role ?? "Member",
    initials: "OU",
    orgId: overrides.orgId ?? "org_upload",
    orgName: "Upload Org",
    planLabel: "Team plan",
  };
}

describe("memory console upload", () => {
  it("allowlists pdf/md/txt and rejects others", () => {
    expect(classifyUploadFile({ filename: "a.pdf" }).ok).toBe(true);
    expect(classifyUploadFile({ filename: "a.md" }).ok).toBe(true);
    expect(classifyUploadFile({ filename: "a.txt" }).ok).toBe(true);
    expect(classifyUploadFile({ filename: "a.exe" }).ok).toBe(false);
    expect(
      classifyUploadFile({ filename: "a.txt", contentType: "application/x-msdownload" }).ok
    ).toBe(false);
  });

  it("caps upload size via env with MCP-aligned default", () => {
    expect(getMemoryConsoleUploadMaxBytes({})).toBe(MEMORY_CONSOLE_UPLOAD_MAX_BYTES_DEFAULT);
    expect(getMemoryConsoleUploadMaxBytes({ CLAWQL_CONSOLE_MEMORY_UPLOAD_MAX_BYTES: "2048" })).toBe(
      2048
    );
  });

  it("rejects oversized Content-Length before body parse (with multipart slack)", () => {
    const max = 1000;
    expect(isContentLengthOverUploadCap(null, max)).toBe(false);
    expect(isContentLengthOverUploadCap("", max)).toBe(false);
    expect(isContentLengthOverUploadCap("500", max)).toBe(false);
    expect(
      isContentLengthOverUploadCap(String(max + MEMORY_CONSOLE_UPLOAD_MULTIPART_SLACK_BYTES), max)
    ).toBe(false);
    expect(
      isContentLengthOverUploadCap(
        String(max + MEMORY_CONSOLE_UPLOAD_MULTIPART_SLACK_BYTES + 1),
        max
      )
    ).toBe(true);
  });

  it("stamps IFC / taint labels like MCP untrusted ingest", () => {
    const stamped = stampConsoleUploadIfcLabels("# Hello\n\nbody\n");
    expect(stamped).toContain("source:untrusted-upload");
    expect(stamped).toContain("source:untrusted");
    expect(stamped).toContain(CLAWQL_TAINTED_TAG);
    for (const label of MEMORY_CONSOLE_UPLOAD_IFC_LABELS) {
      expect(stamped).toContain(label);
    }
  });

  it("caps PDF page count (default 500)", () => {
    expect(getMemoryConsolePdfMaxPages({})).toBe(MEMORY_CONSOLE_PDF_MAX_PAGES_DEFAULT);
    expect(getMemoryConsolePdfMaxPages({ CLAWQL_CONSOLE_MEMORY_PDF_MAX_PAGES: "12" })).toBe(12);
  });

  it("extracts text from Word-like PDF fixture via pdfjs-dist", async () => {
    const pdf = await readFile(join(fixturesDir, "word-like-renewal.pdf"));
    const extracted = await extractPdfPlaintext(pdf);
    const text = extracted.pages.map((p) => p.text).join("\n");
    expect(extracted.pages.length).toBeGreaterThanOrEqual(1);
    expect(extracted.truncated).toBe(false);
    expect(text).toContain("escrow holdback");
    expect(text).toContain("Renewal Terms");
    expect(text.toLowerCase()).not.toContain("no extractable text");
  });

  it("honors PDF page and time caps during extraction", async () => {
    const pdf = await readFile(join(fixturesDir, "word-like-renewal.pdf"));
    // maxPages=0 would be clamped by getter; pass opts directly.
    const empty = await extractPdfPlaintext(pdf, { maxPages: 0, timeoutMs: 30_000 });
    expect(empty.pages).toEqual([]);
    expect(empty.truncated).toBe(true);
    // Immediate deadline → stop before pages.
    let t = 1_000_000;
    const timedOut = await extractPdfPlaintext(pdf, {
      maxPages: 500,
      timeoutMs: 1,
      nowMs: () => {
        t += 10;
        return t;
      },
    });
    expect(timedOut.pages).toEqual([]);
    expect(timedOut.truncated).toBe(true);
  });

  it("extracts text from Google Docs–style PDF fixture via pdfjs-dist", async () => {
    const pdf = await readFile(join(fixturesDir, "google-docs-msa.pdf"));
    const extracted = await extractPdfPlaintext(pdf);
    const text = extracted.pages.map((p) => p.text).join("\n");
    expect(text).toContain("googledocs-msa-confidentiality-clause-991");
    expect(text).toContain("Vendor Master Service Agreement");
    expect(text.toLowerCase()).not.toContain("no extractable text");
  });

  it("upload PDF fixtures → search finds extracted body (MEM-04)", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-mem-pdf-"));
    const env = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_MEMORY_DB: "0",
    };
    const session = mockSession({ orgId: "org_pdf" });
    await seedBillingOrg("org_pdf", env);

    const wordPdf = await readFile(join(fixturesDir, "word-like-renewal.pdf"));
    const uploaded = await Effect.runPromise(
      uploadManagedMemoryFileEffect({
        session,
        filename: "word-like-renewal.pdf",
        bytes: wordPdf,
        contentType: "application/pdf",
        env,
      })
    );
    expect(uploaded.ok).toBe(true);
    expect(uploaded.upload.uploaderUserId).toBe(session.userId);

    const found = await Effect.runPromise(
      listManagedMemoryEffect({ query: "escrow holdback", orgId: "org_pdf", env })
    );
    expect(found.results.some((r) => r.id === uploaded.notePath)).toBe(true);

    const gdocPdf = await readFile(join(fixturesDir, "google-docs-msa.pdf"));
    const gdoc = await Effect.runPromise(
      uploadManagedMemoryFileEffect({
        session,
        filename: "google-docs-msa.pdf",
        bytes: gdocPdf,
        contentType: "application/pdf",
        env,
      })
    );
    const foundGdoc = await Effect.runPromise(
      listManagedMemoryEffect({
        query: "googledocs-msa-confidentiality-clause-991",
        orgId: "org_pdf",
        env,
      })
    );
    expect(foundGdoc.results.some((r) => r.id === gdoc.notePath)).toBe(true);
  }, 60_000);

  it("upload → search → erase → certificate (live org vault)", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-mem-upload-"));
    const env = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_MEMORY_DB: "0",
    };
    const session = mockSession();
    await seedBillingOrg("org_upload", env);

    const uploaded = await Effect.runPromise(
      uploadManagedMemoryFileEffect({
        session,
        filename: "renewal-terms.md",
        bytes: new TextEncoder().encode(
          "# Renewal terms\n\nNorthwind renewal before end of Q4 with escrow holdback.\n"
        ),
        contentType: "text/markdown",
        env,
      })
    );
    expect(uploaded.ok).toBe(true);
    expect(uploaded.notePath).toMatch(/^Memory\/uploads\/.+\.md$/);
    expect(uploaded.upload.uploaderUserId).toBe("user_1");
    expect(uploaded.upload.labels).toEqual(
      expect.arrayContaining(["source:untrusted-upload", CLAWQL_TAINTED_TAG])
    );

    const noteAbs = join(home, "orgs", "org_upload", uploaded.notePath);
    const raw = await readFile(noteAbs, "utf8");
    expect(raw).toContain("source:untrusted-upload");
    expect(raw).toContain(CLAWQL_TAINTED_TAG);
    expect(raw).toContain("escrow holdback");

    const found = await Effect.runPromise(
      listManagedMemoryEffect({ query: "escrow holdback", orgId: "org_upload", env })
    );
    expect(found.source).toBe("live");
    expect(found.results.some((r) => r.id === uploaded.notePath)).toBe(true);
    const hit = found.results.find((r) => r.id === uploaded.notePath);
    expect(hit?.badge).toBe("Tainted");
    expect(hit?.labels).toEqual(
      expect.arrayContaining(["source:untrusted-upload", "source:untrusted", CLAWQL_TAINTED_TAG])
    );

    const erased = await Effect.runPromise(
      eraseManagedMemorySubjectEffect({
        subject: uploaded.notePath,
        acceptIrreversible: true,
        acceptAuditKept: true,
        orgId: "org_upload",
        actor: session.displayName,
        session,
        env,
      })
    );
    expect(erased.ok).toBe(true);
    expect(erased.certificateReady).toBe(true);
    expect(erased.certificate.pathId).toMatch(/^[a-f0-9]{32}$/);
    expect(erased.certificate.contentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(erased.certificate.notePath).toBe(uploaded.notePath);

    const after = await Effect.runPromise(
      listManagedMemoryEffect({ query: "escrow holdback", orgId: "org_upload", env })
    );
    expect(after.results.some((r) => r.id === uploaded.notePath)).toBe(false);
  }, 60_000);

  it("refuses erase by a non-uploader non-billing-admin member", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-mem-erase-acl-"));
    const env = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_MEMORY_DB: "0",
    };
    const uploader = mockSession({ userId: "uploader_1", orgId: "org_acl", role: "Member" });
    const other = mockSession({
      userId: "member_2",
      email: "other@example.com",
      displayName: "Other Member",
      orgId: "org_acl",
      role: "Member",
    });
    await seedBillingOrg("org_acl", env);

    const uploaded = await Effect.runPromise(
      uploadManagedMemoryFileEffect({
        session: uploader,
        filename: "secret.md",
        bytes: new TextEncoder().encode("# Secret\n\nonly uploader may erase.\n"),
        contentType: "text/markdown",
        env,
      })
    );

    await expect(
      Effect.runPromise(
        eraseManagedMemorySubjectEffect({
          subject: uploaded.notePath,
          acceptIrreversible: true,
          acceptAuditKept: true,
          orgId: "org_acl",
          actor: other.displayName,
          session: other,
          env,
        })
      )
    ).rejects.toThrow(/erase_forbidden/);
  }, 60_000);

  it("allows billing admin to erase another member's upload", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-mem-erase-admin-"));
    const env = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_MEMORY_DB: "0",
    };
    const uploader = mockSession({
      userId: "uploader_2",
      orgId: "org_admin_erase",
      role: "Member",
    });
    const admin = mockSession({
      userId: "admin_1",
      email: "admin@example.com",
      displayName: "Billing Admin",
      orgId: "org_admin_erase",
      role: "Billing admin",
    });
    await seedBillingOrg("org_admin_erase", env, "admin_1");

    const uploaded = await Effect.runPromise(
      uploadManagedMemoryFileEffect({
        session: uploader,
        filename: "admin-erase.md",
        bytes: new TextEncoder().encode("# Note\n\nbilling admin can erase.\n"),
        contentType: "text/markdown",
        env,
      })
    );

    const erased = await Effect.runPromise(
      eraseManagedMemorySubjectEffect({
        subject: uploaded.notePath,
        acceptIrreversible: true,
        acceptAuditKept: true,
        orgId: "org_admin_erase",
        actor: admin.displayName,
        session: admin,
        env,
      })
    );
    expect(erased.ok).toBe(true);
    expect(erased.certificateReady).toBe(true);
  }, 60_000);

  it("uploads on self-hosted when there is no org billing record", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-mem-upload-self-"));
    const env = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_HOSTED_MODE: "0",
      CLAWQL_MANAGED_MULTI_TENANT: "",
      CLAWQL_MANAGED_ORG_ID: "",
      CLAWQL_MANAGED_HOSTING: "",
      CLAWQL_GATEWAY_MANAGED: "",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_MEMORY_DB: "0",
    };
    const uploaded = await Effect.runPromise(
      uploadManagedMemoryFileEffect({
        session: mockSession({ orgId: "org_self_hosted" }),
        filename: "self-hosted.md",
        bytes: new TextEncoder().encode("# Self hosted\n\nno org record.\n"),
        contentType: "text/markdown",
        env,
      })
    );
    expect(uploaded.ok).toBe(true);
  });

  it("refuses oversize uploads", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-mem-upload-big-"));
    const env = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_CONSOLE_MEMORY_UPLOAD_MAX_BYTES: "16",
    };
    await seedBillingOrg("org_big", env);
    await expect(
      Effect.runPromise(
        uploadManagedMemoryFileEffect({
          session: mockSession({
            userId: "u",
            email: "a@b.co",
            displayName: "A",
            orgId: "org_big",
          }),
          filename: "big.txt",
          bytes: new TextEncoder().encode("x".repeat(64)),
          contentType: "text/plain",
          env,
        })
      )
    ).rejects.toThrow(/file_too_large/);
  });
});
