/**
 * Prod-shaped wire checks for `/api/managed/memory` upload + erase actions
 * (request shape / caps) without booting Next.
 */
import { describe, expect, it } from "vitest";

import { managedRateLimitBudgets } from "@/lib/managed/rate-limit";

import {
  MEMORY_CONSOLE_UPLOAD_EXTENSIONS,
  MEMORY_CONSOLE_UPLOAD_MAX_BYTES_DEFAULT,
  MEMORY_CONSOLE_UPLOAD_MULTIPART_SLACK_BYTES,
  classifyUploadFile,
  getMemoryConsoleUploadMaxBytes,
  isContentLengthOverUploadCap,
} from "./memory-upload";

describe("memory route wire / prod-shaped caps", () => {
  it("documents multipart upload field and erase JSON action", () => {
    // Keep aligned with apps/dashboard/src/app/api/managed/memory/route.ts
    expect(MEMORY_CONSOLE_UPLOAD_EXTENSIONS.has(".pdf")).toBe(true);
    expect(MEMORY_CONSOLE_UPLOAD_EXTENSIONS.has(".docx")).toBe(true);
    expect(MEMORY_CONSOLE_UPLOAD_EXTENSIONS.has(".xlsx")).toBe(true);
    expect(MEMORY_CONSOLE_UPLOAD_EXTENSIONS.has(".pptx")).toBe(true);
    expect(MEMORY_CONSOLE_UPLOAD_EXTENSIONS.has(".md")).toBe(true);
    expect(MEMORY_CONSOLE_UPLOAD_EXTENSIONS.has(".txt")).toBe(true);
    expect(MEMORY_CONSOLE_UPLOAD_MAX_BYTES_DEFAULT).toBe(50 * 1024 * 1024);
    expect(getMemoryConsoleUploadMaxBytes({})).toBe(50 * 1024 * 1024);
  });

  it("uses the managed memory rate-limit route key", () => {
    const budgets = managedRateLimitBudgets("memory", {});
    expect(budgets.userPerMin).toBe(10);
    expect(budgets.ipPerMin).toBe(20);
  });

  it("early-rejects oversized Content-Length before formData", () => {
    const max = getMemoryConsoleUploadMaxBytes({});
    expect(
      isContentLengthOverUploadCap(String(max + MEMORY_CONSOLE_UPLOAD_MULTIPART_SLACK_BYTES + 1), max),
    ).toBe(true);
  });

  it("rejects disallowed types before ingest", () => {
    expect(classifyUploadFile({ filename: "notes.docx" }).ok).toBe(true);
    expect(classifyUploadFile({ filename: "installer.exe" })).toEqual({
      ok: false,
      error: "type_not_allowed",
    });
    expect(classifyUploadFile({ filename: "notes.pdf", contentType: "application/pdf" })).toEqual({
      ok: true,
      ext: ".pdf",
    });
  });
});
