/**
 * Console Memory upload BFF — ingest PDF / Markdown / text into the org vault
 * via clawql-memory ingest, with IFC/taint labels, page markers, original file
 * storage under `Documents/<sha256>.<ext>`, and an audit entry (T16).
 */
import { createHash, randomBytes } from "node:crypto";
import { access, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, extname, join, resolve, sep } from "node:path";

import { readJsonObjectFile, updateJsonObject } from "clawql-core";
import { DATA_LOCAL_ONLY_LABEL } from "clawql-core/data-policy";
import { syncMemoryDbFromDocuments } from "clawql-memory/db/memory-db";
import {
  CLAWQL_TAINTED_TAG as MEMORY_TAINTED_TAG,
  mergeTagsOnMarkdown,
  readIfcLabelsFromMarkdown,
  replaceIfcLabelsOnMarkdown,
} from "clawql-memory/edit/ifc-note-labels";
import { executeMemoryIngestCore } from "clawql-memory/ingest/ingest";
import { slugifyTitle } from "clawql-memory/ingest/slug";
import {
  convertViaDoclingEffect,
  extractOfficeDocumentSync,
  formatLocationMarkedText,
  formatPageMarkedText,
  OfficeDocumentError,
  resolveConfiguredDoclingBaseUrl,
  SCAN_DERIVED_TEXT_NOTICE,
  type OfficeExtractOptions,
} from "clawql-memory/recall/recall";
import { opaqueNoteIdForVaultPath } from "clawql-memory/visibility/admin-private";
import {
  canReadNoteMarkdown,
  noteAccessFromMarkdown,
} from "clawql-memory/visibility/can-read-note";
import { runWithVaultRoot } from "clawql-memory/vault/config";
import { updateProviderIndexPage } from "clawql-memory/vault/provider-index";
import {
  readVaultTextFile,
  withVaultWriteLock,
  writeVaultTextFileAtomic,
} from "clawql-memory/vault/utils";
import { Effect } from "effect";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";

import { enforceOrgPlanResource, releaseOrgMemory, reserveOrgDocument } from "clawql-payments";
import {
  CONVERTER_CONTAINER_EXTENSIONS,
  DOCUMENT_UPLOAD_MAX_BYTES,
  IMAGE_DOCUMENT_EXTENSIONS,
  isUnsafeInlineDocument,
  OFFICE_DOCUMENT_EXTENSIONS,
  SUPPORTED_DOCUMENT_EXTENSIONS,
  SUPPORTED_DOCUMENT_MIME_TYPES,
} from "@/lib/managed/document-upload-types";
import { hasActiveDocumentJobForHashEffect } from "@/lib/managed/live/document-job-hash-guard";
import { appendManagedAuditRuntimeEffect } from "@/lib/managed/live/impersonation";
import { CLAWQL_TAINTED_TAG } from "@/lib/managed/live/memory-vault";
import { inspectPdfPageCountIsolated } from "@/lib/managed/live/pdf-page-count-worker";
import { assertSessionBillingAdminEffect } from "@/lib/managed/live/team";
import {
  resolveDashboardManagedHomeEffect,
  resolveManagedStorePathEffect,
} from "@/lib/managed/org-home";
import type { ManagedSession } from "@/lib/managed/session";

/** Default per-file cap: 50 MB (T44 step 6). */
export const MEMORY_CONSOLE_UPLOAD_MAX_BYTES_DEFAULT = DOCUMENT_UPLOAD_MAX_BYTES;

/**
 * Multipart MIME overhead allowance when checking Content-Length before parse.
 * File bytes are capped separately after formData(); this only enables early 413.
 */
export const MEMORY_CONSOLE_UPLOAD_MULTIPART_SLACK_BYTES = 256 * 1024;

/** Console uploads are untrusted user files — stamp like MCP untrusted ingest. */
export const MEMORY_CONSOLE_UPLOAD_IFC_LABELS = [
  "source:untrusted-upload",
  "source:untrusted",
] as const;

export const MEMORY_CONSOLE_UPLOAD_FOLDER = "uploads";
export const MEMORY_CONSOLE_DOCUMENTS_FOLDER = "Documents";
export const MEMORY_CONSOLE_PAGE_IMAGES_FOLDER = "Documents/pages";
export const PDF_MIN_READABLE_CHARS = 32;
export const PDF_NEEDS_TEXT_RECOGNITION_STATUS = "Needs text recognition";
export const PDF_SCAN_CHAT_NOTICE = "This PDF is a scan and has not been read yet.";
export { SCAN_DERIVED_TEXT_NOTICE };

export const MEMORY_CONSOLE_UPLOAD_EXTENSIONS = SUPPORTED_DOCUMENT_EXTENSIONS;
export const MEMORY_CONSOLE_UPLOAD_MIME_TYPES = SUPPORTED_DOCUMENT_MIME_TYPES;

export type PdfExtractedPage = {
  readonly page: number;
  readonly text: string;
};

export type PdfExtractResult = {
  readonly pages: readonly PdfExtractedPage[];
  readonly truncated: boolean;
  readonly totalPages: number;
  readonly pagesRead: number;
};

export class PdfUploadError extends Error {
  readonly code: "pdf_corrupt" | "pdf_password_protected";
  constructor(code: "pdf_corrupt" | "pdf_password_protected", message: string) {
    super(message);
    this.name = "PdfUploadError";
    this.code = code;
  }
}

export type ManagedMemoryUploadRecord = {
  readonly id: string;
  readonly file: string;
  readonly meta: string;
  readonly addedBy: string;
  /** Stable principal that uploaded this note — erase ACL (uploader OR billing admin). */
  readonly uploaderUserId: string;
  readonly pipeline: string;
  readonly added: string;
  readonly status: string;
  readonly tone: "ok" | "warn" | "danger" | "neutral";
  readonly source: "people" | "agents" | "connections";
  /** Vault-relative note path (Memory/uploads/…). */
  readonly notePath: string;
  readonly labels: readonly string[];
  readonly erased?: boolean;
  readonly sizeBytes: number;
  readonly contentType: string;
  /** T16: content-addressed original file under org folder (`Documents/<sha256>.<ext>`). */
  readonly originalPath?: string;
  readonly sha256?: string;
  readonly needsTextRecognition?: boolean;
  readonly truncated?: boolean;
  readonly pagesRead?: number;
  readonly totalPages?: number;
  readonly notice?: string;
  /** T43 visibility captured at upload time ("org" | "private"). */
  readonly visibility?: "org" | "private";
  /** T44: true when any text came from a scan or unreadable scan pages were detected. */
  readonly fromScan?: boolean;
  /** T44: 1-based page numbers that could not be read (never fabricated). */
  readonly unreadablePages?: readonly number[];
  /** T44: count of stored scan page pictures under `Documents/pages/<sha256>/`. */
  readonly pageImageCount?: number;
  /** T44: unit label for pages/slides/sheets/sections. */
  readonly unitLabel?: "pages" | "slides" | "sheets" | "sections";
  /** T24: true when marked `data:local-only`. */
  readonly localOnly?: boolean;
  /** T44: background conversion job id when uploaded through the job queue. */
  readonly jobId?: string;
};

type UploadStore = {
  version: 1;
  uploads: ManagedMemoryUploadRecord[];
  updatedAt: string;
};

export function getMemoryConsoleUploadMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.CLAWQL_CONSOLE_MEMORY_UPLOAD_MAX_BYTES?.trim();
  if (!raw) return MEMORY_CONSOLE_UPLOAD_MAX_BYTES_DEFAULT;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : MEMORY_CONSOLE_UPLOAD_MAX_BYTES_DEFAULT;
}

/** Preserve Unicode letters/numbers while stripping path separators, control chars, and leading dots. */
export function normalizeUploadFilename(name: string): string {
  const base = basename(name.replace(/\\/g, "/")).trim();
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f/\\]+/g, "_")
    .replace(/[^\p{L}\p{N}.\- ()[\]_]+/gu, "_")
    .replace(/^\.+/, "")
    .slice(0, 180)
    .trim();
  return cleaned || "upload";
}

export function classifyUploadFile(input: {
  readonly filename: string;
  readonly contentType?: string | null;
}): { ok: true; ext: string } | { ok: false; error: string } {
  const filename = normalizeUploadFilename(input.filename);
  const ext = extname(filename).toLowerCase();
  if (!MEMORY_CONSOLE_UPLOAD_EXTENSIONS.has(ext)) {
    return {
      ok: false,
      error: "type_not_allowed",
    };
  }
  const mime = (input.contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (mime && !MEMORY_CONSOLE_UPLOAD_MIME_TYPES.has(mime)) {
    return { ok: false, error: "type_not_allowed" };
  }
  return { ok: true, ext };
}

/** Cap PDF pages processed per upload (blocks huge tiny-page bombs within the 10 MB size cap). */
export const MEMORY_CONSOLE_PDF_MAX_PAGES_DEFAULT = 500;

/** Wall-clock budget for pdfjs extraction (ms). */
export const MEMORY_CONSOLE_PDF_EXTRACT_TIMEOUT_MS_DEFAULT = 30_000;

export function getMemoryConsolePdfMaxPages(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.CLAWQL_CONSOLE_MEMORY_PDF_MAX_PAGES?.trim();
  if (!raw) return MEMORY_CONSOLE_PDF_MAX_PAGES_DEFAULT;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1) return MEMORY_CONSOLE_PDF_MAX_PAGES_DEFAULT;
  return Math.min(n, 5_000);
}

export function getMemoryConsolePdfExtractTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.CLAWQL_CONSOLE_MEMORY_PDF_EXTRACT_TIMEOUT_MS?.trim();
  if (!raw) return MEMORY_CONSOLE_PDF_EXTRACT_TIMEOUT_MS_DEFAULT;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1_000) return MEMORY_CONSOLE_PDF_EXTRACT_TIMEOUT_MS_DEFAULT;
  return Math.min(n, 120_000);
}

function pageItemsToLines(items: readonly unknown[]): string {
  const lines: string[] = [];
  let current = "";
  let lastY: number | null = null;

  for (const raw of items) {
    if (!raw || typeof raw !== "object" || !("str" in raw)) continue;
    const item = raw as {
      str?: unknown;
      hasEOL?: unknown;
      transform?: unknown;
    };
    const str = typeof item.str === "string" ? item.str : "";
    const y =
      Array.isArray(item.transform) && typeof item.transform[5] === "number"
        ? item.transform[5]
        : null;

    if (lastY !== null && y !== null && Math.abs(y - lastY) > 2) {
      if (current.trim()) lines.push(current.trimEnd());
      current = "";
    }
    if (str.length > 0) {
      if (current.length > 0 && !current.endsWith(" ") && !str.startsWith(" ")) {
        current += " ";
      }
      current += str;
    }
    if (item.hasEOL === true) {
      if (current.trim()) lines.push(current.trimEnd());
      current = "";
      lastY = null;
    } else if (y !== null) {
      lastY = y;
    }
  }
  if (current.trim()) lines.push(current.trimEnd());
  return lines
    .join("\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function classifyPdfLoadError(cause: unknown): PdfUploadError {
  const name =
    cause && typeof cause === "object" && "name" in cause
      ? String((cause as { name?: unknown }).name ?? "")
      : "";
  const message = cause instanceof Error ? cause.message : String(cause ?? "");
  if (
    name === "PasswordException" ||
    /password|encrypted|need a password|incorrect password/i.test(message)
  ) {
    return new PdfUploadError(
      "pdf_password_protected",
      "This PDF is password-protected and could not be read."
    );
  }
  return new PdfUploadError("pdf_corrupt", "This PDF file is damaged and could not be read.");
}

/**
 * Extract page-structured plaintext from a PDF via pdfjs-dist while keeping line breaks.
 * Caps pages and wall-clock time so huge PDFs cannot tie up the server.
 */
export async function extractPdfPlaintext(
  bytes: Uint8Array,
  opts?: {
    readonly maxPages?: number;
    readonly timeoutMs?: number;
    readonly nowMs?: () => number;
  }
): Promise<PdfExtractResult> {
  const maxPages = opts?.maxPages ?? getMemoryConsolePdfMaxPages();
  const timeoutMs = opts?.timeoutMs ?? getMemoryConsolePdfExtractTimeoutMs();
  const now = opts?.nowMs ?? Date.now;
  const deadline = now() + timeoutMs;

  // pdfjs rejects Node Buffer (a Uint8Array subclass); always pass a plain copy.
  const data = new Uint8Array(bytes.byteLength);
  data.set(bytes);
  const loadingTask = getDocument({
    data,
    useSystemFonts: true,
    isEvalSupported: false,
    useWorkerFetch: false,
    disableFontFace: true,
  });
  let pdf: Awaited<typeof loadingTask.promise>;
  try {
    pdf = await loadingTask.promise;
  } catch (cause) {
    throw classifyPdfLoadError(cause);
  }
  try {
    const totalPages = pdf.numPages;
    const pageLimit = Math.min(totalPages, Math.max(0, maxPages));
    const pages: PdfExtractedPage[] = [];
    let pagesRead = 0;
    let timedOut = false;

    for (let pageNum = 1; pageNum <= pageLimit; pageNum += 1) {
      if (now() > deadline) {
        timedOut = true;
        break;
      }
      const page = await pdf.getPage(pageNum);
      const content = await page.getTextContent();
      const text = pageItemsToLines(content.items);
      pagesRead = pageNum;
      pages.push({ page: pageNum, text });
    }

    const truncated = totalPages > pageLimit || timedOut;
    return {
      pages,
      truncated,
      totalPages,
      pagesRead,
    };
  } finally {
    await pdf.destroy();
  }
}

export type BytesToIngestResult = {
  readonly text: string;
  readonly needsTextRecognition: boolean;
  readonly truncated: boolean;
  readonly pagesRead?: number;
  readonly totalPages?: number;
  readonly unitLabel?: "pages" | "slides" | "sheets" | "sections";
  readonly fromScan?: boolean;
  readonly unreadablePages?: readonly number[];
  readonly pageImages?: ReadonlyArray<{ readonly page: number; readonly pngBytes: Uint8Array }>;
  readonly notice?: string;
};

export const ISOLATED_CONVERTER_REQUIRED_ERROR =
  "isolated_converter_required: Document reading requires an isolated converter container (DOCLING_BASE_URL).";

/**
 * In hosted multi-tenant mode, untrusted PDF, Office, and image files must NEVER
 * unpack inside the Next.js console process — they require `DOCLING_BASE_URL`.
 */
export function isIsolatedConverterRequired(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.CLAWQL_REQUIRE_ISOLATED_CONVERTER === "1") return true;
  if (env.CLAWQL_ALLOW_INPROCESS_CONVERTER === "1") return false;
  if (env.CLAWQL_E2E_HARNESS === "1") return false;
  return (
    env.CLAWQL_CONSOLE_SURFACE === "managed" &&
    env.CLAWQL_MANAGED_MULTI_TENANT === "1" &&
    (env.NODE_ENV === "production" || env.CLAWQL_HOSTED_BILLING === "1")
  );
}

const OLE2_MAGIC_HEADER = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1] as const;

function hasOle2Header(bytes: Uint8Array): boolean {
  if (bytes.byteLength < OLE2_MAGIC_HEADER.length) return false;
  for (let i = 0; i < OLE2_MAGIC_HEADER.length; i++) {
    if (bytes[i] !== OLE2_MAGIC_HEADER[i]) return false;
  }
  return true;
}

function mimeForExt(ext: string): string {
  switch (ext) {
    case ".pdf":
      return "application/pdf";
    case ".docx":
      return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    case ".xlsx":
      return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    case ".pptx":
      return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".tif":
    case ".tiff":
      return "image/tiff";
    default:
      return "application/octet-stream";
  }
}

export const PDF_DOCLING_BATCH_SIZE_DEFAULT = 10;

export type PdfBatchProgress = {
  readonly pagesProcessed: number;
  readonly totalPages: number;
  readonly completedPages: ReadonlyArray<{
    readonly page: number;
    readonly text: string;
    readonly fromScan: boolean;
  }>;
  readonly unreadablePages: readonly number[];
  /** 1-based page numbers whose page pictures were durably persisted for this job. */
  readonly savedPageImageNumbers?: readonly number[];
};

export function getPdfDoclingBatchSize(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.CLAWQL_DOCLING_PDF_BATCH_SIZE?.trim();
  if (!raw) return PDF_DOCLING_BATCH_SIZE_DEFAULT;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 1 && n <= 100 ? n : PDF_DOCLING_BATCH_SIZE_DEFAULT;
}

function groupContiguousPageRanges(pages: readonly number[]): Array<readonly [number, number]> {
  const sorted = [...new Set(pages.filter((p) => Number.isFinite(p) && p >= 1))].sort(
    (a, b) => a - b
  );
  if (sorted.length === 0) return [];
  const ranges: Array<readonly [number, number]> = [];
  let start = sorted[0]!;
  let prev = start;
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i]!;
    if (cur === prev + 1) {
      prev = cur;
    } else {
      ranges.push([start, prev]);
      start = cur;
      prev = cur;
    }
  }
  ranges.push([start, prev]);
  return ranges;
}

export async function bytesToIngestDetails(input: {
  readonly ext: string;
  readonly filename: string;
  readonly bytes: Uint8Array;
  readonly maxPages?: number;
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
  readonly officeOptions?: OfficeExtractOptions;
  readonly doclingFetchImpl?: typeof fetch;
  /** Optional batch size override (default 10 pages per Docling call). */
  readonly doclingBatchSize?: number;
  /** Optional saved batch progress when resuming an interrupted long-PDF job. */
  readonly resumeProgress?: PdfBatchProgress;
  /**
   * Called BEFORE `onBatchProgress` to durably persist rendered page pictures for the batch
   * so a crash between picture save and progress save never loses pictures (Item #2).
   */
  readonly onSaveBatchPageImages?: (
    batchPageImages: ReadonlyArray<{ readonly page: number; readonly pngBytes: Uint8Array }>
  ) => Promise<void> | void;
  /** Called AFTER `onSaveBatchPageImages` so durable jobs commit progress & renew lease. */
  readonly onBatchProgress?: (
    progress: PdfBatchProgress,
    batchPageImages: ReadonlyArray<{ readonly page: number; readonly pngBytes: Uint8Array }>
  ) => Promise<void> | void;
  /** Optional loader restoring page pictures saved by earlier batches before a restart. */
  readonly loadRestoredPageImages?: () => Promise<
    ReadonlyArray<{ readonly page: number; readonly pngBytes: Uint8Array }>
  >;
  /** Optional PDF page count inspector override (tests). */
  readonly inspectPageCountImpl?: (bytes: Uint8Array) => Promise<number | null>;
}): Promise<BytesToIngestResult> {
  const env = input.env ?? process.env;
  const doclingUrl = resolveConfiguredDoclingBaseUrl(env);

  if (
    CONVERTER_CONTAINER_EXTENSIONS.has(input.ext) &&
    !doclingUrl &&
    isIsolatedConverterRequired(env)
  ) {
    throw new Error(ISOLATED_CONVERTER_REQUIRED_ERROR);
  }

  // Image uploads (PNG, JPEG, TIFF): always OCR through our isolated Docling container.
  if (IMAGE_DOCUMENT_EXTENSIONS.has(input.ext)) {
    if (doclingUrl) {
      const docling = await Effect.runPromise(
        convertViaDoclingEffect({
          filename: input.filename,
          bytes: input.bytes,
          contentType: mimeForExt(input.ext),
          doOcr: true,
          env,
          timeoutMs: input.timeoutMs,
          signal: input.signal,
          fetchImpl: input.doclingFetchImpl,
        })
      );
      if (!docling.ok && docling.error && docling.error !== "docling_no_text") {
        throw new Error(`Document converter error (${docling.error}).`);
      }
      const readableChars = docling.pages
        .map((p) => p.text)
        .join("")
        .replace(/\s+/g, "").length;
      const pageImages: Array<{ readonly page: number; readonly pngBytes: Uint8Array }> = [];
      for (const p of docling.pages) {
        if (p.imagePngBase64) {
          pageImages.push({
            page: p.page,
            pngBytes: new Uint8Array(Buffer.from(p.imagePngBase64, "base64")),
          });
        }
      }
      if (pageImages.length === 0 && input.ext === ".png") {
        pageImages.push({ page: 1, pngBytes: input.bytes });
      }
      if (readableChars === 0) {
        const unreadable = docling.unreadablePages.length > 0 ? docling.unreadablePages : [1];
        const stub = [
          `Image upload: ${input.filename}`,
          `Size: ${input.bytes.byteLength} bytes`,
          "This image is a scan and no readable text was found.",
          SCAN_DERIVED_TEXT_NOTICE,
          `Could not read page(s): ${unreadable.join(", ")}.`,
        ].join("\n");
        return {
          text: stub,
          needsTextRecognition: true,
          truncated: false,
          pagesRead: docling.totalPages || 1,
          totalPages: docling.totalPages || 1,
          unitLabel: "pages",
          fromScan: true,
          unreadablePages: unreadable,
          ...(pageImages.length > 0 ? { pageImages } : {}),
          notice: SCAN_DERIVED_TEXT_NOTICE,
        };
      }
      const markedBase = formatPageMarkedText(
        docling.pages.map((p) => ({
          page: p.page,
          text: `${SCAN_DERIVED_TEXT_NOTICE}\n${p.text}`,
        }))
      );
      const unreadableNotice =
        docling.unreadablePages.length > 0
          ? `Could not read page(s): ${docling.unreadablePages.join(", ")}.`
          : undefined;
      const text = [SCAN_DERIVED_TEXT_NOTICE, unreadableNotice, markedBase]
        .filter(Boolean)
        .join("\n\n");
      return {
        text,
        needsTextRecognition: false,
        truncated: false,
        pagesRead: docling.pages.length,
        totalPages: docling.totalPages || docling.pages.length,
        unitLabel: "pages",
        fromScan: true,
        ...(docling.unreadablePages.length > 0 ? { unreadablePages: docling.unreadablePages } : {}),
        ...(pageImages.length > 0 ? { pageImages } : {}),
        notice: [SCAN_DERIVED_TEXT_NOTICE, unreadableNotice].filter(Boolean).join(" "),
      };
    }

    // Local unconfigured dev/test fallback for images: honest Needs text recognition, never fabricates text.
    const stub = [
      `Image upload: ${input.filename}`,
      `Size: ${input.bytes.byteLength} bytes`,
      "This image requires OCR (configure DOCLING_BASE_URL).",
      SCAN_DERIVED_TEXT_NOTICE,
    ].join("\n");
    return {
      text: stub,
      needsTextRecognition: true,
      truncated: false,
      pagesRead: 1,
      totalPages: 1,
      unitLabel: "pages",
      fromScan: true,
      unreadablePages: [1],
      ...(input.ext === ".png" ? { pageImages: [{ page: 1, pngBytes: input.bytes }] } : {}),
      notice: SCAN_DERIVED_TEXT_NOTICE,
    };
  }

  // Office documents (.docx, .xlsx, .pptx): route through isolated Docling container when configured!
  if (OFFICE_DOCUMENT_EXTENSIONS.has(input.ext)) {
    if (hasOle2Header(input.bytes)) {
      throw new OfficeDocumentError(
        "password_protected",
        "This Office file is password-protected or uses an encrypted legacy container and could not be read."
      );
    }

    if (doclingUrl) {
      const docling = await Effect.runPromise(
        convertViaDoclingEffect({
          filename: input.filename,
          bytes: input.bytes,
          contentType: mimeForExt(input.ext),
          doOcr: false,
          env,
          timeoutMs: input.timeoutMs,
          signal: input.signal,
          fetchImpl: input.doclingFetchImpl,
        })
      );
      if (!docling.ok) {
        throw new Error(`Document converter failed (${docling.error ?? "no_text"}).`);
      }

      if (input.ext === ".docx" && docling.sections && docling.sections.length > 0) {
        return {
          text: formatLocationMarkedText(
            docling.sections.map((s) => ({
              kind: "heading" as const,
              heading: s.heading,
              text: s.text,
            }))
          ),
          needsTextRecognition: false,
          truncated: false,
          pagesRead: docling.sections.length,
          totalPages: docling.sections.length,
          unitLabel: "sections",
        };
      }

      if (input.ext === ".pptx") {
        return {
          text: formatLocationMarkedText(
            docling.pages.map((p) => ({
              kind: "slide" as const,
              slide: p.page,
              text: p.text,
            }))
          ),
          needsTextRecognition: false,
          truncated: false,
          pagesRead: docling.pages.length,
          totalPages: docling.totalPages || docling.pages.length,
          unitLabel: "slides",
        };
      }

      if (input.ext === ".xlsx") {
        if (docling.sheetRows && docling.sheetRows.length > 0) {
          const uniqueSheets = new Set(docling.sheetRows.map((r) => r.sheet));
          return {
            text: formatLocationMarkedText(
              docling.sheetRows.map((r) => ({
                kind: "sheet_row" as const,
                sheet: r.sheet,
                row: r.row,
                text: r.text,
              }))
            ),
            needsTextRecognition: false,
            truncated: false,
            pagesRead: uniqueSheets.size,
            totalPages: Math.max(uniqueSheets.size, docling.totalPages || uniqueSheets.size),
            unitLabel: "sheets",
          };
        }
        const rowMarkers: Array<{
          readonly kind: "sheet_row";
          readonly sheet: string;
          readonly row: number;
          readonly text: string;
        }> = [];
        for (const p of docling.pages) {
          const lines = p.text
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean);
          lines.forEach((line, idx) => {
            rowMarkers.push({
              kind: "sheet_row",
              sheet: `Sheet${p.page}`,
              row: idx + 1,
              text: line,
            });
          });
        }
        return {
          text: formatLocationMarkedText(rowMarkers),
          needsTextRecognition: false,
          truncated: false,
          pagesRead: docling.pages.length,
          totalPages: docling.totalPages || docling.pages.length,
          unitLabel: "sheets",
        };
      }

      return {
        text: formatPageMarkedText(docling.pages.map((p) => ({ page: p.page, text: p.text }))),
        needsTextRecognition: false,
        truncated: false,
        pagesRead: docling.pages.length,
        totalPages: docling.totalPages || docling.pages.length,
        unitLabel: "sections",
      };
    }

    // Unconfigured single-host local dev / unit-test fallback (never runs in hosted mode).
    const office = extractOfficeDocumentSync({
      ext: input.ext as ".docx" | ".xlsx" | ".pptx",
      bytes: input.bytes,
      options: {
        ...input.officeOptions,
        timeoutMs: input.timeoutMs ?? input.officeOptions?.timeoutMs,
      },
    });
    return {
      text: office.markedText,
      needsTextRecognition: false,
      truncated: office.truncated,
      pagesRead: office.unitCount,
      totalPages: office.totalUnits,
      unitLabel: office.unitLabel,
      ...(office.notice ? { notice: office.notice } : {}),
    };
  }

  // PDF uploads: route through isolated Docling container whenever DOCLING_BASE_URL is configured.
  // Uses batched `page_range` (default 10 pages/call) with incremental progress callbacks AND
  // two-pass scan detection: Pass 1 `do_ocr=false` extracts native text cleanly (so normal text
  // pages with company logos are NEVER flagged as scans); Pass 2 `do_ocr=true` runs ONLY on
  // pages yielding < PDF_MIN_READABLE_CHARS and marks ONLY those OCR'd pages with the scan notice.
  if (input.ext === ".pdf") {
    if (doclingUrl) {
      const pageLimit = input.maxPages ?? MEMORY_CONSOLE_PDF_MAX_PAGES_DEFAULT;
      const batchSize = Math.max(1, input.doclingBatchSize ?? getPdfDoclingBatchSize(env));
      const inspectFn = input.inspectPageCountImpl ?? inspectPdfPageCountIsolated;
      const detectedPages = await inspectFn(input.bytes);
      const totalPagesKnown = detectedPages ?? input.resumeProgress?.totalPages ?? null;
      const maxEndPage =
        totalPagesKnown !== null ? Math.min(totalPagesKnown, pageLimit) : pageLimit;

      const completedByPage = new Map<
        number,
        { readonly page: number; readonly text: string; readonly fromScan: boolean }
      >();
      const unreadableSet = new Set<number>();
      const pageImagesByPage = new Map<number, Uint8Array>();
      const savedPageImageNumbers = new Set<number>(
        input.resumeProgress?.savedPageImageNumbers ?? []
      );

      if (input.resumeProgress) {
        for (const p of input.resumeProgress.completedPages) {
          completedByPage.set(p.page, p);
        }
        for (const u of input.resumeProgress.unreadablePages) {
          unreadableSet.add(u);
        }
      }

      const processOneBatch = async (
        range: readonly [number, number]
      ): Promise<{
        readonly pastEof: boolean;
        readonly reachedFinalPage: boolean;
        readonly effectiveEnd: number;
        readonly totalPagesFromDocling: number;
        readonly batchImages: Array<{ readonly page: number; readonly pngBytes: Uint8Array }>;
      }> => {
        const batchImages: Array<{ readonly page: number; readonly pngBytes: Uint8Array }> = [];
        // Pass 1: fast native PDF text extraction (`doOcr: false`).
        const pass1 = await Effect.runPromise(
          convertViaDoclingEffect({
            filename: input.filename,
            bytes: input.bytes,
            contentType: "application/pdf",
            doOcr: false,
            pageRange: range,
            env,
            timeoutMs: input.timeoutMs,
            signal: input.signal,
            fetchImpl: input.doclingFetchImpl,
          })
        );
        if (
          pass1.pastEndOfDocument ||
          pass1.error === "docling_past_eof" ||
          (range[0] > 1 && pass1.declaredPageCount === 0 && pass1.pages.length === 0)
        ) {
          return {
            pastEof: true,
            reachedFinalPage: true,
            effectiveEnd: range[0] - 1,
            totalPagesFromDocling: range[0] - 1,
            batchImages,
          };
        }
        if (!pass1.ok && pass1.error && pass1.error !== "docling_no_text") {
          throw new Error(`Document converter error (${pass1.error}).`);
        }

        const pass1ByPage = new Map(pass1.pages.map((p) => [p.page, p]));
        const batchStart = range[0];
        // When `pageCount === null` (fallback batching), Docling's `maxDeclaredPage` tells us
        // the exact last page in a partial final batch (e.g. pages 1..2 of [1,10] or 11..12 of [11,20]).
        const declaredEnd =
          typeof pass1.maxDeclaredPage === "number" &&
          pass1.maxDeclaredPage >= batchStart &&
          pass1.maxDeclaredPage < range[1]
            ? pass1.maxDeclaredPage
            : range[1];
        const batchEnd = totalPagesKnown !== null ? range[1] : declaredEnd;
        const noTextPages: number[] = [];

        for (let p = batchStart; p <= batchEnd; p++) {
          const hit = pass1ByPage.get(p);
          const readableLen = hit ? hit.text.replace(/\s+/g, "").length : 0;
          if (hit && readableLen >= PDF_MIN_READABLE_CHARS) {
            // Normal native text page (even if it contains a company logo!) -> NOT a scan!
            completedByPage.set(p, { page: p, text: hit.text, fromScan: false });
            unreadableSet.delete(p);
          } else {
            noTextPages.push(p);
          }
        }

        // Pass 2: run OCR (`doOcr: true`) ONLY on pages that had no embedded text in Pass 1.
        for (const subRange of groupContiguousPageRanges(noTextPages)) {
          const pass2 = await Effect.runPromise(
            convertViaDoclingEffect({
              filename: input.filename,
              bytes: input.bytes,
              contentType: "application/pdf",
              doOcr: true,
              pageRange: subRange,
              env,
              timeoutMs: input.timeoutMs,
              signal: input.signal,
              fetchImpl: input.doclingFetchImpl,
            })
          );
          if (pass2.pastEndOfDocument || pass2.error === "docling_past_eof") {
            continue;
          }
          if (!pass2.ok && pass2.error && pass2.error !== "docling_no_text") {
            throw new Error(`Document converter error (${pass2.error}).`);
          }
          const pass2ByPage = new Map(pass2.pages.map((p) => [p.page, p]));
          for (let p = subRange[0]; p <= subRange[1]; p++) {
            const ocr = pass2ByPage.get(p);
            if (ocr && ocr.text.replace(/\s+/g, "").length > 0) {
              completedByPage.set(p, { page: p, text: ocr.text, fromScan: true });
              unreadableSet.delete(p);
              if (ocr.imagePngBase64) {
                const pngBytes = new Uint8Array(Buffer.from(ocr.imagePngBase64, "base64"));
                pageImagesByPage.set(p, pngBytes);
                savedPageImageNumbers.add(p);
                batchImages.push({ page: p, pngBytes });
              }
            } else {
              unreadableSet.add(p);
            }
          }
        }

        return {
          pastEof: false,
          reachedFinalPage: totalPagesKnown === null && batchEnd < range[1],
          effectiveEnd: batchEnd,
          totalPagesFromDocling: Math.max(pass1.totalPages, batchEnd),
          batchImages,
        };
      };

      let observedTotalPages = totalPagesKnown ?? 0;

      // Always batch in `batchSize` (default 10) page windows — even when `pageCount === null`
      // (Item #1a fallback batching stops cleanly at the first partial or past-EOF batch!).
      const resumeFrom = Math.max(0, input.resumeProgress?.pagesProcessed ?? 0);
      for (let start = resumeFrom + 1; start <= maxEndPage; start += batchSize) {
        if (input.signal?.aborted) {
          throw new Error("job_cancelled");
        }
        const end = Math.min(maxEndPage, start + batchSize - 1);
        const batchMeta = await processOneBatch([start, end]);
        if (batchMeta.pastEof) {
          if (observedTotalPages === 0 || observedTotalPages > start - 1) {
            observedTotalPages = Math.max(observedTotalPages, start - 1);
          }
          break;
        }
        if (batchMeta.totalPagesFromDocling > observedTotalPages) {
          observedTotalPages = batchMeta.totalPagesFromDocling;
        }
        // Item #2: Persist rendered page pictures STRICTLY BEFORE committing progress!
        if (batchMeta.batchImages.length > 0 && input.onSaveBatchPageImages) {
          await input.onSaveBatchPageImages(batchMeta.batchImages);
        }
        if (input.onBatchProgress) {
          await input.onBatchProgress(
            {
              pagesProcessed: batchMeta.effectiveEnd,
              totalPages: observedTotalPages || batchMeta.effectiveEnd,
              completedPages: [...completedByPage.values()].sort((a, b) => a.page - b.page),
              unreadablePages: [...unreadableSet].sort((a, b) => a - b),
              savedPageImageNumbers: [...savedPageImageNumbers].sort((a, b) => a - b),
            },
            batchMeta.batchImages
          );
        }
        if (batchMeta.reachedFinalPage) {
          observedTotalPages = batchMeta.effectiveEnd;
          break;
        }
      }

      // Merge any durably saved page pictures from earlier batches (e.g. before a server restart).
      if (input.loadRestoredPageImages) {
        const restored = await input.loadRestoredPageImages();
        for (const img of restored) {
          if (!pageImagesByPage.has(img.page)) {
            pageImagesByPage.set(img.page, img.pngBytes);
          }
        }
      }
      const pageImages = [...pageImagesByPage.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([page, pngBytes]) => ({ page, pngBytes }));

      const finalTotalPages =
        observedTotalPages ||
        Math.max(...[...completedByPage.keys(), ...unreadableSet.values(), 0]);
      const truncated = finalTotalPages > pageLimit;
      const keptPages = [...completedByPage.values()]
        .filter((p) => p.page <= pageLimit)
        .sort((a, b) => a.page - b.page);
      const unreadablePages = [...unreadableSet]
        .filter((p) => p <= pageLimit)
        .sort((a, b) => a - b);

      const readableChars = keptPages
        .map((p) => p.text)
        .join("")
        .replace(/\s+/g, "").length;
      const truncationNotice =
        truncated && finalTotalPages > 0
          ? `Read pages 1–${pageLimit} of ${finalTotalPages} (page limit reached).`
          : undefined;

      if (readableChars < PDF_MIN_READABLE_CHARS) {
        const stub = [
          `PDF upload: ${input.filename}`,
          `Size: ${input.bytes.byteLength} bytes`,
          PDF_SCAN_CHAT_NOTICE,
          SCAN_DERIVED_TEXT_NOTICE,
          ...(unreadablePages.length > 0
            ? [`Could not read page(s): ${unreadablePages.join(", ")}.`]
            : []),
        ].join("\n");
        return {
          text: stub,
          needsTextRecognition: true,
          truncated,
          pagesRead: Math.min(finalTotalPages, pageLimit),
          totalPages: finalTotalPages,
          unitLabel: "pages",
          fromScan: true,
          unreadablePages,
          ...(pageImages.length > 0 ? { pageImages } : {}),
          notice: [PDF_SCAN_CHAT_NOTICE, truncationNotice].filter(Boolean).join(" "),
        };
      }

      // Mark ONLY pages that actually came from Pass 2 OCR with SCAN_DERIVED_TEXT_NOTICE!
      const markedBase = formatPageMarkedText(
        keptPages.map((p) => ({
          page: p.page,
          text: p.fromScan ? `${SCAN_DERIVED_TEXT_NOTICE}\n${p.text}` : p.text,
        }))
      );
      const anyPageFromScan = keptPages.some((p) => p.fromScan) || unreadablePages.length > 0;
      const unreadableNotice =
        unreadablePages.length > 0
          ? `Could not read page(s): ${unreadablePages.join(", ")}.`
          : undefined;
      const scanBanner = anyPageFromScan ? SCAN_DERIVED_TEXT_NOTICE : undefined;
      const marked = [scanBanner, unreadableNotice, markedBase].filter(Boolean).join("\n\n");
      const noticeParts = [scanBanner, unreadableNotice, truncationNotice].filter(Boolean);
      return {
        text: marked,
        needsTextRecognition: false,
        truncated,
        pagesRead: Math.min(finalTotalPages || keptPages.length, pageLimit),
        totalPages: finalTotalPages || keptPages.length,
        unitLabel: "pages",
        ...(anyPageFromScan ? { fromScan: true } : {}),
        ...(unreadablePages.length > 0 ? { unreadablePages } : {}),
        ...(pageImages.length > 0 ? { pageImages } : {}),
        ...(noticeParts.length > 0 ? { notice: noticeParts.join(" ") } : {}),
      };
    }

    // Unconfigured single-host local dev / unit-test fallback (never runs in hosted mode).
    const extracted = await extractPdfPlaintext(input.bytes, {
      maxPages: input.maxPages,
      timeoutMs: input.timeoutMs,
    });
    const truncationNotice =
      extracted.truncated && extracted.totalPages > 0
        ? extracted.pagesRead > 0
          ? `Read pages 1–${extracted.pagesRead} of ${extracted.totalPages} (page limit reached).`
          : `Read 0 of ${extracted.totalPages} pages (limit reached).`
        : undefined;

    const unreadablePages = extracted.pages
      .filter((p) => p.text.replace(/\s+/g, "").length < PDF_MIN_READABLE_CHARS)
      .map((p) => p.page);

    const readableChars = extracted.pages
      .map((p) => p.text)
      .join("")
      .replace(/\s+/g, "").length;

    if (readableChars < PDF_MIN_READABLE_CHARS) {
      const partial = extracted.pages
        .map((p) => p.text)
        .filter(Boolean)
        .join("\n")
        .trim();
      const stub = [
        `PDF upload: ${input.filename}`,
        `Size: ${input.bytes.byteLength} bytes`,
        PDF_SCAN_CHAT_NOTICE,
        SCAN_DERIVED_TEXT_NOTICE,
        ...(unreadablePages.length > 0
          ? [`Could not read page(s): ${unreadablePages.join(", ")}.`]
          : []),
        ...(partial ? [`Partial text: ${partial}`] : []),
      ].join("\n");
      const notices = [PDF_SCAN_CHAT_NOTICE, truncationNotice].filter(Boolean);
      return {
        text: stub,
        needsTextRecognition: true,
        truncated: extracted.truncated,
        pagesRead: extracted.pagesRead,
        totalPages: extracted.totalPages,
        unitLabel: "pages",
        fromScan: true,
        unreadablePages,
        notice: notices.join(" "),
      };
    }

    const nonEmptyPages = extracted.pages.filter((p) => p.text.trim().length > 0);
    const markedBase = formatPageMarkedText(nonEmptyPages);
    const unreadableNotice =
      unreadablePages.length > 0
        ? `Could not read page(s): ${unreadablePages.join(", ")}.`
        : undefined;
    const scanBanner = unreadablePages.length > 0 ? SCAN_DERIVED_TEXT_NOTICE : undefined;
    const marked = [scanBanner, unreadableNotice, markedBase].filter(Boolean).join("\n\n");
    const noticeParts = [scanBanner, unreadableNotice, truncationNotice].filter(Boolean);
    return {
      text: marked,
      needsTextRecognition: false,
      truncated: extracted.truncated,
      pagesRead: extracted.pagesRead,
      totalPages: extracted.totalPages,
      unitLabel: "pages",
      ...(unreadablePages.length > 0 ? { fromScan: true, unreadablePages } : {}),
      ...(noticeParts.length > 0 ? { notice: noticeParts.join(" ") } : {}),
    };
  }

  return {
    text: new TextDecoder("utf-8", { fatal: false }).decode(input.bytes).replace(/^\uFEFF/, ""),
    needsTextRecognition: false,
    truncated: false,
  };
}

export async function bytesToIngestText(input: {
  readonly ext: string;
  readonly filename: string;
  readonly bytes: Uint8Array;
}): Promise<string> {
  const details = await bytesToIngestDetails(input);
  return details.text;
}

/** True when Content-Length (whole body) clearly exceeds the per-file cap + multipart slack. */
export function isContentLengthOverUploadCap(
  contentLengthHeader: string | null,
  maxBytes: number,
  slackBytes: number = MEMORY_CONSOLE_UPLOAD_MULTIPART_SLACK_BYTES
): boolean {
  if (contentLengthHeader == null || contentLengthHeader.trim() === "") return false;
  const n = Number.parseInt(contentLengthHeader, 10);
  if (!Number.isFinite(n) || n < 0) return false;
  return n > maxBytes + slackBytes;
}

/** Stamp IFC / taint labels onto vault note frontmatter (same shape as MCP ingest). */
export function stampConsoleUploadIfcLabels(markdown: string): string {
  const labels = new Set([
    ...readIfcLabelsFromMarkdown(markdown),
    ...MEMORY_CONSOLE_UPLOAD_IFC_LABELS,
  ]);
  let next = replaceIfcLabelsOnMarkdown(markdown, [...labels]);
  next = mergeTagsOnMarkdown(next, ["clawql-ingest", MEMORY_TAINTED_TAG, "clawql-console-upload"]);
  return next;
}

const resolveUploadsStorePathEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, Error> =>
  resolveManagedStorePathEffect({
    orgId: input.orgId,
    segments: ["Auth", "memory-uploads.json"],
    env: input.env,
  }).pipe(Effect.mapError((e) => new Error(e.detail ?? e.reason)));

function parseUploadRecords(parsed: Record<string, unknown> | null): ManagedMemoryUploadRecord[] {
  if (!parsed) return [];
  const uploads = parsed.uploads;
  if (!Array.isArray(uploads)) return [];
  return uploads.filter(
    (u): u is ManagedMemoryUploadRecord =>
      !!u &&
      typeof u === "object" &&
      typeof (u as ManagedMemoryUploadRecord).id === "string" &&
      typeof (u as ManagedMemoryUploadRecord).file === "string" &&
      typeof (u as ManagedMemoryUploadRecord).notePath === "string"
  );
}

export const readManagedMemoryUploadRecordsEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<ManagedMemoryUploadRecord[], Error> =>
  Effect.gen(function* () {
    const path = yield* resolveUploadsStorePathEffect(input);
    const parsed = yield* Effect.tryPromise({
      try: () => readJsonObjectFile(path, input.env),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return parseUploadRecords(parsed);
  });

/** Atomic CAS update on `Auth/memory-uploads.json` (file lock locally, CAS in Postgres). */
const mutateUploadRecordsEffect = <A>(
  input: { readonly orgId: string; readonly env?: NodeJS.ProcessEnv },
  change: (current: readonly ManagedMemoryUploadRecord[]) => {
    readonly uploads: readonly ManagedMemoryUploadRecord[];
    readonly result: A;
  }
): Effect.Effect<A, Error> =>
  Effect.gen(function* () {
    const path = yield* resolveUploadsStorePathEffect(input);
    let captured!: A;
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(
          path,
          (raw) => {
            const current = parseUploadRecords(raw);
            const next = change(current);
            captured = next.result;
            const store: UploadStore = {
              version: 1,
              uploads: [...next.uploads],
              updatedAt: new Date().toISOString(),
            };
            return store as unknown as Record<string, unknown>;
          },
          input.env
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return captured;
  });

/**
 * Keep the upload record in step with its note. The Documents list reads `visibility` and
 * `uploaderUserId` from here, so a stale record shows a private file name to everyone.
 */
export const setManagedMemoryUploadAccessEffect = (input: {
  readonly orgId: string;
  readonly notePath: string;
  readonly visibility: "org" | "private";
  readonly ownerUserId?: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, Error> =>
  mutateUploadRecordsEffect(input, (existing) => ({
    uploads: existing.map((row) =>
      row.notePath === input.notePath
        ? {
            ...row,
            visibility: input.visibility,
            uploaderUserId: input.ownerUserId ?? row.uploaderUserId,
          }
        : row
    ),
    result: undefined,
  }));

const SAFE_ORIGINAL_REL_RE = /^Documents\/[a-f0-9]{64}\.[a-z0-9]{1,12}$/i;

export function isSafeOriginalDocumentRelPath(rel: string): boolean {
  return SAFE_ORIGINAL_REL_RE.test(rel.trim().replace(/\\/g, "/"));
}

async function storeOriginalDocumentFile(input: {
  readonly vault: string;
  readonly sha256: string;
  readonly ext: string;
  readonly bytes: Uint8Array;
}): Promise<string> {
  const cleanExt = input.ext.toLowerCase();
  const rel = `${MEMORY_CONSOLE_DOCUMENTS_FOLDER}/${input.sha256}${cleanExt}`;
  if (!isSafeOriginalDocumentRelPath(rel)) {
    throw new Error("invalid_original_path");
  }
  const docsDir = join(input.vault, MEMORY_CONSOLE_DOCUMENTS_FOLDER);
  await mkdir(docsDir, { recursive: true });
  const abs = join(input.vault, rel);
  try {
    await access(abs);
    // Content-addressed duplicate already present on disk.
    return rel;
  } catch {
    const tmp = `${abs}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    await writeFile(tmp, input.bytes, { mode: 0o600 });
    await rename(tmp, abs);
    return rel;
  }
}

async function storeScanPageImages(input: {
  readonly vault: string;
  readonly sha256: string;
  readonly pageImages: ReadonlyArray<{ readonly page: number; readonly pngBytes: Uint8Array }>;
}): Promise<number> {
  if (input.pageImages.length === 0 || !/^[a-f0-9]{64}$/i.test(input.sha256)) return 0;
  const dir = join(input.vault, MEMORY_CONSOLE_PAGE_IMAGES_FOLDER, input.sha256.toLowerCase());
  await mkdir(dir, { recursive: true });
  let count = 0;
  for (const img of input.pageImages) {
    if (!Number.isFinite(img.page) || img.page < 1 || img.pngBytes.byteLength === 0) continue;
    const abs = join(dir, `page-${Math.floor(img.page)}.png`);
    const tmp = `${abs}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    await writeFile(tmp, img.pngBytes, { mode: 0o600 });
    await rename(tmp, abs);
    count += 1;
  }
  return count;
}

async function removeScanPageImagesForSha(
  vault: string,
  sha256: string | undefined
): Promise<void> {
  const clean = sha256?.trim().toLowerCase() ?? "";
  if (!/^[a-f0-9]{64}$/.test(clean)) return;
  const root = resolve(vault, MEMORY_CONSOLE_PAGE_IMAGES_FOLDER);
  const absDir = resolve(root, clean);
  if (!absDir.startsWith(`${root}${sep}`)) return;
  await rm(absDir, { recursive: true, force: true });
}

/**
 * Remove `Documents/<sha256>.*` and `Documents/pages/<sha256>/` when NO non-erased
 * upload record in `Auth/memory-uploads.json` AND NO active (`waiting` / `reading`)
 * document conversion job references `sha256`.
 *
 * Called when a document job reaches a terminal state (`cancelled` / `failed`)
 * without keeping a note so an original kept during an earlier note erase is not
 * stranded on disk once the blocking job ends.
 */
export const cleanupUnreferencedOriginalForHashEffect = (input: {
  readonly orgId: string;
  readonly sha256: string | undefined;
  readonly ext?: string;
  readonly excludeJobId?: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<boolean, Error> =>
  Effect.gen(function* () {
    const cleanSha = input.sha256?.trim().toLowerCase() ?? "";
    if (!/^[a-f0-9]{64}$/.test(cleanSha)) return false;

    const env = input.env ?? process.env;
    const uploads = yield* readManagedMemoryUploadRecordsEffect({
      orgId: input.orgId,
      env,
    }).pipe(Effect.catch(() => Effect.succeed(null as ManagedMemoryUploadRecord[] | null)));
    if (uploads === null) return false;

    const referencedByUpload = uploads.some(
      (u) =>
        !u.erased &&
        (u.sha256?.trim().toLowerCase() === cleanSha ||
          /^Documents\/([a-f0-9]{64})\.[a-z0-9]+$/i
            .exec(u.originalPath?.trim() ?? "")?.[1]
            ?.toLowerCase() === cleanSha)
    );
    if (referencedByUpload) return false;

    const activeJobUsesHash = yield* hasActiveDocumentJobForHashEffect({
      orgId: input.orgId,
      sha256: cleanSha,
      ...(input.excludeJobId ? { excludeJobId: input.excludeJobId } : {}),
      env,
    }).pipe(Effect.catch(() => Effect.succeed(true)));
    if (activeJobUsesHash) return false;

    const vault = yield* resolveDashboardManagedHomeEffect({
      orgId: input.orgId,
      env,
    }).pipe(Effect.catch(() => Effect.succeed(null)));
    if (!vault) return false;

    const docsRoot = resolve(vault, MEMORY_CONSOLE_DOCUMENTS_FOLDER);
    const cleanExt =
      input.ext
        ?.trim()
        .toLowerCase()
        .replace(/[^.a-z0-9]/g, "") ?? "";

    yield* Effect.tryPromise({
      try: async () => {
        const targets = new Set<string>();
        if (cleanExt.startsWith(".") && cleanExt.length > 1) {
          const rel = `${MEMORY_CONSOLE_DOCUMENTS_FOLDER}/${cleanSha}${cleanExt}`;
          if (isSafeOriginalDocumentRelPath(rel)) targets.add(rel);
        }
        const entries = await readdir(docsRoot).catch(() => [] as string[]);
        for (const name of entries) {
          if (!name.toLowerCase().startsWith(`${cleanSha}.`)) continue;
          const rel = `${MEMORY_CONSOLE_DOCUMENTS_FOLDER}/${name}`;
          if (isSafeOriginalDocumentRelPath(rel)) targets.add(rel);
        }
        for (const rel of targets) {
          const abs = resolve(vault, rel);
          if (abs.startsWith(`${docsRoot}${sep}`)) {
            await rm(abs, { force: true });
          }
        }
        await removeScanPageImagesForSha(vault, cleanSha);
      },
      catch: () => undefined,
    }).pipe(Effect.ignore);

    return true;
  });

export const markManagedMemoryUploadErasedEffect = (input: {
  readonly orgId: string;
  readonly notePath: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const wanted = input.notePath.trim().replace(/\\/g, "/");
    const { removed, remaining } = yield* mutateUploadRecordsEffect(input, (existing) => {
      const matched = existing.filter((u) => u.notePath === wanted || u.id === wanted);
      const kept = existing.filter((u) => u.notePath !== wanted && u.id !== wanted);
      return { uploads: kept, result: { removed: matched, remaining: kept } };
    });

    const vault = yield* resolveDashboardManagedHomeEffect({
      orgId: input.orgId,
      env: input.env,
    }).pipe(Effect.catch(() => Effect.succeed(null)));

    if (vault && removed.length > 0) {
      const stillReferencedOriginals = new Set(
        remaining
          .filter((u) => !u.erased && u.originalPath)
          .map((u) => u.originalPath!.toLowerCase())
      );
      const stillReferencedShas = new Set(
        remaining
          .filter((u) => !u.erased)
          .map(
            (u) =>
              u.sha256?.trim().toLowerCase() ||
              /^Documents\/([a-f0-9]{64})\.[a-z0-9]+$/i
                .exec(u.originalPath?.trim() ?? "")?.[1]
                ?.toLowerCase() ||
              ""
          )
          .filter((s) => /^[a-f0-9]{64}$/.test(s))
      );
      for (const rec of removed) {
        const orig = rec.originalPath?.trim();
        if (!orig || !isSafeOriginalDocumentRelPath(orig)) continue;
        if (stillReferencedOriginals.has(orig.toLowerCase())) continue;
        const sha =
          rec.sha256?.trim().toLowerCase() ||
          /^Documents\/([a-f0-9]{64})\.[a-z0-9]+$/i.exec(orig)?.[1]?.toLowerCase() ||
          "";
        if (sha) {
          const activeJobUsesHash = yield* hasActiveDocumentJobForHashEffect({
            orgId: input.orgId,
            sha256: sha,
            env: input.env,
          }).pipe(Effect.catch(() => Effect.succeed(true)));
          if (activeJobUsesHash) continue;
        }
        const docsRoot = resolve(vault, MEMORY_CONSOLE_DOCUMENTS_FOLDER);
        const absOriginal = resolve(vault, orig);
        if (!absOriginal.startsWith(`${docsRoot}${sep}`)) continue;
        yield* Effect.tryPromise({
          try: async () => {
            await rm(absOriginal, { force: true });
            if (!sha || !stillReferencedShas.has(sha)) {
              await removeScanPageImagesForSha(vault, sha || rec.sha256);
            }
          },
          catch: () => undefined,
        }).pipe(Effect.ignore);
      }
    }

    const erased = removed.find((u) => !u.erased);
    if (erased) {
      const amountMb = Math.max(1, Math.ceil((erased.sizeBytes ?? 0) / (1024 * 1024)));
      yield* Effect.tryPromise({
        try: () => releaseOrgMemory({ orgId: input.orgId, amountMb, env: input.env }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      }).pipe(Effect.catch(() => Effect.void));
    }
  });

/**
 * Erase ACL for console Memory notes: billing admin OR the recorded uploader.
 * Irreversible — members who did not upload cannot erase others' notes.
 */
export const assertConsoleMemoryEraseAuthorizedEffect = (input: {
  readonly session: ManagedSession;
  readonly orgId: string;
  readonly notePath: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const billing = yield* assertSessionBillingAdminEffect({
      orgId: input.orgId,
      session: input.session,
      env,
    }).pipe(
      Effect.map(() => true as const),
      Effect.catch(() => Effect.succeed(false as const))
    );
    if (billing) return;

    const wanted = input.notePath.trim().replace(/\\/g, "/");
    const uploads = yield* readManagedMemoryUploadRecordsEffect({
      orgId: input.orgId,
      env,
    });
    const record = uploads.find((u) => u.notePath === wanted || u.id === wanted);
    const uploaderId = record?.uploaderUserId?.trim() ?? "";
    if (uploaderId && uploaderId === input.session.userId.trim()) {
      return;
    }
    return yield* Effect.fail(new Error("erase_forbidden"));
  });

function assertNotePathInOrgUploads(notePath: string): string {
  const rel = notePath.trim().replace(/\\/g, "/").replace(/^\/+/, "");
  if (!rel || rel.split("/").some((p) => p === "..")) {
    throw new Error("invalid_note_path");
  }
  if (!rel.startsWith(`Memory/${MEMORY_CONSOLE_UPLOAD_FOLDER}/`)) {
    throw new Error("outside_org_uploads");
  }
  return rel;
}

export type UploadManagedMemoryFileInput = {
  readonly session: ManagedSession;
  readonly filename: string;
  readonly bytes: Uint8Array;
  readonly contentType?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  /** T43: default `org` ("Everyone in the company"). */
  readonly visibility?: "org" | "private";
  /** T24: when true, stamps `data:local-only` on the vault note and upload record. */
  readonly localOnly?: boolean;
  /** T44: background job id when created via the document conversion job queue. */
  readonly jobId?: string;
  /** T44: lease owner for the background worker running `jobId` (guards lost-lease cleanup). */
  readonly leaseOwner?: string;
  /** Optional PDF extraction page cap override (tests). */
  readonly maxPdfPages?: number;
  /** Optional Office extraction limit overrides (tests). */
  readonly officeOptions?: OfficeExtractOptions;
  /** Optional abort signal for cancellable background jobs. */
  readonly signal?: AbortSignal;
  /** Optional Docling fetch override (tests). */
  readonly doclingFetchImpl?: typeof fetch;
  /** Optional PDF Docling batch size override (default 10 pages/call). */
  readonly doclingBatchSize?: number;
  /** Optional saved batch progress when resuming an interrupted long-PDF job. */
  readonly resumeProgress?: PdfBatchProgress;
  /** Optional per-batch page-picture saver (runs BEFORE `onBatchProgress`, Item #2). */
  readonly onSaveBatchPageImages?: (
    batchPageImages: ReadonlyArray<{ readonly page: number; readonly pngBytes: Uint8Array }>
  ) => Promise<void> | void;
  /** Optional per-batch progress callback (saves progress & renews lease). */
  readonly onBatchProgress?: (
    progress: PdfBatchProgress,
    batchPageImages: ReadonlyArray<{ readonly page: number; readonly pngBytes: Uint8Array }>
  ) => Promise<void> | void;
  /** Optional loader restoring page pictures saved by earlier batches before a restart. */
  readonly loadRestoredPageImages?: () => Promise<
    ReadonlyArray<{ readonly page: number; readonly pngBytes: Uint8Array }>
  >;
  /** Optional PDF page count inspector override (tests). */
  readonly inspectPageCountImpl?: (bytes: Uint8Array) => Promise<number | null>;
  /** Optional ingest implementation override (tests). */
  readonly ingestImpl?: typeof executeMemoryIngestCore;
};

export type UploadManagedMemoryFileResult = {
  readonly ok: true;
  readonly source: "live";
  readonly upload: ManagedMemoryUploadRecord;
  readonly notePath: string;
  readonly originalPath: string;
  readonly needsTextRecognition: boolean;
  readonly truncated: boolean;
  readonly notice?: string;
};

export const uploadManagedMemoryFileEffect = (
  input: UploadManagedMemoryFileInput
): Effect.Effect<UploadManagedMemoryFileResult, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const orgId = input.session.orgId?.trim();
    if (!orgId) {
      return yield* Effect.fail(new Error("org_required"));
    }

    const uploadMb = Math.max(1, Math.ceil(input.bytes.byteLength / (1024 * 1024)));
    yield* Effect.tryPromise({
      try: async () => {
        await enforceOrgPlanResource({
          orgId,
          resource: "documents",
          requested: 1,
          env,
        });
        await enforceOrgPlanResource({
          orgId,
          resource: "memory_mb",
          requested: uploadMb,
          env,
        });
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });

    const classified = classifyUploadFile({
      filename: input.filename,
      contentType: input.contentType,
    });
    if (!classified.ok) {
      return yield* Effect.fail(new Error(classified.error));
    }

    const maxBytes = getMemoryConsoleUploadMaxBytes(env);
    if (input.bytes.byteLength <= 0) {
      return yield* Effect.fail(new Error("empty_file"));
    }
    if (input.bytes.byteLength > maxBytes) {
      return yield* Effect.fail(new Error("file_too_large"));
    }

    const filename = normalizeUploadFilename(input.filename);
    const titleBase = filename.replace(/\.[^.]+$/, "") || filename;
    const title = titleBase.slice(0, 120);
    const details = yield* Effect.tryPromise({
      try: () =>
        bytesToIngestDetails({
          ext: classified.ext,
          filename,
          bytes: input.bytes,
          maxPages: input.maxPdfPages,
          env,
          signal: input.signal,
          officeOptions: input.officeOptions,
          doclingFetchImpl: input.doclingFetchImpl,
          doclingBatchSize: input.doclingBatchSize,
          resumeProgress: input.resumeProgress,
          onSaveBatchPageImages: input.onSaveBatchPageImages,
          onBatchProgress: input.onBatchProgress,
          loadRestoredPageImages: input.loadRestoredPageImages,
          inspectPageCountImpl: input.inspectPageCountImpl,
        }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    if (!details.text.trim()) {
      return yield* Effect.fail(new Error("empty_content"));
    }

    const vault = yield* resolveDashboardManagedHomeEffect({ orgId, env }).pipe(
      Effect.mapError((e) => new Error(e.detail ?? e.reason))
    );

    const sha256 = createHash("sha256").update(input.bytes).digest("hex");
    const originalPath = yield* Effect.tryPromise({
      try: () =>
        storeOriginalDocumentFile({
          vault,
          sha256,
          ext: classified.ext,
          bytes: input.bytes,
        }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    const pageImageCount = yield* Effect.tryPromise({
      try: () =>
        storeScanPageImages({
          vault,
          sha256,
          pageImages: details.pageImages ?? [],
        }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });

    const cleanupOrphanedOriginalEffect = Effect.gen(function* () {
      const currentRecords = yield* readManagedMemoryUploadRecordsEffect({ orgId, env }).pipe(
        Effect.catch(() => Effect.succeed([] as ManagedMemoryUploadRecord[]))
      );
      const stillReferenced = currentRecords.some(
        (row) => !row.erased && row.originalPath?.toLowerCase() === originalPath.toLowerCase()
      );
      if (stillReferenced) return;
      const activeJobUsesHash = yield* hasActiveDocumentJobForHashEffect({
        orgId,
        sha256,
        ...(input.jobId ? { excludeJobId: input.jobId } : {}),
        ...(input.leaseOwner ? { excludeOnlyIfLeaseOwner: input.leaseOwner } : {}),
        env,
      }).pipe(Effect.catch(() => Effect.succeed(true)));
      if (activeJobUsesHash) return;
      const stillReferencedSha = currentRecords.some(
        (row) =>
          !row.erased &&
          (row.sha256?.trim().toLowerCase() === sha256.toLowerCase() ||
            /^Documents\/([a-f0-9]{64})\.[a-z0-9]+$/i
              .exec(row.originalPath?.trim() ?? "")?.[1]
              ?.toLowerCase() === sha256.toLowerCase())
      );
      const docsRoot = resolve(vault, MEMORY_CONSOLE_DOCUMENTS_FOLDER);
      const absOriginal = resolve(vault, originalPath);
      if (!absOriginal.startsWith(`${docsRoot}${sep}`)) return;
      yield* Effect.tryPromise({
        try: async () => {
          await rm(absOriginal, { force: true });
          if (!stillReferencedSha) {
            await removeScanPageImagesForSha(vault, sha256);
          }
        },
        catch: () => undefined,
      }).pipe(Effect.ignore);
    });

    const ingestFn = input.ingestImpl ?? executeMemoryIngestCore;
    // The check above only turns people away early. This one counts, because uploads that run
    // together all pass a check that is not also a claim.
    const releasePlanUse = yield* Effect.tryPromise({
      try: () => reserveOrgDocument({ orgId, memoryMb: uploadMb, env }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }).pipe(
      Effect.catch((err) => cleanupOrphanedOriginalEffect.pipe(Effect.andThen(Effect.fail(err))))
    );
    const saved = yield* Effect.gen(function* () {
      // Ensure org vault root exists before clawql-memory takes the write lock
      // (open(lock, "wx") fails with ENOENT and would otherwise look like lock contention).
      yield* Effect.tryPromise({
        try: () => mkdir(join(vault, "Memory", MEMORY_CONSOLE_UPLOAD_FOLDER), { recursive: true }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });

      const ingest = yield* Effect.tryPromise({
        try: () =>
          ingestFn(vault, {
            title,
            insights: details.text,
            folder: MEMORY_CONSOLE_UPLOAD_FOLDER,
            append: false,
            createNew: true,
            type: "context",
            tags: [CLAWQL_TAINTED_TAG, "clawql-console-upload"],
            ifcLabels: [...MEMORY_CONSOLE_UPLOAD_IFC_LABELS],
            agentId: "console",
            description: `Console upload: ${filename}`,
            sources: [
              {
                kind: "console_upload",
                filename,
                bytes: String(input.bytes.byteLength),
                original_path: originalPath,
                sha256,
              },
            ],
            rebuild: { embeddings: false },
            ownerUserId: input.session.userId,
            visibility: input.visibility === "private" ? "private" : "org",
          }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });

      if (!ingest.ok || !ingest.path) {
        return yield* Effect.fail(new Error(ingest.error ?? "ingest_failed"));
      }

      const notePath = assertNotePathInOrgUploads(ingest.path);

      yield* Effect.tryPromise({
        try: async () => {
          const raw = await readVaultTextFile(vault, notePath);
          let stamped = stampConsoleUploadIfcLabels(raw);
          if (input.localOnly) {
            stamped = setUploadLocalOnlyLabel(stamped, true);
          }
          await writeVaultTextFileAtomic(vault, notePath, stamped);
        },
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });

      const actor = input.session.displayName || input.session.email || "Console";
      const uploaderUserId = input.session.userId.trim();
      if (!uploaderUserId) {
        return yield* Effect.fail(new Error("uploader_required"));
      }
      const now = new Date();
      const unitWord = details.unitLabel ?? "pages";
      const unitSingular = unitWord.replace(/s$/, "");
      const metaParts = [
        classified.ext.replace(".", "").toUpperCase(),
        formatBytes(input.bytes.byteLength),
      ];
      if (details.truncated && details.totalPages && details.pagesRead !== undefined) {
        metaParts.push(`${unitWord} 1–${details.pagesRead} of ${details.totalPages}`);
      } else if (details.totalPages && details.totalPages > 0) {
        metaParts.push(
          `${details.totalPages} ${details.totalPages === 1 ? unitSingular : unitWord}`
        );
      }
      const effectiveLabels = [
        ...MEMORY_CONSOLE_UPLOAD_IFC_LABELS,
        CLAWQL_TAINTED_TAG,
        ...(input.localOnly ? [DATA_LOCAL_ONLY_LABEL] : []),
      ];
      const upload: ManagedMemoryUploadRecord = {
        id: `up_${slugifyTitle(title)}_${now.getTime().toString(36)}_${randomBytes(3).toString("hex")}`,
        file: filename,
        meta: metaParts.join(", "),
        addedBy: actor,
        uploaderUserId,
        pipeline: "Console upload",
        added: now.toISOString(),
        status: details.needsTextRecognition ? PDF_NEEDS_TEXT_RECOGNITION_STATUS : "Indexed",
        tone: details.needsTextRecognition || details.truncated ? "warn" : "ok",
        source: "people",
        notePath,
        labels: effectiveLabels,
        sizeBytes: input.bytes.byteLength,
        contentType: (input.contentType ?? "").split(";")[0]?.trim() || classified.ext,
        originalPath,
        sha256,
        needsTextRecognition: details.needsTextRecognition,
        visibility: input.visibility === "private" ? "private" : "org",
        ...(input.localOnly ? { localOnly: true } : {}),
        ...(input.jobId ? { jobId: input.jobId } : {}),
        ...(details.fromScan ? { fromScan: true } : {}),
        ...(details.unreadablePages && details.unreadablePages.length > 0
          ? { unreadablePages: details.unreadablePages }
          : {}),
        ...(pageImageCount > 0 ? { pageImageCount } : {}),
        ...(details.unitLabel ? { unitLabel: details.unitLabel } : {}),
        ...(details.truncated ? { truncated: true } : {}),
        ...(details.pagesRead !== undefined ? { pagesRead: details.pagesRead } : {}),
        ...(details.totalPages !== undefined ? { totalPages: details.totalPages } : {}),
        ...(details.notice ? { notice: details.notice } : {}),
      };

      yield* mutateUploadRecordsEffect({ orgId, env }, (existing) => ({
        uploads: [upload, ...existing.filter((u) => u.notePath !== notePath)],
        result: undefined,
      }));

      return { actor, notePath, upload };
    }).pipe(
      Effect.catch((err) =>
        Effect.promise(() =>
          releasePlanUse().catch((cause: unknown) =>
            console.warn("[memory-upload] could not give back plan use", cause)
          )
        ).pipe(Effect.andThen(cleanupOrphanedOriginalEffect), Effect.andThen(Effect.fail(err)))
      )
    );

    const { actor, notePath, upload } = saved;

    const noteId = yield* Effect.tryPromise({
      try: () => opaqueNoteIdForVaultPath({ vault, path: notePath }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });

    yield* appendManagedAuditRuntimeEffect(
      {
        orgId,
        actor,
        action: "memory.upload",
        outcome: `Uploaded document (noteId=${noteId})`,
        tone: details.needsTextRecognition ? "warn" : "ok",
        noteId,
        privateOwnerUserId:
          upload.visibility === "private" ? upload.uploaderUserId || undefined : undefined,
        privateItem: upload.visibility === "private" ? true : undefined,
        details: {
          noteId,
          uploadId: upload.id,
          visibility: upload.visibility ?? "org",
          needsTextRecognition: details.needsTextRecognition,
          ...(upload.visibility === "private" && upload.uploaderUserId
            ? { ownerUserId: upload.uploaderUserId }
            : {}),
        },
      },
      env
    );

    return {
      ok: true as const,
      source: "live" as const,
      upload,
      notePath,
      originalPath,
      needsTextRecognition: details.needsTextRecognition,
      truncated: details.truncated,
      ...(details.notice ? { notice: details.notice } : {}),
    };
  });

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export type ResolvedOriginalDocument = {
  readonly bytes: Uint8Array;
  readonly filename: string;
  readonly contentType: string;
  readonly contentDisposition: string;
  readonly originalPath: string;
  readonly notePath: string;
};

function safeDispositionFilename(name: string): {
  readonly ascii: string;
  readonly encoded: string;
} {
  const clean = normalizeUploadFilename(name).replace(/["\\]/g, "_");
  const ascii = clean.replace(/[^\x20-\x7e]/g, "_") || "document";
  const encoded = encodeURIComponent(clean);
  return { ascii, encoded };
}

/**
 * Resolve an uploaded original file (`Documents/<sha256>.<ext>`) with org isolation
 * and T43 `canReadNote` visibility enforcement on the linked note.
 * Never returns HTML/SVG with an inline renderable content-type.
 */
export const resolveReadableOriginalDocumentEffect = (input: {
  readonly orgId: string;
  readonly requesterUserId: string;
  readonly notePath?: string | null;
  readonly uploadId?: string | null;
  readonly download?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<ResolvedOriginalDocument | null, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const orgId = input.orgId.trim();
    const requesterUserId = input.requesterUserId.trim();
    if (!orgId || !requesterUserId) return null;

    const uploads = yield* readManagedMemoryUploadRecordsEffect({ orgId, env }).pipe(
      Effect.catch(() => Effect.succeed([] as ManagedMemoryUploadRecord[]))
    );
    const wantedNote = input.notePath?.trim().replace(/\\/g, "/").replace(/^\/+/, "") || "";
    const wantedId = input.uploadId?.trim() || "";
    const record = uploads.find(
      (u) =>
        !u.erased && ((wantedId && u.id === wantedId) || (wantedNote && u.notePath === wantedNote))
    );
    if (!record || !record.originalPath || !isSafeOriginalDocumentRelPath(record.originalPath)) {
      return null;
    }

    const vault = yield* resolveDashboardManagedHomeEffect({ orgId, env }).pipe(
      Effect.catch(() => Effect.succeed(null))
    );
    if (!vault) return null;

    // Enforce T43 canReadNote on the linked note before exposing any bytes.
    const noteMarkdown = yield* Effect.tryPromise({
      try: () => readVaultTextFile(vault, record.notePath),
      catch: () => null,
    }).pipe(Effect.catch(() => Effect.succeed(null as string | null)));
    if (!noteMarkdown || !canReadNoteMarkdown(noteMarkdown, requesterUserId)) {
      return null;
    }

    const docsRoot = resolve(vault, MEMORY_CONSOLE_DOCUMENTS_FOLDER);
    const absOriginal = resolve(vault, record.originalPath);
    if (!absOriginal.startsWith(`${docsRoot}${sep}`)) {
      return null;
    }

    const bytes = yield* Effect.tryPromise({
      try: async () => new Uint8Array(await readFile(absOriginal)),
      catch: () => null,
    }).pipe(Effect.catch(() => Effect.succeed(null as Uint8Array | null)));
    if (!bytes) return null;

    const ext = extname(record.originalPath).toLowerCase();
    const unsafe = isUnsafeInlineDocument({ ext, contentType: record.contentType });
    const contentType = unsafe
      ? "application/octet-stream"
      : ext === ".pdf"
        ? "application/pdf"
        : ext === ".png"
          ? "image/png"
          : ext === ".jpg" || ext === ".jpeg"
            ? "image/jpeg"
            : ext === ".tif" || ext === ".tiff"
              ? "image/tiff"
              : ext === ".md" || ext === ".markdown" || ext === ".txt"
                ? "text/plain; charset=utf-8"
                : "application/octet-stream";
    const dispositionKind = unsafe || input.download === true ? "attachment" : "inline";
    const names = safeDispositionFilename(record.file);
    const contentDisposition = `${dispositionKind}; filename="${names.ascii}"; filename*=UTF-8''${names.encoded}`;

    return {
      bytes,
      filename: record.file,
      contentType,
      contentDisposition,
      originalPath: record.originalPath,
      notePath: record.notePath,
    };
  });

/**
 * Resolve a stored scan page picture (`Documents/pages/<sha256>/page-<N>.png`)
 * with the same auth, org isolation, and T43 `canReadNote` checks as originals.
 */
export const resolveReadableScanPageImageEffect = (input: {
  readonly orgId: string;
  readonly requesterUserId: string | null;
  readonly notePath?: string | null;
  readonly uploadId?: string | null;
  readonly page: number;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<
  { readonly bytes: Uint8Array; readonly contentType: "image/png" } | null,
  never
> =>
  Effect.gen(function* () {
    const pageNum = Math.floor(input.page);
    if (!Number.isFinite(pageNum) || pageNum < 1) return null;
    if (!input.requesterUserId?.trim()) return null;
    const orig = yield* resolveReadableOriginalDocumentEffect({
      orgId: input.orgId,
      requesterUserId: input.requesterUserId,
      notePath: input.notePath,
      uploadId: input.uploadId,
      env: input.env,
    }).pipe(Effect.catch(() => Effect.succeed(null)));
    if (!orig) return null;
    const shaMatch = /^Documents\/([a-f0-9]{64})\./i.exec(orig.originalPath);
    if (!shaMatch) return null;
    const sha = shaMatch[1]!.toLowerCase();
    const vault = yield* resolveDashboardManagedHomeEffect({
      orgId: input.orgId,
      env: input.env,
    }).pipe(Effect.catch(() => Effect.succeed(null)));
    if (!vault) return null;
    const root = resolve(vault, MEMORY_CONSOLE_PAGE_IMAGES_FOLDER);
    const abs = resolve(root, sha, `page-${pageNum}.png`);
    if (!abs.startsWith(`${root}${sep}`)) return null;
    const bytes = yield* Effect.tryPromise({
      try: async () => new Uint8Array(await readFile(abs)),
      catch: () => null,
    }).pipe(Effect.catch(() => Effect.succeed(null as Uint8Array | null)));
    return bytes ? { bytes, contentType: "image/png" as const } : null;
  });

export function setUploadLocalOnlyLabel(markdown: string, enabled: boolean): string {
  const labels = new Set(readIfcLabelsFromMarkdown(markdown));
  if (enabled) labels.add(DATA_LOCAL_ONLY_LABEL);
  else labels.delete(DATA_LOCAL_ONLY_LABEL);
  return replaceIfcLabelsOnMarkdown(markdown, [...labels]);
}

async function sessionIsBillingAdmin(input: {
  readonly session: ManagedSession;
  readonly env: NodeJS.ProcessEnv;
}): Promise<boolean> {
  try {
    await Effect.runPromise(
      assertSessionBillingAdminEffect({
        orgId: input.session.orgId,
        session: input.session,
        env: input.env,
      })
    );
    return true;
  } catch {
    return false;
  }
}

async function syncVaultNoteToMemorySearch(input: {
  readonly vault: string;
  readonly rel: string;
  readonly text: string;
}): Promise<void> {
  await runWithVaultRoot(input.vault, async () => {
    const abs = join(input.vault, input.rel);
    const st = await stat(abs);
    await syncMemoryDbFromDocuments(input.vault, [
      { path: input.rel, text: input.text, mtimeMs: st.mtimeMs },
    ]);
    await withVaultWriteLock(input.vault, () =>
      updateProviderIndexPage(input.vault, {
        lexicalUpserts: [{ path: input.rel, text: input.text }],
      })
    );
  });
}

export const setManagedMemoryUploadLocalOnlyEffect = (input: {
  readonly session: ManagedSession;
  readonly notePath: string;
  readonly localOnly: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<
  {
    readonly ok: true;
    readonly notePath: string;
    readonly localOnly: boolean;
    readonly labels: string[];
  },
  Error
> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const orgId = input.session.orgId?.trim();
    if (!orgId) return yield* Effect.fail(new Error("org_required"));
    const rel = assertNotePathInOrgUploads(input.notePath);
    const vault = yield* resolveDashboardManagedHomeEffect({ orgId, env }).pipe(
      Effect.mapError((e) => new Error(e.detail ?? e.reason))
    );
    const requester = input.session.userId.trim();
    if (!requester) return yield* Effect.fail(new Error("requester_required"));
    const raw = yield* Effect.tryPromise({
      try: () => readVaultTextFile(vault, rel),
      catch: () => new Error("note_not_found"),
    });
    if (!canReadNoteMarkdown(raw, requester)) {
      return yield* Effect.fail(new Error("note_not_found"));
    }
    const access = noteAccessFromMarkdown(raw);
    if (access.visibility === "unreadable") {
      return yield* Effect.fail(new Error("note_not_found"));
    }
    if (!input.localOnly) {
      const requesterIsAdmin = yield* Effect.promise(() =>
        sessionIsBillingAdmin({ session: input.session, env })
      );
      const owner = access.ownerUserId?.trim() ?? "";
      if (owner) {
        if (owner !== requester && !requesterIsAdmin) {
          return yield* Effect.fail(new Error("not_owner"));
        }
      } else if (!requesterIsAdmin) {
        return yield* Effect.fail(new Error("not_owner"));
      }
    }
    const stamped = setUploadLocalOnlyLabel(raw, input.localOnly);
    yield* Effect.tryPromise({
      try: () => writeVaultTextFileAtomic(vault, rel, stamped),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    yield* Effect.tryPromise({
      try: () => syncVaultNoteToMemorySearch({ vault, rel, text: stamped }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    const labels = readIfcLabelsFromMarkdown(stamped);
    yield* mutateUploadRecordsEffect({ orgId, env }, (existing) => ({
      uploads: existing.map((row) =>
        row.notePath === rel
          ? { ...row, labels: labels.length ? labels : row.labels, localOnly: input.localOnly }
          : row
      ),
      result: undefined,
    }));
    const noteId = yield* Effect.tryPromise({
      try: () => opaqueNoteIdForVaultPath({ vault, path: rel }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    yield* appendManagedAuditRuntimeEffect(
      {
        orgId,
        actor: input.session.displayName || input.session.email || "Console",
        action: "memory.upload_local_only",
        outcome: `id=${noteId}; localOnly=${input.localOnly}`,
        tone: "ok",
        noteId,
        details: { noteId, localOnly: input.localOnly },
      },
      env
    );
    return { ok: true as const, notePath: rel, localOnly: input.localOnly, labels };
  });
