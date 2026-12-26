/**
 * Console Memory upload BFF — ingest PDF / Markdown / text into the org vault
 * via clawql-memory ingest, with IFC/taint labels and an audit entry.
 *
 * Writes stay under `$CLAWQL_HOME/orgs/<orgId>/Memory/uploads/` only.
 */
import { writeJsonObjectFileAtomic, readJsonObjectFile } from "clawql-core";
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
import { mkdir, stat } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";

import { enforceOrgPlanResource, recordOrgPlanUsage, releaseOrgMemory } from "clawql-payments";
import { appendManagedAuditRuntimeEffect } from "@/lib/managed/live/impersonation";
import { assertSessionBillingAdminEffect } from "@/lib/managed/live/team";
import { CLAWQL_TAINTED_TAG } from "@/lib/managed/live/memory-vault";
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

export const MEMORY_CONSOLE_UPLOAD_EXTENSIONS = new Set([".pdf", ".md", ".markdown", ".txt"]);

export const MEMORY_CONSOLE_UPLOAD_MIME_TYPES = new Set([
  "application/pdf",
  "text/plain",
  "text/markdown",
  "text/x-markdown",
  "application/octet-stream", // browsers often omit type; extension still gates
]);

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

export function normalizeUploadFilename(name: string): string {
  const base = basename(name.replace(/\\/g, "/")).trim();
  return base.replace(/[^\w.\- ()[\]]+/g, "_").slice(0, 180) || "upload";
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

/**
 * Extract plaintext from a PDF via pdfjs-dist (handles compressed streams used by
 * Word / Google Docs exports). No OCR — scanned image-only PDFs still get a titled stub.
 * Caps pages and wall-clock time so a 10 MB PDF with thousands of tiny pages cannot tie up the server.
 */
export async function extractPdfPlaintext(
  bytes: Uint8Array,
  opts?: {
    readonly maxPages?: number;
    readonly timeoutMs?: number;
    readonly nowMs?: () => number;
  }
): Promise<string> {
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
  const pdf = await loadingTask.promise;
  try {
    const parts: string[] = [];
    const pageLimit = Math.min(pdf.numPages, maxPages);
    for (let pageNum = 1; pageNum <= pageLimit; pageNum += 1) {
      if (now() > deadline) break;
      const page = await pdf.getPage(pageNum);
      const content = await page.getTextContent();
      const line = content.items
        .map((item) => ("str" in item && typeof item.str === "string" ? item.str : ""))
        .filter((s) => s.length > 0)
        .join(" ");
      if (line.trim()) parts.push(line);
    }
    return parts
      .join("\n")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\s+/g, " ")
      .trim();
  } finally {
    await pdf.destroy();
  }
}

export async function bytesToIngestText(input: {
  readonly ext: string;
  readonly filename: string;
  readonly bytes: Uint8Array;
}): Promise<string> {
  if (input.ext === ".pdf") {
    let extracted = "";
    try {
      extracted = await extractPdfPlaintext(input.bytes);
    } catch {
      extracted = "";
    }
    if (extracted.length >= 32) return extracted;
    return [
      `PDF upload: ${input.filename}`,
      `Size: ${input.bytes.byteLength} bytes`,
      extracted
        ? `Partial text: ${extracted}`
        : "No extractable text stream (scanned or image-only PDF).",
    ].join("\n");
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(input.bytes).replace(/^\uFEFF/, "");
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

export const readManagedMemoryUploadRecordsEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<ManagedMemoryUploadRecord[], Error> =>
  Effect.gen(function* () {
    const path = yield* resolveUploadsStorePathEffect(input);
    const parsed = yield* Effect.tryPromise({
      try: () => readJsonObjectFile(path),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    if (!parsed) return [] as ManagedMemoryUploadRecord[];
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
  });

const writeUploadRecordsEffect = (
  records: readonly ManagedMemoryUploadRecord[],
  input: { readonly orgId: string; readonly env?: NodeJS.ProcessEnv }
): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const path = yield* resolveUploadsStorePathEffect(input);
    const store: UploadStore = {
      version: 1,
      uploads: [...records],
      updatedAt: new Date().toISOString(),
    };
    yield* Effect.tryPromise({
      try: () => writeJsonObjectFileAtomic(path, store, { mode: 0o600 }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });

export const markManagedMemoryUploadErasedEffect = (input: {
  readonly orgId: string;
  readonly notePath: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const existing = yield* readManagedMemoryUploadRecordsEffect(input);
    const wanted = input.notePath.trim().replace(/\\/g, "/");
    const next = existing.map((u) =>
      u.notePath === wanted || u.id === wanted
        ? { ...u, status: "Erased", tone: "neutral" as const, erased: true }
        : u
    );
    yield* writeUploadRecordsEffect(next, input);
    const erased = existing.find((u) => u.notePath === wanted || u.id === wanted);
    if (erased && !erased.erased) {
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
};

export type UploadManagedMemoryFileResult = {
  readonly ok: true;
  readonly source: "live";
  readonly upload: ManagedMemoryUploadRecord;
  readonly notePath: string;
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
    const text = yield* Effect.tryPromise({
      try: () =>
        bytesToIngestText({
          ext: classified.ext,
          filename,
          bytes: input.bytes,
        }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    if (!text.trim()) {
      return yield* Effect.fail(new Error("empty_content"));
    }

    const vault = yield* resolveDashboardManagedHomeEffect({ orgId, env }).pipe(
      Effect.mapError((e) => new Error(e.detail ?? e.reason))
    );

    // Ensure org vault root exists before clawql-memory takes the write lock
    // (open(lock, "wx") fails with ENOENT and would otherwise look like lock contention).
    yield* Effect.tryPromise({
      try: () => mkdir(join(vault, "Memory", MEMORY_CONSOLE_UPLOAD_FOLDER), { recursive: true }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });

    const ingest = yield* Effect.tryPromise({
      try: () =>
        executeMemoryIngestCore(vault, {
          title,
          insights: text,
          folder: MEMORY_CONSOLE_UPLOAD_FOLDER,
          append: false,
          type: "context",
          tags: [CLAWQL_TAINTED_TAG, "clawql-console-upload"],
          agentId: "console",
          description: `Console upload: ${filename}`,
          sources: [
            {
              kind: "console_upload",
              filename,
              bytes: String(input.bytes.byteLength),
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
    const upload: ManagedMemoryUploadRecord = {
      id: `up_${slugifyTitle(title)}_${now.getTime().toString(36)}`,
      file: filename,
      meta: `${classified.ext.replace(".", "").toUpperCase()}, ${formatBytes(input.bytes.byteLength)}`,
      addedBy: actor,
      uploaderUserId,
      pipeline: "Console upload",
      added: now.toISOString(),
      status: "Indexed",
      tone: "ok",
      source: "people",
      notePath,
      labels: [...MEMORY_CONSOLE_UPLOAD_IFC_LABELS, CLAWQL_TAINTED_TAG],
      sizeBytes: input.bytes.byteLength,
      contentType: (input.contentType ?? "").split(";")[0]?.trim() || classified.ext,
    };

    const existing = yield* readManagedMemoryUploadRecordsEffect({ orgId, env });
    yield* writeUploadRecordsEffect([upload, ...existing.filter((u) => u.notePath !== notePath)], {
      orgId,
      env,
    });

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
        outcome: `Uploaded ${filename} → ${notePath}`,
        tone: "ok",
      },
      env
    );

    return {
      ok: true as const,
      source: "live" as const,
      upload,
      notePath,
    };
  });

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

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
  { readonly ok: true; readonly notePath: string; readonly localOnly: boolean; readonly labels: string[] },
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
    const existing = yield* readManagedMemoryUploadRecordsEffect({ orgId, env });
    const next = existing.map((row) =>
      row.notePath === rel ? { ...row, labels: labels.length ? labels : row.labels } : row
    );
    yield* writeUploadRecordsEffect(next, { orgId, env });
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
