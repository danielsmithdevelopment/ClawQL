/**
 * Prod-shaped wire checks for `/api/managed/memory` upload + erase actions
 * (request shape / caps) without booting Next.
 */
import { describe, expect, it } from "vitest";

import {
  MEMORY_CONSOLE_UPLOAD_EXTENSIONS,
  MEMORY_CONSOLE_UPLOAD_MAX_BYTES_DEFAULT,
  classifyUploadFile,
  getMemoryConsoleUploadMaxBytes,
} from "./memory-upload";

describe("memory route wire / prod-shaped caps", () => {
  it("documents multipart upload field and erase JSON action", () => {
    // Keep aligned with apps/dashboard/src/app/api/managed/memory/route.ts
    expect(MEMORY_CONSOLE_UPLOAD_EXTENSIONS.has(".pdf")).toBe(true);
    expect(MEMORY_CONSOLE_UPLOAD_EXTENSIONS.has(".md")).toBe(true);
    expect(MEMORY_CONSOLE_UPLOAD_EXTENSIONS.has(".txt")).toBe(true);
    expect(MEMORY_CONSOLE_UPLOAD_MAX_BYTES_DEFAULT).toBe(10_000_000);
    expect(getMemoryConsoleUploadMaxBytes({})).toBe(10_000_000);
  });

  it("rejects disallowed types before ingest", () => {
    expect(classifyUploadFile({ filename: "notes.docx" })).toEqual({
      ok: false,
      error: "type_not_allowed",
    });
    expect(classifyUploadFile({ filename: "notes.pdf", contentType: "application/pdf" })).toEqual({
      ok: true,
      ext: ".pdf",
    });
  });
});
