import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  assertRelativeDocumentPath,
  ingestArchiveUpload,
  readArchiveInboxFile,
  resolveAuthenticatedArchiveOrgId,
  sanitizeArchiveRelativePath,
  storeArchiveExtraction,
} from "./archive-store.js";

async function tempEnv(): Promise<NodeJS.ProcessEnv> {
  const root = await mkdtemp(join(tmpdir(), "clawql-idp-archive-"));
  return { CLAWQL_IDP_ARCHIVE_ROOT: root };
}

describe("native IDP archive", () => {
  it("rejects path escape", () => {
    expect(() => sanitizeArchiveRelativePath("../etc/passwd")).toThrow(/must not contain/);
    expect(() => sanitizeArchiveRelativePath("/abs")).toThrow(/relative/);
  });

  it("fails closed when no authenticated org is resolvable", () => {
    expect(() => resolveAuthenticatedArchiveOrgId(undefined, {})).toThrow(/CLAWQL_ORG_ID/);
    expect(() =>
      resolveAuthenticatedArchiveOrgId(undefined, { CLAWQL_MANAGED_MULTI_TENANT: "1" })
    ).toThrow(/authenticated request/);
    expect(resolveAuthenticatedArchiveOrgId("org-a", { CLAWQL_MANAGED_MULTI_TENANT: "1" })).toBe(
      "org-a"
    );
    expect(resolveAuthenticatedArchiveOrgId(undefined, { CLAWQL_ORG_ID: "local" })).toBe("local");
    expect(
      resolveAuthenticatedArchiveOrgId(undefined, { CLAWQL_IDP_ARCHIVE_SINGLE_TENANT: "1" })
    ).toBe("local");
    expect(() =>
      resolveAuthenticatedArchiveOrgId(undefined, {
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_ORG_ID: "local",
      })
    ).toThrow(/authenticated request/);
  });

  it("requires a submitted path to begin with the caller org segment", () => {
    expect(() => assertRelativeDocumentPath("org-a", "objects/doc_1/original")).toThrow(
      /caller org segment/
    );
    expect(() => assertRelativeDocumentPath("org-a", "org-b/objects/doc_1/original")).toThrow(
      /caller org segment/
    );
    expect(assertRelativeDocumentPath("org-a", "org-a/inbox/doc.pdf")).toBe("org-a/inbox/doc.pdf");
  });

  it("ingests bytes, reads them back, and is idempotent", async () => {
    const env = await tempEnv();
    const bytes = Buffer.from("%PDF-1.4 archive-fixture");
    const first = await ingestArchiveUpload(
      {
        filename: "tax return.pdf",
        bytes,
        channel: "web",
        orgId: "local",
        idempotencyKey: "upload-1",
      },
      env
    );
    const second = await ingestArchiveUpload(
      {
        filename: "tax return.pdf",
        bytes,
        channel: "web",
        orgId: "local",
        idempotencyKey: "upload-1",
      },
      env
    );
    expect(second.id).toBe(first.id);
    const read = await readArchiveInboxFile(first.document_path, "local", env);
    expect(read.bytes.equals(bytes)).toBe(true);
    expect(first.document_path.startsWith("local/inbox/")).toBe(true);
  });

  it("does not share idempotency keys or inbox files across orgs", async () => {
    const env = await tempEnv();
    const a = await ingestArchiveUpload(
      {
        filename: "a.pdf",
        bytes: Buffer.from("org-a-bytes"),
        orgId: "org-a",
        idempotencyKey: "same-key",
      },
      env
    );
    const b = await ingestArchiveUpload(
      {
        filename: "b.pdf",
        bytes: Buffer.from("org-b-bytes"),
        orgId: "org-b",
        idempotencyKey: "same-key",
      },
      env
    );
    expect(b.id).not.toBe(a.id);
    expect(a.document_path.startsWith("org-a/")).toBe(true);
    expect(b.document_path.startsWith("org-b/")).toBe(true);
    await expect(readArchiveInboxFile(a.document_path, "org-b", env)).rejects.toThrow(
      /caller org segment/
    );
    const leakedObjectPath = a.original_path;
    await expect(readArchiveInboxFile(leakedObjectPath, "org-b", env)).rejects.toThrow(
      /caller org segment/
    );
    const replay = await ingestArchiveUpload(
      {
        filename: "b.pdf",
        bytes: Buffer.from("org-b-bytes"),
        orgId: "org-b",
        idempotencyKey: "same-key",
      },
      env
    );
    expect(replay.id).toBe(b.id);
  });

  it("stores extracted text beside the original", async () => {
    const env = await tempEnv();
    const ingested = await ingestArchiveUpload(
      { filename: "w2.pdf", bytes: Buffer.from("w2-bytes"), channel: "api", orgId: "local" },
      env
    );
    const stored = await storeArchiveExtraction(
      {
        documentPath: ingested.document_path,
        extractedText: "# W-2\n\nwages",
        orgId: "local",
      },
      env
    );
    expect(stored.extracted_path).toMatch(/extracted\.md$/);
    const extracted = await readFile(
      join(env.CLAWQL_IDP_ARCHIVE_ROOT!, stored.extracted_path!),
      "utf8"
    );
    expect(extracted).toContain("wages");
  });
});
