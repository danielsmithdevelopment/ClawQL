/**
 * T44 step 7 — Documents page BFF (list with search + pagination for 10,000+ docs,
 * T43 visibility, T24 cloud-model status, and full delete preserving T32 tombstones).
 */
import { extname } from "node:path";

import { DATA_LOCAL_ONLY_LABEL, policyAllowsCloudDocuments } from "clawql-core";
import { canReadNoteMarkdown, noteAccessFromMarkdown } from "clawql-memory/visibility/can-read-note";
import { readVaultTextFile } from "clawql-memory/vault/utils";
import { Effect } from "effect";

import { labelForDocumentExtension } from "@/lib/managed/document-upload-types";
import { loadManagedDocumentDataPolicyEffect } from "@/lib/managed/live/data-policy";
import {
  deleteDocumentJobRecordsEffect,
  readDocumentJobsEffect,
  type DocumentConversionJob,
  type DocumentJobStatus,
} from "@/lib/managed/live/document-jobs";
import { eraseManagedMemorySubjectEffect } from "@/lib/managed/live/memory";
import {
  assertConsoleMemoryEraseAuthorizedEffect,
  markManagedMemoryUploadErasedEffect,
  readManagedMemoryUploadRecordsEffect,
  type ManagedMemoryUploadRecord,
} from "@/lib/managed/live/memory-upload";
import { resolveDashboardManagedHomeEffect } from "@/lib/managed/org-home";
import type { ManagedSession } from "@/lib/managed/session";

export type ManagedDocumentListItem = {
  readonly id: string;
  readonly jobId?: string;
  readonly notePath: string | null;
  readonly name: string;
  readonly typeLabel: string;
  readonly ext: string;
  readonly sizeBytes: number;
  readonly visibility: "org" | "private";
  readonly visibilityLabel: "Only me" | "Everyone in the company";
  readonly cloudModelsAllowed: boolean;
  readonly cloudModelsLabel: "Allowed" | "Local only";
  readonly status: DocumentJobStatus | "needs_ocr";
  readonly statusLabel: string;
  readonly tone: "ok" | "warn" | "danger" | "neutral";
  readonly pagesLabel: string;
  readonly totalPages: number | null;
  readonly addedAt: string;
  readonly addedBy: string;
  readonly fromScan: boolean;
  readonly unreadablePages: readonly number[];
  readonly notice: string | null;
  readonly error: string | null;
  readonly canRetry: boolean;
  readonly canCancel: boolean;
  readonly originalAvailable: boolean;
  readonly pageImageCount: number;
};

export type ManagedDocumentsListResponse = {
  readonly documents: readonly ManagedDocumentListItem[];
  readonly total: number;
  readonly offset: number;
  readonly limit: number;
  readonly hasMore: boolean;
  readonly activeJobsCount: number;
  readonly failedJobsCount: number;
  readonly source: "live";
};

function formatPagesLabel(rec: {
  readonly totalPages?: number;
  readonly pagesRead?: number;
  readonly truncated?: boolean;
  readonly unitLabel?: string;
}): string {
  if (!rec.totalPages || rec.totalPages <= 0) return "—";
  const unit = rec.unitLabel ?? "pages";
  const singular = unit.replace(/s$/, "");
  if (rec.truncated && rec.pagesRead !== undefined) {
    return `${rec.pagesRead} of ${rec.totalPages} ${unit}`;
  }
  return `${rec.totalPages} ${rec.totalPages === 1 ? singular : unit}`;
}

function mapJobToDocumentItem(
  job: DocumentConversionJob,
  orgPolicyAllowsCloud: boolean
): ManagedDocumentListItem {
  const cloudAllowed = orgPolicyAllowsCloud && !job.localOnly;
  const statusLabel =
    job.status === "waiting"
      ? "Waiting"
      : job.status === "reading"
        ? "Reading"
        : job.status === "failed"
          ? "Failed"
          : job.status === "cancelled"
            ? "Cancelled"
            : "Ready";
  const tone: ManagedDocumentListItem["tone"] =
    job.status === "failed"
      ? "danger"
      : job.status === "waiting" || job.status === "reading"
        ? "warn"
        : job.status === "cancelled"
          ? "neutral"
          : "ok";
  return {
    id: job.uploadId ?? job.id,
    jobId: job.id,
    notePath: job.notePath ?? null,
    name: job.filename,
    typeLabel: labelForDocumentExtension(job.ext),
    ext: job.ext,
    sizeBytes: job.sizeBytes,
    visibility: job.visibility,
    visibilityLabel: job.visibility === "private" ? "Only me" : "Everyone in the company",
    cloudModelsAllowed: cloudAllowed,
    cloudModelsLabel: cloudAllowed ? "Allowed" : "Local only",
    status: job.status,
    statusLabel,
    tone,
    pagesLabel: "—",
    totalPages: null,
    addedAt: job.createdAt,
    addedBy: job.uploaderDisplayName || job.uploaderEmail || "Console",
    fromScan: false,
    unreadablePages: [],
    notice: job.notice ?? null,
    error: job.error ?? null,
    canRetry: job.status === "failed" && Boolean(job.stagingRelPath),
    canCancel: job.status === "waiting" || job.status === "reading",
    originalAvailable: false,
    pageImageCount: 0,
  };
}

export const listManagedDocumentsEffect = (input: {
  readonly orgId: string;
  readonly requesterUserId: string | null;
  readonly query?: string;
  readonly status?: string;
  readonly offset?: number;
  readonly limit?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<ManagedDocumentsListResponse, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const orgId = input.orgId.trim();
    const requester = input.requesterUserId?.trim() || null;

    const [uploads, jobs, policyBundle, vault] = yield* Effect.all([
      readManagedMemoryUploadRecordsEffect({ orgId, env }).pipe(
        Effect.catch(() => Effect.succeed([] as ManagedMemoryUploadRecord[]))
      ),
      readDocumentJobsEffect({ orgId, env }).pipe(
        Effect.catch(() => Effect.succeed([] as DocumentConversionJob[]))
      ),
      loadManagedDocumentDataPolicyEffect({ orgId, env }).pipe(
        Effect.catch(() => Effect.succeed(null))
      ),
      resolveDashboardManagedHomeEffect({ orgId, env }).pipe(
        Effect.catch(() => Effect.succeed(null))
      ),
    ]);

    const orgAllowsCloud = policyBundle ? policyAllowsCloudDocuments(policyBundle) : false;

    const items: ManagedDocumentListItem[] = [];
    const seenJobIds = new Set<string>();

    // First include active/failed/cancelled background jobs that do not yet have a ready upload row.
    const uploadByNotePath = new Map(
      uploads.filter((u) => !u.erased && u.notePath).map((u) => [u.notePath, u])
    );

    let activeJobsCount = 0;
    let failedJobsCount = 0;

    for (const job of jobs) {
      if (job.visibility === "private" && job.uploaderUserId !== requester) {
        continue;
      }
      if (job.status === "waiting" || job.status === "reading") activeJobsCount += 1;
      if (job.status === "failed") failedJobsCount += 1;
      if (job.status === "ready" && job.notePath && uploadByNotePath.has(job.notePath)) {
        seenJobIds.add(job.id);
        continue;
      }
      seenJobIds.add(job.id);
      items.push(mapJobToDocumentItem(job, orgAllowsCloud));
    }

    // Build upload rows; filter T43 private documents efficiently without reading 10,000 files
    // unnecessarily when record.visibility is already recorded.
    const visibleUploads: ManagedMemoryUploadRecord[] = [];
    for (const rec of uploads) {
      if (rec.erased) continue;
      if (rec.visibility === "private") {
        if (!requester || rec.uploaderUserId !== requester) continue;
        visibleUploads.push(rec);
        continue;
      }
      if (rec.visibility === "org") {
        visibleUploads.push(rec);
        continue;
      }
      // Legacy upload record without explicit visibility field — check note frontmatter when vault exists.
      if (vault && rec.notePath) {
        const md = yield* Effect.tryPromise({
          try: () => readVaultTextFile(vault, rec.notePath),
          catch: () => null,
        }).pipe(Effect.catch(() => Effect.succeed(null as string | null)));
        if (md && !canReadNoteMarkdown(md, requester)) continue;
        const access = md ? noteAccessFromMarkdown(md) : null;
        visibleUploads.push({
          ...rec,
          visibility: access?.visibility === "private" ? "private" : "org",
        });
      } else {
        visibleUploads.push(rec);
      }
    }

    for (const rec of visibleUploads) {
      const ext = extname(rec.file || rec.originalPath || "").toLowerCase();
      const isLocalOnly =
        rec.localOnly === true || (rec.labels ?? []).includes(DATA_LOCAL_ONLY_LABEL);
      const cloudAllowed = orgAllowsCloud && !isLocalOnly;
      const needsOcr = Boolean(rec.needsTextRecognition);
      const vis = rec.visibility === "private" ? "private" : "org";
      items.push({
        id: rec.id,
        ...(rec.jobId ? { jobId: rec.jobId } : {}),
        notePath: rec.notePath,
        name: rec.file,
        typeLabel: labelForDocumentExtension(ext),
        ext,
        sizeBytes: rec.sizeBytes,
        visibility: vis,
        visibilityLabel: vis === "private" ? "Only me" : "Everyone in the company",
        cloudModelsAllowed: cloudAllowed,
        cloudModelsLabel: cloudAllowed ? "Allowed" : "Local only",
        status: needsOcr ? "needs_ocr" : "ready",
        statusLabel: needsOcr ? "Needs text recognition" : "Ready",
        tone: needsOcr || rec.truncated ? "warn" : "ok",
        pagesLabel: formatPagesLabel(rec),
        totalPages: rec.totalPages ?? null,
        addedAt: rec.added,
        addedBy: rec.addedBy,
        fromScan: Boolean(rec.fromScan || needsOcr),
        unreadablePages: rec.unreadablePages ?? [],
        notice: rec.notice ?? null,
        error: null,
        canRetry: false,
        canCancel: false,
        originalAvailable: Boolean(rec.originalPath),
        pageImageCount: rec.pageImageCount ?? 0,
      });
    }

    // Newest first.
    items.sort((a, b) => b.addedAt.localeCompare(a.addedAt) || a.id.localeCompare(b.id));

    const q = input.query?.trim().toLowerCase() ?? "";
    const statusFilter = input.status?.trim().toLowerCase() ?? "";
    const filtered = items.filter((item) => {
      if (statusFilter && statusFilter !== "all" && item.status !== statusFilter) return false;
      if (!q) return true;
      return (
        item.name.toLowerCase().includes(q) ||
        item.typeLabel.toLowerCase().includes(q) ||
        item.statusLabel.toLowerCase().includes(q) ||
        item.addedBy.toLowerCase().includes(q)
      );
    });

    const total = filtered.length;
    const offset = Math.max(0, Math.floor(input.offset ?? 0));
    const limit = Math.max(1, Math.min(200, Math.floor(input.limit ?? 50)));
    const page = filtered.slice(offset, offset + limit);

    return {
      documents: page,
      total,
      offset,
      limit,
      hasMore: offset + page.length < total,
      activeJobsCount,
      failedJobsCount,
      source: "live",
    };
  });

/**
 * Full document deletion: removes original (`Documents/<sha256>.<ext>`),
 * scan page pictures (`Documents/pages/<sha256>/`), vault note + search index
 * (preserving T32 erasure tombstones/certificates), upload record, and job record.
 */
export const deleteManagedDocumentEffect = (input: {
  readonly session: ManagedSession;
  readonly id?: string | null;
  readonly notePath?: string | null;
  readonly jobId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<
  {
    readonly ok: true;
    readonly deletedNotePath: string | null;
    readonly deletedJobs: number;
    readonly certificateId?: string;
  },
  Error
> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const orgId = input.session.orgId?.trim();
    if (!orgId) return yield* Effect.fail(new Error("org_required"));

    const uploads = yield* readManagedMemoryUploadRecordsEffect({ orgId, env }).pipe(
      Effect.catch(() => Effect.succeed([] as ManagedMemoryUploadRecord[]))
    );
    const matchedUpload = uploads.find(
      (u) =>
        (input.notePath && u.notePath === input.notePath) ||
        (input.id && (u.id === input.id || u.notePath === input.id)) ||
        (input.jobId && u.jobId === input.jobId)
    );

    const targetNotePath = matchedUpload?.notePath ?? input.notePath?.trim() ?? null;

    if (targetNotePath) {
      yield* assertConsoleMemoryEraseAuthorizedEffect({
        session: input.session,
        orgId,
        notePath: targetNotePath,
        env,
      });

      const erased = yield* eraseManagedMemorySubjectEffect({
        session: input.session,
        subject: targetNotePath,
        actor: input.session.displayName || input.session.email || "Console",
        acceptIrreversible: true,
        acceptAuditKept: true,
        orgId,
        env,
      });

      // Ensure upload record + original + page pictures are removed even if note was already gone.
      yield* markManagedMemoryUploadErasedEffect({
        orgId,
        notePath: targetNotePath,
        env,
      }).pipe(Effect.catch(() => Effect.void));

      const deletedJobs = yield* deleteDocumentJobRecordsEffect({
        orgId,
        notePath: targetNotePath,
        // Only ids that belong to the note checked above, never ones from the request.
        jobId: matchedUpload?.jobId,
        uploadId: matchedUpload?.id,
        env,
      });

      return {
        ok: true as const,
        deletedNotePath: targetNotePath,
        deletedJobs,
        certificateId: erased.certificate.jobId,
      };
    }

    // Job-only deletion (e.g. failed or cancelled job with no note yet).
    const jobs = yield* readDocumentJobsEffect({ orgId, env });
    const targetJob = jobs.find(
      (j) => (input.jobId && j.id === input.jobId) || (input.id && j.id === input.id)
    );
    if (!targetJob) {
      return yield* Effect.fail(new Error("document_not_found"));
    }
    if (targetJob.uploaderUserId !== input.session.userId) {
      yield* assertConsoleMemoryEraseAuthorizedEffect({
        session: input.session,
        orgId,
        notePath: targetJob.id,
        env,
      });
    }
    const deletedJobs = yield* deleteDocumentJobRecordsEffect({
      orgId,
      jobId: targetJob.id,
      env,
    });
    return {
      ok: true as const,
      deletedNotePath: null,
      deletedJobs,
    };
  });
