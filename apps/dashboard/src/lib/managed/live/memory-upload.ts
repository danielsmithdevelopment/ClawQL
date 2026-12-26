/**
 * Console Memory upload BFF — ingest PDF / Markdown / text into the org vault
 * via clawql-memory ingest, with IFC/taint labels, page markers, original file
 * storage under `Documents/<sha256>.<ext>`, and an audit entry (T16).
 */
import { createHash, randomBytes } from "node:crypto";
import { access, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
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
import { formatPageMarkedText } from "clawql-memory/recall/recall";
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

import { enforceOrgPlanResource, recordOrgPlanUsage, releaseOrgMemory } from "clawql-payments";
import {
  isUnsafeInlineDocument,
  SUPPORTED_DOCUMENT_EXTENSIONS,
  SUPPORTED_DOCUMENT_MIME_TYPES,
} from "@/lib/managed/document-upload-types";
import { appendManagedAuditRuntimeEffect } from "@/lib/managed/live/impersonation";
import { CLAWQL_TAINTED_TAG } from "@/lib/managed/live/memory-vault";
import { assertSessionBillingAdminEffect } from "@/lib/managed/live/team";
import {
  resolveDashboardManagedHomeEffect,
  resolveManagedStorePathEffect,
} from "@/lib/managed/org-home";
import type { ManagedSession } from "@/lib/managed/session";

/** Default per-file cap (matches MCP `CLAWQL_MEMORY_INGEST_FILE_MAX_BYTES`). */
export const MEMORY_CONSOLE_UPLOAD_MAX_BYTES_DEFAULT = 10_000_000;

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
export const PDF_MIN_READABLE_CHARS = 32;
export const PDF_NEEDS_TEXT_RECOGNITION_STATUS = "Needs text recognition";
export const PDF_SCAN_CHAT_NOTICE = "This PDF is a scan and has not been read yet.";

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
  readonly notice?: string;
};

export async function bytesToIngestDetails(input: {
  readonly ext: string;
  readonly filename: string;
  readonly bytes: Uint8Array;
  readonly maxPages?: number;
  readonly timeoutMs?: number;
}): Promise<BytesToIngestResult> {
  if (input.ext === ".pdf") {
    const extracted = await extractPdfPlaintext(input.bytes, {
      maxPages: input.maxPages,
      timeoutMs: input.timeoutMs,
    });
    const readableChars = extracted.pages
      .map((p) => p.text)
      .join("")
      .replace(/\s+/g, "").length;
    const truncationNotice =
      extracted.truncated && extracted.totalPages > 0
        ? extracted.pagesRead > 0
          ? `Read pages 1–${extracted.pagesRead} of ${extracted.totalPages} (page limit reached).`
          : `Read 0 of ${extracted.totalPages} pages (limit reached).`
        : undefined;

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
        ...(partial ? [`Partial text: ${partial}`] : []),
      ].join("\n");
      return {
        text: stub,
        needsTextRecognition: true,
        truncated: extracted.truncated,
        pagesRead: extracted.pagesRead,
        totalPages: extracted.totalPages,
        notice: truncationNotice
          ? `${PDF_SCAN_CHAT_NOTICE} ${truncationNotice}`
          : PDF_SCAN_CHAT_NOTICE,
      };
    }

    const nonEmptyPages = extracted.pages.filter((p) => p.text.trim().length > 0);
    const marked = formatPageMarkedText(nonEmptyPages);
    return {
      text: marked,
      needsTextRecognition: false,
      truncated: extracted.truncated,
      pagesRead: extracted.pagesRead,
      totalPages: extracted.totalPages,
      notice: truncationNotice,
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
      for (const rec of removed) {
        const orig = rec.originalPath?.trim();
        if (!orig || !isSafeOriginalDocumentRelPath(orig)) continue;
        if (stillReferencedOriginals.has(orig.toLowerCase())) continue;
        const docsRoot = resolve(vault, MEMORY_CONSOLE_DOCUMENTS_FOLDER);
        const absOriginal = resolve(vault, orig);
        if (!absOriginal.startsWith(`${docsRoot}${sep}`)) continue;
        yield* Effect.tryPromise({
          try: () => rm(absOriginal, { force: true }),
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
  /** Optional PDF extraction page cap override (tests). */
  readonly maxPdfPages?: number;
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

    const cleanupOrphanedOriginalEffect = Effect.gen(function* () {
      const currentRecords = yield* readManagedMemoryUploadRecordsEffect({ orgId, env }).pipe(
        Effect.catch(() => Effect.succeed([] as ManagedMemoryUploadRecord[]))
      );
      const stillReferenced = currentRecords.some(
        (row) => !row.erased && row.originalPath?.toLowerCase() === originalPath.toLowerCase()
      );
      if (stillReferenced) return;
      const docsRoot = resolve(vault, MEMORY_CONSOLE_DOCUMENTS_FOLDER);
      const absOriginal = resolve(vault, originalPath);
      if (!absOriginal.startsWith(`${docsRoot}${sep}`)) return;
      yield* Effect.tryPromise({
        try: () => rm(absOriginal, { force: true }),
        catch: () => undefined,
      }).pipe(Effect.ignore);
    });

    const ingestFn = input.ingestImpl ?? executeMemoryIngestCore;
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
          const stamped = stampConsoleUploadIfcLabels(raw);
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
      const metaParts = [
        classified.ext.replace(".", "").toUpperCase(),
        formatBytes(input.bytes.byteLength),
      ];
      if (details.truncated && details.totalPages && details.pagesRead !== undefined) {
        metaParts.push(`Pages 1–${details.pagesRead} of ${details.totalPages}`);
      } else if (details.totalPages && details.totalPages > 0) {
        metaParts.push(`${details.totalPages} ${details.totalPages === 1 ? "page" : "pages"}`);
      }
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
        labels: [...MEMORY_CONSOLE_UPLOAD_IFC_LABELS, CLAWQL_TAINTED_TAG],
        sizeBytes: input.bytes.byteLength,
        contentType: (input.contentType ?? "").split(";")[0]?.trim() || classified.ext,
        originalPath,
        sha256,
        needsTextRecognition: details.needsTextRecognition,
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
      Effect.catch((err) => cleanupOrphanedOriginalEffect.pipe(Effect.andThen(Effect.fail(err))))
    );

    const { actor, notePath, upload } = saved;

    yield* Effect.tryPromise({
      try: async () => {
        await recordOrgPlanUsage({ orgId, resource: "documents", amount: 1, env });
        await recordOrgPlanUsage({ orgId, resource: "memory_mb", amount: uploadMb, env });
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });

    yield* appendManagedAuditRuntimeEffect(
      {
        orgId,
        actor,
        action: "memory.upload",
        outcome: `Uploaded ${filename} → ${notePath} (${originalPath})`,
        tone: details.needsTextRecognition ? "warn" : "ok",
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
        row.notePath === rel ? { ...row, labels: labels.length ? labels : row.labels } : row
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
      },
      env
    );
    return { ok: true as const, notePath: rel, localOnly: input.localOnly, labels };
  });
