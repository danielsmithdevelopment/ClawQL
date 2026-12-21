import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  ingestArchiveUpload,
  readArchiveInboxFile,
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

  it("ingests bytes, reads them back, and is idempotent", async () => {
    const env = await tempEnv();
    const bytes = Buffer.from("%PDF-1.4 archive-fixture");
    const first = await ingestArchiveUpload(
      {
        filename: "tax return.pdf",
        bytes,
        channel: "web",
        idempotencyKey: "upload-1",
      },
      env
    );
    const second = await ingestArchiveUpload(
      {
        filename: "tax return.pdf",
        bytes,
        channel: "web",
        idempotencyKey: "upload-1",
      },
      env
    );
    expect(second.id).toBe(first.id);
    const read = await readArchiveInboxFile(first.document_path, env);
    expect(read.bytes.equals(bytes)).toBe(true);
    expect(first.document_path.startsWith("inbox/")).toBe(true);
  });

  it("stores extracted text beside the original", async () => {
    const env = await tempEnv();
    const ingested = await ingestArchiveUpload(
      { filename: "w2.pdf", bytes: Buffer.from("w2-bytes"), channel: "api" },
      env
    );
    const stored = await storeArchiveExtraction(
      {
        documentPath: ingested.document_path,
        extractedText: "# W-2\n\nwages",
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
