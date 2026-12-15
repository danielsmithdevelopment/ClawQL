import { Effect } from "effect";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { listManagedMemoryEffect, eraseManagedMemorySubjectEffect } from "./memory";
import {
  MEMORY_CONSOLE_UPLOAD_IFC_LABELS,
  MEMORY_CONSOLE_UPLOAD_MAX_BYTES_DEFAULT,
  classifyUploadFile,
  extractPdfPlaintext,
  getMemoryConsoleUploadMaxBytes,
  stampConsoleUploadIfcLabels,
  uploadManagedMemoryFileEffect,
} from "./memory-upload";
import { CLAWQL_TAINTED_TAG } from "./memory-vault";

describe("memory console upload", () => {
  it("allowlists pdf/md/txt and rejects others", () => {
    expect(classifyUploadFile({ filename: "a.pdf" }).ok).toBe(true);
    expect(classifyUploadFile({ filename: "a.md" }).ok).toBe(true);
    expect(classifyUploadFile({ filename: "a.txt" }).ok).toBe(true);
    expect(classifyUploadFile({ filename: "a.exe" }).ok).toBe(false);
    expect(
      classifyUploadFile({ filename: "a.txt", contentType: "application/x-msdownload" }).ok,
    ).toBe(false);
  });

  it("caps upload size via env with MCP-aligned default", () => {
    expect(getMemoryConsoleUploadMaxBytes({})).toBe(MEMORY_CONSOLE_UPLOAD_MAX_BYTES_DEFAULT);
    expect(
      getMemoryConsoleUploadMaxBytes({ CLAWQL_CONSOLE_MEMORY_UPLOAD_MAX_BYTES: "2048" }),
    ).toBe(2048);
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

  it("extracts literal PDF Tj text when present", () => {
    const pdf = Buffer.from("%PDF-1.4\nBT\n(Hello Vault) Tj\nET\n", "latin1");
    expect(extractPdfPlaintext(pdf)).toContain("Hello Vault");
  });

  it("upload → search → erase → certificate (live org vault)", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-mem-upload-"));
    const env = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_MEMORY_DB: "0",
    };
    const session = {
      mode: "mock" as const,
      userId: "user_1",
      email: "ops@example.com",
      displayName: "Ops User",
      role: "Org admin",
      initials: "OU",
      orgId: "org_upload",
      orgName: "Upload Org",
      planLabel: "Team plan",
    };

    const uploaded = await Effect.runPromise(
      uploadManagedMemoryFileEffect({
        session,
        filename: "renewal-terms.md",
        bytes: new TextEncoder().encode(
          "# Renewal terms\n\nNorthwind renewal before end of Q4 with escrow holdback.\n",
        ),
        contentType: "text/markdown",
        env,
      }),
    );
    expect(uploaded.ok).toBe(true);
    expect(uploaded.notePath).toMatch(/^Memory\/uploads\/.+\.md$/);
    expect(uploaded.upload.labels).toEqual(
      expect.arrayContaining(["source:untrusted-upload", CLAWQL_TAINTED_TAG]),
    );

    const noteAbs = join(home, "orgs", "org_upload", uploaded.notePath);
    const raw = await readFile(noteAbs, "utf8");
    expect(raw).toContain("source:untrusted-upload");
    expect(raw).toContain(CLAWQL_TAINTED_TAG);
    expect(raw).toContain("escrow holdback");

    const found = await Effect.runPromise(
      listManagedMemoryEffect({ query: "escrow holdback", orgId: "org_upload", env }),
    );
    expect(found.source).toBe("live");
    expect(found.results.some((r) => r.id === uploaded.notePath)).toBe(true);
    const hit = found.results.find((r) => r.id === uploaded.notePath);
    expect(hit?.badge).toBe("Tainted");
    expect(hit?.labels).toEqual(
      expect.arrayContaining(["source:untrusted-upload", "source:untrusted", CLAWQL_TAINTED_TAG]),
    );

    const erased = await Effect.runPromise(
      eraseManagedMemorySubjectEffect({
        subject: uploaded.notePath,
        acceptIrreversible: true,
        acceptAuditKept: true,
        orgId: "org_upload",
        actor: session.displayName,
        env,
      }),
    );
    expect(erased.ok).toBe(true);
    expect(erased.certificateReady).toBe(true);
    expect(erased.certificate.pathId).toMatch(/^[a-f0-9]{32}$/);
    expect(erased.certificate.contentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(erased.certificate.notePath).toBe(uploaded.notePath);

    const after = await Effect.runPromise(
      listManagedMemoryEffect({ query: "escrow holdback", orgId: "org_upload", env }),
    );
    expect(after.results.some((r) => r.id === uploaded.notePath)).toBe(false);
  }, 60_000);

  it("refuses oversize uploads", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-mem-upload-big-"));
    const env = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_CONSOLE_MEMORY_UPLOAD_MAX_BYTES: "16",
    };
    await expect(
      Effect.runPromise(
        uploadManagedMemoryFileEffect({
          session: {
            mode: "mock",
            userId: "u",
            email: "a@b.co",
            displayName: "A",
            role: "Org admin",
            initials: "A",
            orgId: "org_big",
            orgName: "Big",
            planLabel: "Team plan",
          },
          filename: "big.txt",
          bytes: new TextEncoder().encode("x".repeat(64)),
          contentType: "text/plain",
          env,
        }),
      ),
    ).rejects.toThrow(/file_too_large/);
  });
});
