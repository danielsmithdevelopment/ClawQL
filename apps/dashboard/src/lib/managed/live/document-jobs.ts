/**
 * T44 — Durable, multi-server, fair, cancellable background document conversion job queue.
 *
 * - One Postgres row per job in `clawql_document_jobs` (forced tenant RLS, indexed by
 *   `(home, org_id, status, lease_expires_at, created_at)`) when `CLAWQL_STATE_DATABASE_URL`
 *   is set, and one atomic JSON file per job (`Auth/document-jobs/<jobId>.json`) in file mode.
 * - Shared staging storage in `clawql_document_staging` (`bytea` + forced tenant RLS) in
 *   Postgres mode so Server A can enqueue and Server B (separate disk) can process; local
 *   `Documents/.staging/<jobId><ext>` fallback in file mode. Staged bytes are deleted as soon
 *   as processing finishes or is cancelled.
 * - Multi-server lease (`leaseOwner`, `leaseExpiresAt`, 60s TTL renewed every 15s while reading):
 *   another replica only recovers a `reading` job whose lease has expired (`leaseExpiresAt < now`).
 * - Retries at most twice (`DOCUMENT_JOB_MAX_RETRIES = 2`, max 3 total attempts).
 * - Fair per-user scheduling (oldest `startedAt` `NULLS FIRST`) so a 500-file batch from one
 *   user never starves another user's upload or Agent Chat turn.
 * - Mid-read cancellation removes any just-created note, upload record, original, and page
 *   pictures so a cancelled job never leaves a finished note in Memory.
 * - Startup recovery (`startDocumentJobStartupRecovery`) resumes waiting and expired-lease jobs
 *   at server boot via `apps/dashboard/src/instrumentation.ts`.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join, resolve, sep } from "node:path";

import { recordDocumentJobFailureMetric, setDocumentJobQueueMetrics } from "clawql-api";

import {
  claimNextFairPostgresDocumentJob,
  deletePostgresDocumentJob,
  deletePostgresDocumentStagingForJob,
  getPostgresDocumentJob,
  listPostgresDocumentJobs,
  listPostgresDocumentStagingPageNumbers,
  listPostgresOrgsWithExpiredFailedDocumentStaging,
  listPostgresOrgsWithPendingDocumentJobs,
  pruneExpiredFailedPostgresDocumentStaging,
  readPostgresDocumentStagingBytes,
  recoverExpiredPostgresDocumentJobs,
  renewPostgresDocumentJobLease,
  resolveStateHome,
  stateDatabaseUrl,
  updatePostgresDocumentJobAtomic,
  updatePostgresDocumentJobProgressCas,
  upsertPostgresDocumentJob,
  withWxFileLock,
  writePostgresDocumentStagingBytes,
  type PostgresDocumentJobRow,
} from "clawql-core";
import type { OfficeExtractOptions } from "clawql-memory/recall/recall";
import { Effect } from "effect";

import {
  DOCUMENT_JOBS_DIR_SEGMENTS,
  hasActiveDocumentJobForHashEffect,
} from "@/lib/managed/live/document-job-hash-guard";
import {
  classifyUploadFile,
  cleanupUnreferencedOriginalForHashEffect,
  getMemoryConsoleUploadMaxBytes,
  markManagedMemoryUploadErasedEffect,
  normalizeUploadFilename,
  uploadManagedMemoryFileEffect,
  type ManagedMemoryUploadRecord,
  type PdfBatchProgress,
  type UploadManagedMemoryFileInput,
} from "@/lib/managed/live/memory-upload";
import {
  resolveDashboardManagedHomeEffect,
  resolveManagedStorePathEffect,
} from "@/lib/managed/org-home";
import type { ManagedSession } from "@/lib/managed/session";

export type DocumentJobStatus = "waiting" | "reading" | "ready" | "failed" | "cancelled";

/** Maximum automatic retries after an initial failure (at most 2 retries = 3 total attempts). */
export const DOCUMENT_JOB_MAX_RETRIES = 2;

/** Multi-server lease TTL (60s) and renewal cadence (15s) while a job is `reading`. */
export const DOCUMENT_JOB_LEASE_TTL_MS = 60_000;
export const DOCUMENT_JOB_LEASE_RENEW_INTERVAL_MS = 15_000;

/** Periodic sweeper interval (60s) to recover expired leases and prune stale failed staging. */
export const DOCUMENT_JOB_SWEEP_INTERVAL_MS = 60_000;

/** Staged bytes for failed jobs are kept for 7 days for retry, then automatically removed. */
export const FAILED_JOB_STAGING_RETENTION_DAYS = 7;
export const FAILED_JOB_STAGING_RETENTION_MS =
  FAILED_JOB_STAGING_RETENTION_DAYS * 24 * 60 * 60 * 1000;

export { hasActiveDocumentJobForHashEffect };

const DOCUMENT_JOBS_STAGING_FOLDER = "Documents/.staging";
const MAX_CONCURRENT_BACKGROUND_JOBS = 2;
const DEFAULT_LEASE_OWNER = `${hostname()}:${process.pid}:${randomBytes(3).toString("hex")}`;

export type DocumentConversionJob = {
  readonly id: string;
  readonly orgId: string;
  readonly filename: string;
  readonly ext: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  /** SHA-256 hex digest of the uploaded bytes (guards shared `Documents/<sha256>.*` cleanup). */
  readonly sha256?: string;
  readonly uploaderUserId: string;
  readonly uploaderEmail: string;
  readonly uploaderDisplayName: string;
  readonly visibility: "org" | "private";
  readonly localOnly: boolean;
  readonly status: DocumentJobStatus;
  /** Number of retries already consumed (0 on first try; max `DOCUMENT_JOB_MAX_RETRIES`). */
  readonly retries: number;
  readonly attempts: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly startedAt?: string;
  readonly finishedAt?: string;
  readonly leaseOwner?: string;
  readonly leaseExpiresAt?: string;
  /** Present while staged bytes exist (`"pg:<jobId>"` in Postgres mode, relative path in file mode). */
  readonly stagingRelPath?: string;
  /** Incremental batch progress for long multi-page PDFs (cleared on ready/cancelled). */
  readonly pagesProcessed?: number;
  readonly totalPages?: number;
  readonly batchProgress?: PdfBatchProgress;
  readonly notePath?: string;
  readonly uploadId?: string;
  readonly notice?: string;
  readonly error?: string;
};

export class DocumentJobLeaseLostError extends Error {
  readonly code = "document_job_lease_lost";
  readonly jobId: string;
  readonly leaseOwner: string;
  constructor(jobId: string, leaseOwner: string) {
    super(`Document job ${jobId} lease lost by ${leaseOwner}.`);
    this.name = "DocumentJobLeaseLostError";
    this.jobId = jobId;
    this.leaseOwner = leaseOwner;
  }
}

/**
 * Safe public API projection for a document conversion job.
 * NEVER exposes `batchProgress` (which holds extracted page text), internal
 * staging paths, or lease metadata in any HTTP API response (T44 Item #1a).
 */
export type PublicDocumentConversionJob = Omit<
  DocumentConversionJob,
  "batchProgress" | "stagingRelPath" | "leaseOwner" | "leaseExpiresAt"
> & {
  readonly canRetry: boolean;
  readonly canCancel: boolean;
};

export function sanitizeDocumentJobForApi(job: DocumentConversionJob): PublicDocumentConversionJob {
  const {
    batchProgress: _dropBatchProgress,
    stagingRelPath,
    leaseOwner: _dropLeaseOwner,
    leaseExpiresAt: _dropLeaseExpiresAt,
    ...safe
  } = job;
  void _dropBatchProgress;
  void _dropLeaseOwner;
  void _dropLeaseExpiresAt;
  return {
    ...safe,
    canRetry: job.status === "failed" && Boolean(stagingRelPath),
    canCancel: job.status === "waiting" || job.status === "reading",
  };
}

const activeControllers = new Map<string, AbortController>();
const activeDrains = new Map<string, Promise<void>>();
const drainAgain = new Set<string>();

function activeControllerKey(orgId: string, jobId: string): string {
  return `${orgId.trim()}:${jobId.trim()}`;
}

function canMutateDocumentJob(
  job: Pick<DocumentConversionJob, "visibility" | "uploaderUserId">,
  requesterUserId: string,
  isAdmin: boolean
): boolean {
  if (job.visibility === "private") {
    return job.uploaderUserId === requesterUserId;
  }
  return isAdmin || job.uploaderUserId === requesterUserId;
}

function isPostgresJobsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(stateDatabaseUrl(env));
}

function toPostgresRow(job: DocumentConversionJob): PostgresDocumentJobRow {
  return {
    jobId: job.id,
    uploaderUserId: job.uploaderUserId,
    status: job.status,
    leaseOwner: job.leaseOwner ?? null,
    leaseExpiresAt: job.leaseExpiresAt ?? null,
    startedAt: job.startedAt ?? null,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    payload: job as unknown as Record<string, unknown>,
  };
}

export function isValidJob(raw: unknown): raw is DocumentConversionJob {
  if (!raw || typeof raw !== "object") return false;
  const obj = raw as Record<string, unknown>;
  return (
    typeof obj.id === "string" && typeof obj.status === "string" && typeof obj.orgId === "string"
  );
}

function safeJobId(jobId: string): string {
  const cleaned = jobId.trim();
  if (!/^[a-zA-Z0-9_-]{4,128}$/.test(cleaned)) {
    throw new Error("invalid_job_id");
  }
  return cleaned;
}

const resolveJobsDirEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, Error> =>
  resolveManagedStorePathEffect({
    orgId: input.orgId,
    segments: [...DOCUMENT_JOBS_DIR_SEGMENTS],
    env: input.env,
  }).pipe(Effect.mapError((e) => new Error(e.detail ?? e.reason)));

async function writeJobFileAtomic(dir: string, job: DocumentConversionJob): Promise<void> {
  const id = safeJobId(job.id);
  await mkdir(dir, { recursive: true });
  const abs = join(dir, `${id}.json`);
  const tmp = `${abs}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, `${JSON.stringify(job, null, 2)}\n`, { mode: 0o600, encoding: "utf8" });
  await rename(tmp, abs);
}

async function readJobFile(dir: string, jobId: string): Promise<DocumentConversionJob | null> {
  try {
    const id = safeJobId(jobId);
    const raw = await readFile(join(dir, `${id}.json`), "utf8");
    const parsed = JSON.parse(raw) as unknown;
    return isValidJob(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function listJobFiles(dir: string): Promise<DocumentConversionJob[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const jobs: DocumentConversionJob[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      const raw = await readFile(join(dir, name), "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (isValidJob(parsed)) jobs.push(parsed);
    } catch {
      // Skip unreadable/temp files
    }
  }
  jobs.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  return jobs;
}

async function withFileJobsLock<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  await mkdir(dir, { recursive: true });
  return withWxFileLock(join(dir, ".queue.lock"), fn);
}

/**
 * Pure fair per-user picker: chooses the oldest `waiting` job belonging to the user
 * with the oldest `startedAt` (`null` / never served first; or next user after
 * `lastServedUserId` when explicitly supplied), so a 500-file batch from user A
 * never starves user B.
 */
export function pickNextFairDocumentJob(
  jobs: readonly DocumentConversionJob[],
  lastServedUserId: string | null = null
): DocumentConversionJob | null {
  const waiting = jobs
    .filter((j) => j.status === "waiting")
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  if (waiting.length === 0) return null;

  const userOrder: string[] = [];
  const firstByUser = new Map<string, DocumentConversionJob>();
  for (const job of waiting) {
    if (!firstByUser.has(job.uploaderUserId)) {
      userOrder.push(job.uploaderUserId);
      firstByUser.set(job.uploaderUserId, job);
    }
  }
  if (userOrder.length === 1) {
    return firstByUser.get(userOrder[0]!) ?? null;
  }

  if (lastServedUserId) {
    const idx = userOrder.indexOf(lastServedUserId);
    const nextUser = idx >= 0 ? userOrder[(idx + 1) % userOrder.length]! : userOrder[0]!;
    return firstByUser.get(nextUser) ?? null;
  }

  // Compute each user's most recent `startedAt` across all jobs; oldest (`null` first) goes next.
  const lastStartedByUser = new Map<string, string>();
  for (const job of jobs) {
    if (!job.startedAt) continue;
    const prev = lastStartedByUser.get(job.uploaderUserId);
    if (!prev || job.startedAt > prev) {
      lastStartedByUser.set(job.uploaderUserId, job.startedAt);
    }
  }

  const rankedUsers = [...userOrder].sort((a, b) => {
    const sa = lastStartedByUser.get(a);
    const sb = lastStartedByUser.get(b);
    if (!sa && sb) return -1;
    if (sa && !sb) return 1;
    if (sa && sb && sa !== sb) return sa.localeCompare(sb);
    const ja = firstByUser.get(a)!;
    const jb = firstByUser.get(b)!;
    return ja.createdAt.localeCompare(jb.createdAt) || ja.id.localeCompare(jb.id);
  });

  return firstByUser.get(rankedUsers[0]!) ?? null;
}

async function storeStagingBytes(input: {
  readonly orgId: string;
  readonly jobId: string;
  readonly ext: string;
  readonly bytes: Uint8Array;
  readonly env: NodeJS.ProcessEnv;
}): Promise<string> {
  if (isPostgresJobsEnabled(input.env)) {
    await writePostgresDocumentStagingBytes({
      orgId: input.orgId,
      jobId: input.jobId,
      bytes: input.bytes,
      env: input.env,
    });
    return `pg:${input.jobId}`;
  }
  const vault = await Effect.runPromise(
    resolveDashboardManagedHomeEffect({ orgId: input.orgId, env: input.env }).pipe(
      Effect.mapError((e) => new Error(e.detail ?? e.reason))
    )
  );
  const cleanExt = input.ext.toLowerCase().replace(/[^.a-z0-9]/g, "");
  const rel = `${DOCUMENT_JOBS_STAGING_FOLDER}/${safeJobId(input.jobId)}${cleanExt}`;
  const stagingRoot = resolve(vault, DOCUMENT_JOBS_STAGING_FOLDER);
  await mkdir(stagingRoot, { recursive: true });
  const abs = resolve(vault, rel);
  if (!abs.startsWith(`${stagingRoot}${sep}`)) {
    throw new Error("invalid_staging_path");
  }
  const tmp = `${abs}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, input.bytes, { mode: 0o600 });
  await rename(tmp, abs);
  return rel;
}

async function loadStagingBytes(input: {
  readonly orgId: string;
  readonly jobId: string;
  readonly stagingRelPath?: string;
  readonly env: NodeJS.ProcessEnv;
}): Promise<Uint8Array> {
  if (isPostgresJobsEnabled(input.env) || input.stagingRelPath?.startsWith("pg:")) {
    const bytes = await readPostgresDocumentStagingBytes({
      orgId: input.orgId,
      jobId: input.jobId,
      env: input.env,
    });
    if (!bytes) throw new Error("staged_file_missing");
    return bytes;
  }
  const rel = input.stagingRelPath?.trim();
  if (!rel) throw new Error("missing_staged_file");
  const vault = await Effect.runPromise(
    resolveDashboardManagedHomeEffect({ orgId: input.orgId, env: input.env }).pipe(
      Effect.mapError((e) => new Error(e.detail ?? e.reason))
    )
  );
  const stagingRoot = resolve(vault, DOCUMENT_JOBS_STAGING_FOLDER);
  const abs = resolve(vault, rel);
  if (!abs.startsWith(`${stagingRoot}${sep}`)) {
    throw new Error("invalid_staging_path");
  }
  return new Uint8Array(await readFile(abs));
}

async function storeStagedPageImages(input: {
  readonly orgId: string;
  readonly jobId: string;
  readonly pageImages: ReadonlyArray<{ readonly page: number; readonly pngBytes: Uint8Array }>;
  readonly env: NodeJS.ProcessEnv;
}): Promise<void> {
  if (input.pageImages.length === 0) return;
  if (isPostgresJobsEnabled(input.env)) {
    for (const img of input.pageImages) {
      if (!Number.isFinite(img.page) || img.page < 1 || img.pngBytes.byteLength === 0) continue;
      await writePostgresDocumentStagingBytes({
        orgId: input.orgId,
        jobId: `${input.jobId}:page:${Math.floor(img.page)}`,
        bytes: img.pngBytes,
        env: input.env,
      });
    }
    return;
  }
  const vault = await Effect.runPromise(
    resolveDashboardManagedHomeEffect({ orgId: input.orgId, env: input.env }).pipe(
      Effect.mapError((e) => new Error(e.detail ?? e.reason))
    )
  );
  const pagesDir = resolve(vault, DOCUMENT_JOBS_STAGING_FOLDER, `${safeJobId(input.jobId)}-pages`);
  const stagingRoot = resolve(vault, DOCUMENT_JOBS_STAGING_FOLDER);
  if (!pagesDir.startsWith(`${stagingRoot}${sep}`)) {
    throw new Error("invalid_staging_path");
  }
  await mkdir(pagesDir, { recursive: true });
  for (const img of input.pageImages) {
    if (!Number.isFinite(img.page) || img.page < 1 || img.pngBytes.byteLength === 0) continue;
    const abs = join(pagesDir, `page-${Math.floor(img.page)}.png`);
    const tmp = `${abs}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    await writeFile(tmp, img.pngBytes, { mode: 0o600 });
    await rename(tmp, abs);
  }
}

async function loadStagedPageImages(input: {
  readonly orgId: string;
  readonly jobId: string;
  readonly env: NodeJS.ProcessEnv;
}): Promise<Array<{ readonly page: number; readonly pngBytes: Uint8Array }>> {
  if (isPostgresJobsEnabled(input.env)) {
    const pageNums = await listPostgresDocumentStagingPageNumbers({
      orgId: input.orgId,
      jobId: input.jobId,
      env: input.env,
    }).catch(() => [] as number[]);
    const out: Array<{ readonly page: number; readonly pngBytes: Uint8Array }> = [];
    for (const p of pageNums) {
      const bytes = await readPostgresDocumentStagingBytes({
        orgId: input.orgId,
        jobId: `${input.jobId}:page:${p}`,
        env: input.env,
      }).catch(() => null);
      if (bytes && bytes.byteLength > 0) out.push({ page: p, pngBytes: bytes });
    }
    return out;
  }
  const vault = await Effect.runPromise(
    resolveDashboardManagedHomeEffect({ orgId: input.orgId, env: input.env }).pipe(
      Effect.catch(() => Effect.succeed(null))
    )
  );
  if (!vault) return [];
  const stagingRoot = resolve(vault, DOCUMENT_JOBS_STAGING_FOLDER);
  const pagesDir = resolve(stagingRoot, `${safeJobId(input.jobId)}-pages`);
  if (!pagesDir.startsWith(`${stagingRoot}${sep}`)) return [];
  const names = await readdir(pagesDir).catch(() => [] as string[]);
  const out: Array<{ readonly page: number; readonly pngBytes: Uint8Array }> = [];
  for (const name of names) {
    const m = /^page-(\d+)\.png$/.exec(name);
    if (!m) continue;
    const page = Number.parseInt(m[1]!, 10);
    if (!Number.isFinite(page) || page < 1) continue;
    const buf = await readFile(join(pagesDir, name)).catch(() => null);
    if (buf && buf.byteLength > 0) out.push({ page, pngBytes: new Uint8Array(buf) });
  }
  out.sort((a, b) => a.page - b.page);
  return out;
}

async function removeStagingBytes(input: {
  readonly orgId: string;
  readonly jobId: string;
  readonly ext?: string;
  readonly stagingRelPath?: string;
  readonly env: NodeJS.ProcessEnv;
}): Promise<void> {
  if (isPostgresJobsEnabled(input.env) || input.stagingRelPath?.startsWith("pg:")) {
    await deletePostgresDocumentStagingForJob({
      orgId: input.orgId,
      jobId: input.jobId,
      env: input.env,
    }).catch(() => undefined);
    return;
  }
  const vault = await Effect.runPromise(
    resolveDashboardManagedHomeEffect({ orgId: input.orgId, env: input.env }).pipe(
      Effect.catch(() => Effect.succeed(null))
    )
  );
  if (!vault) return;
  const stagingRoot = resolve(vault, DOCUMENT_JOBS_STAGING_FOLDER);
  const rel =
    input.stagingRelPath?.trim() ||
    (input.ext
      ? `${DOCUMENT_JOBS_STAGING_FOLDER}/${safeJobId(input.jobId)}${input.ext.toLowerCase().replace(/[^.a-z0-9]/g, "")}`
      : "");
  if (rel) {
    const abs = resolve(vault, rel);
    if (abs.startsWith(`${stagingRoot}${sep}`)) {
      await rm(abs, { force: true }).catch(() => undefined);
    }
  }
  const pagesDir = resolve(stagingRoot, `${safeJobId(input.jobId)}-pages`);
  if (pagesDir.startsWith(`${stagingRoot}${sep}`)) {
    await rm(pagesDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * CAS progress update (T44 Item #3): updates `pagesProcessed`, `totalPages`,
 * `batchProgress`, and renews `leaseExpiresAt` ONLY when `status === "reading"`
 * AND `leaseOwner` still matches. Returns `false` if another replica stole the lease.
 */
export const updateDocumentJobProgressCasEffect = (input: {
  readonly orgId: string;
  readonly jobId: string;
  readonly leaseOwner: string;
  readonly leaseTtlMs?: number;
  readonly progress: PdfBatchProgress;
  readonly nowMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<boolean, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const leaseTtlMs = input.leaseTtlMs ?? DOCUMENT_JOB_LEASE_TTL_MS;
    if (isPostgresJobsEnabled(env)) {
      return yield* Effect.tryPromise({
        try: () =>
          updatePostgresDocumentJobProgressCas({
            orgId: input.orgId,
            jobId: input.jobId,
            leaseOwner: input.leaseOwner,
            leaseTtlMs,
            pagesProcessed: input.progress.pagesProcessed,
            totalPages: input.progress.totalPages,
            batchProgress: input.progress as unknown as Record<string, unknown>,
            nowMs: input.nowMs,
            env,
          }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
    }

    const dir = yield* resolveJobsDirEffect({ orgId: input.orgId, env });
    return yield* Effect.tryPromise({
      try: () =>
        withFileJobsLock(dir, async () => {
          const cur = await readJobFile(dir, input.jobId);
          if (!cur || cur.status !== "reading" || cur.leaseOwner !== input.leaseOwner) {
            return false;
          }
          const nowMs = input.nowMs ?? Date.now();
          const nowIso = new Date(nowMs).toISOString();
          const nextLeaseIso = new Date(nowMs + Math.max(1_000, leaseTtlMs)).toISOString();
          await writeJobFileAtomic(dir, {
            ...cur,
            pagesProcessed: input.progress.pagesProcessed,
            totalPages: input.progress.totalPages,
            batchProgress: input.progress,
            leaseExpiresAt: nextLeaseIso,
            updatedAt: nowIso,
          });
          return true;
        }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });

export const readDocumentJobsEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<DocumentConversionJob[], Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    if (isPostgresJobsEnabled(env)) {
      const rows = yield* Effect.tryPromise({
        try: () => listPostgresDocumentJobs({ orgId: input.orgId, env }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      return rows.filter(isValidJob);
    }
    const dir = yield* resolveJobsDirEffect({ orgId: input.orgId, env });
    return yield* Effect.tryPromise({
      try: () => listJobFiles(dir),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });

export const getDocumentJobEffect = (input: {
  readonly orgId: string;
  readonly jobId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<DocumentConversionJob | null, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    if (isPostgresJobsEnabled(env)) {
      const raw = yield* Effect.tryPromise({
        try: () => getPostgresDocumentJob({ orgId: input.orgId, jobId: input.jobId, env }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      return isValidJob(raw) ? raw : null;
    }
    const dir = yield* resolveJobsDirEffect({ orgId: input.orgId, env });
    return yield* Effect.tryPromise({
      try: () => readJobFile(dir, input.jobId),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });

const mutateOneJobEffect = (input: {
  readonly orgId: string;
  readonly jobId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly change: (current: DocumentConversionJob | null) => DocumentConversionJob | null;
}): Effect.Effect<DocumentConversionJob | null, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    if (isPostgresJobsEnabled(env)) {
      const updated = yield* Effect.tryPromise({
        try: () =>
          updatePostgresDocumentJobAtomic<DocumentConversionJob>({
            orgId: input.orgId,
            jobId: input.jobId,
            env,
            change: (cur) => {
              const next = input.change(cur);
              return next ? { next, row: toPostgresRow(next) } : { next: null };
            },
          }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      return isValidJob(updated) ? updated : null;
    }
    const dir = yield* resolveJobsDirEffect({ orgId: input.orgId, env });
    return yield* Effect.tryPromise({
      try: () =>
        withFileJobsLock(dir, async () => {
          const cur = await readJobFile(dir, input.jobId);
          const next = input.change(cur);
          if (!next) return cur;
          await writeJobFileAtomic(dir, next);
          return next;
        }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });

export const enqueueDocumentConversionJobEffect = (input: {
  readonly session: ManagedSession;
  readonly filename: string;
  readonly bytes: Uint8Array;
  readonly contentType?: string | null;
  readonly visibility?: "org" | "private";
  readonly localOnly?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<DocumentConversionJob, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const orgId = input.session.orgId?.trim();
    if (!orgId) return yield* Effect.fail(new Error("org_required"));

    const uploaderUserId = input.session.userId?.trim();
    if (!uploaderUserId) return yield* Effect.fail(new Error("uploader_required"));

    const classified = classifyUploadFile({
      filename: input.filename,
      contentType: input.contentType,
    });
    if (!classified.ok) {
      return yield* Effect.fail(new Error(classified.error));
    }

    const maxBytes = getMemoryConsoleUploadMaxBytes(env);
    if (input.bytes.byteLength <= 0) return yield* Effect.fail(new Error("empty_file"));
    if (input.bytes.byteLength > maxBytes) return yield* Effect.fail(new Error("file_too_large"));

    const now = new Date().toISOString();
    const jobId = `docjob_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
    const filename = normalizeUploadFilename(input.filename);
    const sha256 = createHash("sha256").update(input.bytes).digest("hex");

    const stagingRelPath = yield* Effect.tryPromise({
      try: () =>
        storeStagingBytes({
          orgId,
          jobId,
          ext: classified.ext,
          bytes: input.bytes,
          env,
        }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });

    const job: DocumentConversionJob = {
      id: jobId,
      orgId,
      filename,
      ext: classified.ext,
      contentType: (input.contentType ?? "").split(";")[0]?.trim() || "",
      sizeBytes: input.bytes.byteLength,
      sha256,
      uploaderUserId,
      uploaderEmail: input.session.email || "",
      uploaderDisplayName: input.session.displayName || input.session.email || "Console",
      visibility: input.visibility === "private" ? "private" : "org",
      localOnly: Boolean(input.localOnly),
      status: "waiting",
      retries: 0,
      attempts: 0,
      createdAt: now,
      updatedAt: now,
      stagingRelPath,
    };

    if (isPostgresJobsEnabled(env)) {
      yield* Effect.tryPromise({
        try: () => upsertPostgresDocumentJob({ orgId, row: toPostgresRow(job), env }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
    } else {
      const dir = yield* resolveJobsDirEffect({ orgId, env });
      yield* Effect.tryPromise({
        try: () => writeJobFileAtomic(dir, job),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
    }

    return job;
  });

/**
 * Recover ONLY `reading` jobs whose lease has expired (`leaseExpiresAt < now`) or is missing.
 * Active leases held by another server replica are never disturbed!
 */
export const recoverInterruptedDocumentJobsEffect = (input: {
  readonly orgId: string;
  readonly nowMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<{ readonly requeued: number; readonly failed: number }, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const nowMs = input.nowMs ?? Date.now();
    if (isPostgresJobsEnabled(env)) {
      const result = yield* Effect.tryPromise({
        try: () =>
          recoverExpiredPostgresDocumentJobs({
            orgId: input.orgId,
            maxRetries: DOCUMENT_JOB_MAX_RETRIES,
            nowMs,
            env,
          }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      for (let i = 0; i < result.failed; i += 1) recordDocumentJobFailureMetric("extract");
      if (result.failed > 0) {
        const jobs = yield* readDocumentJobsEffect({ orgId: input.orgId, env }).pipe(
          Effect.catch(() => Effect.succeed([] as DocumentConversionJob[]))
        );
        for (const job of jobs) {
          if (job.status === "failed" && !job.notePath && job.sha256) {
            yield* cleanupUnreferencedOriginalForHashEffect({
              orgId: input.orgId,
              sha256: job.sha256,
              ext: job.ext,
              env,
            }).pipe(Effect.ignore);
          }
        }
      }
      return result;
    }

    const dir = yield* resolveJobsDirEffect({ orgId: input.orgId, env });
    const recovered = yield* Effect.tryPromise({
      try: () =>
        withFileJobsLock(dir, async () => {
          const jobs = await listJobFiles(dir);
          const nowIso = new Date(nowMs).toISOString();
          let requeued = 0;
          let failed = 0;
          const newlyFailed: DocumentConversionJob[] = [];
          for (const job of jobs) {
            if (job.status !== "reading") continue;
            const expiresMs = job.leaseExpiresAt ? Date.parse(job.leaseExpiresAt) : Number.NaN;
            // Never disturb an active lease whose TTL has not expired.
            if (Number.isFinite(expiresMs) && expiresMs > nowMs) continue;
            if (job.retries < DOCUMENT_JOB_MAX_RETRIES) {
              requeued += 1;
              await writeJobFileAtomic(dir, {
                ...job,
                status: "waiting",
                retries: job.retries + 1,
                leaseOwner: undefined,
                leaseExpiresAt: undefined,
                updatedAt: nowIso,
              });
            } else {
              failed += 1;
              const failedJob: DocumentConversionJob = {
                ...job,
                status: "failed",
                leaseOwner: undefined,
                leaseExpiresAt: undefined,
                updatedAt: nowIso,
                finishedAt: nowIso,
                error: "Interrupted after maximum retries (lease expired).",
              };
              await writeJobFileAtomic(dir, failedJob);
              recordDocumentJobFailureMetric("extract");
              newlyFailed.push(failedJob);
            }
          }
          return { requeued, failed, newlyFailed };
        }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    for (const job of recovered.newlyFailed) {
      if (!job.notePath && job.sha256) {
        yield* cleanupUnreferencedOriginalForHashEffect({
          orgId: input.orgId,
          sha256: job.sha256,
          ext: job.ext,
          env,
        }).pipe(Effect.ignore);
      }
    }
    return { requeued: recovered.requeued, failed: recovered.failed };
  });

async function cleanupCancelledJobArtifacts(input: {
  readonly session: ManagedSession;
  readonly orgId: string;
  readonly notePath: string;
  readonly env: NodeJS.ProcessEnv;
}): Promise<void> {
  try {
    const { eraseManagedMemorySubjectEffect } = await import("@/lib/managed/live/memory");
    await Effect.runPromise(
      eraseManagedMemorySubjectEffect({
        session: input.session,
        subject: input.notePath,
        actor: input.session.displayName || input.session.email || "Console",
        acceptIrreversible: true,
        acceptAuditKept: true,
        orgId: input.orgId,
        env: input.env,
      }).pipe(Effect.catch(() => Effect.void))
    );
  } catch {
    // Fall through to upload/original cleanup
  }
  await Effect.runPromise(
    markManagedMemoryUploadErasedEffect({
      orgId: input.orgId,
      notePath: input.notePath,
      env: input.env,
    }).pipe(Effect.catch(() => Effect.void))
  );
}

export type ProcessNextJobOptions = {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly leaseOwner?: string;
  readonly leaseTtlMs?: number;
  readonly leaseRenewIntervalMs?: number;
  readonly maxPdfPages?: number;
  readonly doclingBatchSize?: number;
  readonly officeOptions?: OfficeExtractOptions;
  readonly doclingFetchImpl?: typeof fetch;
  readonly uploadImpl?: (
    input: UploadManagedMemoryFileInput
  ) => Effect.Effect<
    { readonly upload: ManagedMemoryUploadRecord; readonly notePath: string },
    Error
  >;
};

/**
 * Claim the next fair waiting job with a lease and process it.
 * Returns `null` when no waiting job exists.
 */
export const processNextDocumentJobEffect = (
  input: ProcessNextJobOptions
): Effect.Effect<DocumentConversionJob | null, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const leaseOwner = input.leaseOwner?.trim() || DEFAULT_LEASE_OWNER;
    const leaseTtlMs = input.leaseTtlMs ?? DOCUMENT_JOB_LEASE_TTL_MS;
    const renewEveryMs = input.leaseRenewIntervalMs ?? DOCUMENT_JOB_LEASE_RENEW_INTERVAL_MS;

    // Recover any expired leases first (active leases on other replicas stay untouched).
    yield* recoverInterruptedDocumentJobsEffect({ orgId: input.orgId, env }).pipe(
      Effect.catch(() => Effect.succeed({ requeued: 0, failed: 0 }))
    );

    let claimed: DocumentConversionJob | null = null;
    if (isPostgresJobsEnabled(env)) {
      const raw = yield* Effect.tryPromise({
        try: () =>
          claimNextFairPostgresDocumentJob({
            orgId: input.orgId,
            leaseOwner,
            leaseTtlMs,
            env,
          }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      claimed = isValidJob(raw) ? raw : null;
    } else {
      const dir = yield* resolveJobsDirEffect({ orgId: input.orgId, env });
      claimed = yield* Effect.tryPromise({
        try: () =>
          withFileJobsLock(dir, async () => {
            const jobs = await listJobFiles(dir);
            const picked = pickNextFairDocumentJob(jobs, null);
            if (!picked) return null;
            const nowMs = Date.now();
            const nowIso = new Date(nowMs).toISOString();
            const leaseExpiresIso = new Date(nowMs + Math.max(1_000, leaseTtlMs)).toISOString();
            const next: DocumentConversionJob = {
              ...picked,
              status: "reading",
              attempts: picked.attempts + 1,
              leaseOwner,
              leaseExpiresAt: leaseExpiresIso,
              startedAt: nowIso,
              updatedAt: nowIso,
              error: undefined,
            };
            await writeJobFileAtomic(dir, next);
            return next;
          }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
    }

    if (!claimed) return null;

    const controller = new AbortController();
    const ctrlKey = activeControllerKey(input.orgId, claimed.id);
    activeControllers.set(ctrlKey, controller);

    // Renew lease periodically while reading so long OCR/Office jobs never get stolen mid-flight.
    const renewTimer = setInterval(
      () => {
        if (controller.signal.aborted) return;
        if (isPostgresJobsEnabled(env)) {
          void renewPostgresDocumentJobLease({
            orgId: input.orgId,
            jobId: claimed!.id,
            leaseOwner,
            leaseTtlMs,
            env,
          }).catch(() => undefined);
        } else {
          void Effect.runPromise(
            mutateOneJobEffect({
              orgId: input.orgId,
              jobId: claimed!.id,
              env,
              change: (cur) => {
                if (!cur || cur.status !== "reading" || cur.leaseOwner !== leaseOwner) return null;
                const nowMs = Date.now();
                return {
                  ...cur,
                  leaseExpiresAt: new Date(nowMs + Math.max(1_000, leaseTtlMs)).toISOString(),
                  updatedAt: new Date(nowMs).toISOString(),
                };
              },
            })
          ).catch(() => undefined);
        }
      },
      Math.max(500, renewEveryMs)
    );
    renewTimer.unref?.();

    const session: ManagedSession = {
      mode: "supabase",
      userId: claimed.uploaderUserId,
      orgId: claimed.orgId,
      orgName: claimed.orgId,
      planLabel: "Managed",
      initials: (claimed.uploaderDisplayName || "U").slice(0, 2).toUpperCase(),
      email: claimed.uploaderEmail,
      displayName: claimed.uploaderDisplayName,
      role: "Member",
    };

    try {
      const rawBytes = yield* Effect.tryPromise({
        try: () =>
          loadStagingBytes({
            orgId: input.orgId,
            jobId: claimed!.id,
            stagingRelPath: claimed!.stagingRelPath,
            env,
          }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });

      // Check cancellation BEFORE starting conversion.
      const preCheck = yield* getDocumentJobEffect({
        orgId: input.orgId,
        jobId: claimed.id,
        env,
      });
      if (controller.signal.aborted || !preCheck || preCheck.status === "cancelled") {
        yield* Effect.tryPromise({
          try: () =>
            removeStagingBytes({
              orgId: input.orgId,
              jobId: claimed!.id,
              ext: claimed!.ext,
              stagingRelPath: claimed!.stagingRelPath,
              env,
            }),
          catch: () => undefined,
        }).pipe(Effect.ignore);
        if ((!preCheck || preCheck.status === "cancelled") && claimed.sha256) {
          yield* cleanupUnreferencedOriginalForHashEffect({
            orgId: input.orgId,
            sha256: claimed.sha256,
            ext: claimed.ext,
            env,
          }).pipe(Effect.ignore);
        }
        return preCheck ?? { ...claimed, status: "cancelled" };
      }

      const runUpload = input.uploadImpl ?? uploadManagedMemoryFileEffect;
      const uploadOutcome = yield* runUpload({
        session,
        filename: claimed.filename,
        bytes: rawBytes,
        contentType: claimed.contentType || null,
        env,
        visibility: claimed.visibility,
        localOnly: claimed.localOnly,
        jobId: claimed.id,
        leaseOwner,
        maxPdfPages: input.maxPdfPages,
        doclingBatchSize: input.doclingBatchSize,
        resumeProgress: preCheck.batchProgress,
        loadRestoredPageImages: () =>
          loadStagedPageImages({ orgId: input.orgId, jobId: claimed!.id, env }),
        onSaveBatchPageImages: async (batchPageImages) => {
          if (batchPageImages.length === 0) return;
          // Verify lease before writing page pictures (Item #2: pictures saved BEFORE progress!).
          const cur = await Effect.runPromise(
            getDocumentJobEffect({ orgId: input.orgId, jobId: claimed!.id, env })
          );
          if (!cur || cur.status !== "reading" || cur.leaseOwner !== leaseOwner) {
            controller.abort();
            throw new DocumentJobLeaseLostError(claimed!.id, leaseOwner);
          }
          await storeStagedPageImages({
            orgId: input.orgId,
            jobId: claimed!.id,
            pageImages: batchPageImages,
            env,
          });
        },
        onBatchProgress: async (progress) => {
          // Item #3: strictly verify `leaseOwner` via CAS when committing progress (AFTER pictures!).
          const updated = await Effect.runPromise(
            updateDocumentJobProgressCasEffect({
              orgId: input.orgId,
              jobId: claimed!.id,
              leaseOwner,
              leaseTtlMs,
              progress,
              env,
            })
          );
          if (!updated) {
            controller.abort();
            throw new DocumentJobLeaseLostError(claimed!.id, leaseOwner);
          }
        },
        officeOptions: input.officeOptions,
        signal: controller.signal,
        doclingFetchImpl: input.doclingFetchImpl,
      }).pipe(Effect.result);

      if (uploadOutcome._tag === "Success") {
        const res = uploadOutcome.success;
        let cancelledDuringRead = false;
        let lostLeaseDuringRead = false;
        const finalJob = yield* mutateOneJobEffect({
          orgId: input.orgId,
          jobId: claimed.id,
          env,
          change: (cur) => {
            if (!cur || cur.status === "cancelled" || controller.signal.aborted) {
              cancelledDuringRead = true;
              if (!cur) return null;
              const now = new Date().toISOString();
              return {
                ...cur,
                status: "cancelled",
                leaseOwner: undefined,
                leaseExpiresAt: undefined,
                batchProgress: undefined,
                notePath: undefined,
                uploadId: undefined,
                stagingRelPath: undefined,
                updatedAt: now,
                finishedAt: cur.finishedAt ?? now,
              };
            }
            if (cur.status !== "reading" || cur.leaseOwner !== leaseOwner) {
              lostLeaseDuringRead = true;
              return null;
            }
            const now = new Date().toISOString();
            return {
              ...cur,
              status: "ready",
              leaseOwner: undefined,
              leaseExpiresAt: undefined,
              batchProgress: undefined,
              pagesProcessed: res.upload.pagesRead ?? cur.pagesProcessed,
              totalPages: res.upload.totalPages ?? cur.totalPages,
              notePath: res.notePath,
              uploadId: res.upload.id,
              notice: res.upload.notice,
              error: undefined,
              updatedAt: now,
              finishedAt: now,
              stagingRelPath: undefined,
            };
          },
        });

        // Only delete staged bytes when we still own the job or it was cancelled.
        if (!lostLeaseDuringRead) {
          yield* Effect.tryPromise({
            try: () =>
              removeStagingBytes({
                orgId: input.orgId,
                jobId: claimed!.id,
                ext: claimed!.ext,
                stagingRelPath: claimed!.stagingRelPath,
                env,
              }),
            catch: () => undefined,
          }).pipe(Effect.ignore);
        }

        // Item #7: if cancelled (or lease was lost to another replica), remove our orphan artifacts!
        if (cancelledDuringRead || lostLeaseDuringRead) {
          yield* Effect.tryPromise({
            try: () =>
              cleanupCancelledJobArtifacts({
                session,
                orgId: input.orgId,
                notePath: res.notePath,
                env,
              }),
            catch: () => undefined,
          }).pipe(Effect.ignore);
          if (cancelledDuringRead && claimed.sha256) {
            yield* cleanupUnreferencedOriginalForHashEffect({
              orgId: input.orgId,
              sha256: claimed.sha256,
              ext: claimed.ext,
              env,
            }).pipe(Effect.ignore);
          }
        }

        return finalJob ?? claimed;
      }

      if (uploadOutcome.failure instanceof DocumentJobLeaseLostError) {
        return (
          (yield* getDocumentJobEffect({ orgId: input.orgId, jobId: claimed.id, env })) ?? claimed
        );
      }

      const errMsg =
        uploadOutcome.failure instanceof Error
          ? uploadOutcome.failure.message
          : String(uploadOutcome.failure);

      const permanentFailure =
        controller.signal.aborted ||
        errMsg === "job_cancelled" ||
        errMsg === "file_too_large" ||
        errMsg === "type_not_allowed" ||
        errMsg === "empty_file" ||
        errMsg === "empty_content" ||
        errMsg.includes("isolated_converter_required") ||
        /password-protected|zip_bomb|unpacked|compression ratio|damaged|corrupt|unsafe_xml|XML entity/i.test(
          errMsg
        );

      const finalJob = yield* mutateOneJobEffect({
        orgId: input.orgId,
        jobId: claimed.id,
        env,
        change: (cur) => {
          if (!cur || cur.status === "cancelled") return cur;
          // Never clobber another replica's active lease or completed state.
          if (cur.status !== "reading" || cur.leaseOwner !== leaseOwner) return null;
          const now = new Date().toISOString();
          if (controller.signal.aborted) {
            return {
              ...cur,
              status: "cancelled",
              leaseOwner: undefined,
              leaseExpiresAt: undefined,
              batchProgress: undefined,
              stagingRelPath: undefined,
              updatedAt: now,
              finishedAt: now,
            };
          }
          if (!permanentFailure && cur.retries < DOCUMENT_JOB_MAX_RETRIES) {
            return {
              ...cur,
              status: "waiting",
              retries: cur.retries + 1,
              leaseOwner: undefined,
              leaseExpiresAt: undefined,
              error: errMsg,
              updatedAt: now,
            };
          }
          recordDocumentJobFailureMetric(cur.ext === ".pdf" ? "ocr" : "office");
          return {
            ...cur,
            status: "failed",
            leaseOwner: undefined,
            leaseExpiresAt: undefined,
            error: errMsg,
            updatedAt: now,
            finishedAt: now,
          };
        },
      });
      if (
        finalJob &&
        (finalJob.status === "failed" || finalJob.status === "cancelled") &&
        !finalJob.notePath &&
        (finalJob.sha256 ?? claimed.sha256)
      ) {
        yield* cleanupUnreferencedOriginalForHashEffect({
          orgId: input.orgId,
          sha256: finalJob.sha256 ?? claimed.sha256,
          ext: finalJob.ext,
          env,
        }).pipe(Effect.ignore);
      }
      return finalJob ?? claimed;
    } catch (cause) {
      if (cause instanceof DocumentJobLeaseLostError) {
        return (
          (yield* getDocumentJobEffect({ orgId: input.orgId, jobId: claimed.id, env })) ?? claimed
        );
      }
      const errMsg = cause instanceof Error ? cause.message : String(cause);
      const finalJob = yield* mutateOneJobEffect({
        orgId: input.orgId,
        jobId: claimed.id,
        env,
        change: (cur) => {
          if (!cur || cur.status === "cancelled") return cur;
          if (cur.status !== "reading" || cur.leaseOwner !== leaseOwner) return null;
          const now = new Date().toISOString();
          if (!controller.signal.aborted) {
            recordDocumentJobFailureMetric(cur.ext === ".pdf" ? "ocr" : "office");
          }
          return {
            ...cur,
            status: controller.signal.aborted ? "cancelled" : "failed",
            leaseOwner: undefined,
            leaseExpiresAt: undefined,
            ...(controller.signal.aborted ? { batchProgress: undefined } : {}),
            error: controller.signal.aborted ? undefined : errMsg,
            updatedAt: now,
            finishedAt: now,
          };
        },
      });
      if (
        finalJob &&
        (finalJob.status === "failed" || finalJob.status === "cancelled") &&
        !finalJob.notePath &&
        (finalJob.sha256 ?? claimed.sha256)
      ) {
        yield* cleanupUnreferencedOriginalForHashEffect({
          orgId: input.orgId,
          sha256: finalJob.sha256 ?? claimed.sha256,
          ext: finalJob.ext,
          env,
        }).pipe(Effect.ignore);
      }
      return finalJob ?? claimed;
    } finally {
      clearInterval(renewTimer);
      activeControllers.delete(ctrlKey);
    }
  });

export const cancelDocumentJobEffect = (input: {
  readonly orgId: string;
  readonly jobId: string;
  readonly requesterUserId: string;
  readonly isAdmin?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<DocumentConversionJob | null, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;

    let allowed = false;
    let existingNotePath: string | null = null;
    let existingExt = "";
    let existingStaging: string | undefined;

    const updated = yield* mutateOneJobEffect({
      orgId: input.orgId,
      jobId: input.jobId,
      env,
      change: (target) => {
        if (!target) return null;
        if (!canMutateDocumentJob(target, input.requesterUserId, Boolean(input.isAdmin))) {
          return null;
        }
        allowed = true;
        existingExt = target.ext;
        existingStaging = target.stagingRelPath;
        if (target.status === "ready") {
          return target;
        }
        if (target.notePath) existingNotePath = target.notePath;
        const now = new Date().toISOString();
        return {
          ...target,
          status: "cancelled",
          leaseOwner: undefined,
          leaseExpiresAt: undefined,
          batchProgress: undefined,
          stagingRelPath: undefined,
          updatedAt: now,
          finishedAt: now,
        };
      },
    });

    if (!allowed || !updated) return null;

    // Abort in-flight worker ONLY after org + ownership/T43 authorization succeeded.
    const controller = activeControllers.get(activeControllerKey(input.orgId, updated.id));
    if (controller) controller.abort();

    yield* Effect.tryPromise({
      try: () =>
        removeStagingBytes({
          orgId: input.orgId,
          jobId: updated.id,
          ext: existingExt,
          stagingRelPath: existingStaging,
          env,
        }),
      catch: () => undefined,
    }).pipe(Effect.ignore);

    if (existingNotePath && updated.status === "cancelled") {
      const cleanupSession: ManagedSession = {
        mode: "supabase",
        userId: updated.uploaderUserId,
        orgId: updated.orgId,
        orgName: updated.orgId,
        planLabel: "Managed",
        initials: "CN",
        email: updated.uploaderEmail,
        displayName: updated.uploaderDisplayName,
        role: "Member",
      };
      yield* Effect.tryPromise({
        try: () =>
          cleanupCancelledJobArtifacts({
            session: cleanupSession,
            orgId: input.orgId,
            notePath: existingNotePath!,
            env,
          }),
        catch: () => undefined,
      }).pipe(Effect.ignore);
    }

    if (updated.status === "cancelled" && updated.sha256) {
      yield* cleanupUnreferencedOriginalForHashEffect({
        orgId: input.orgId,
        sha256: updated.sha256,
        ext: existingExt || updated.ext,
        env,
      }).pipe(Effect.ignore);
    }

    return updated;
  });

export const retryDocumentJobEffect = (input: {
  readonly orgId: string;
  readonly jobId: string;
  readonly requesterUserId: string;
  readonly isAdmin?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<DocumentConversionJob | null, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    let ok = false;
    const updated = yield* mutateOneJobEffect({
      orgId: input.orgId,
      jobId: input.jobId,
      env,
      change: (target) => {
        if (!target) return null;
        if (!canMutateDocumentJob(target, input.requesterUserId, Boolean(input.isAdmin))) {
          return null;
        }
        if (target.status !== "failed" || !target.stagingRelPath) return null;
        ok = true;
        const now = new Date().toISOString();
        return {
          ...target,
          status: "waiting",
          retries: 0,
          leaseOwner: undefined,
          leaseExpiresAt: undefined,
          error: undefined,
          updatedAt: now,
          finishedAt: undefined,
        };
      },
    });
    return ok ? updated : null;
  });

/** Private jobs of one person, including files that have not become a note yet. */
export const listPrivateDocumentJobsForOwnerEffect = (input: {
  readonly orgId: string;
  readonly ownerUserId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<readonly DocumentConversionJob[], Error> =>
  readDocumentJobsEffect(input).pipe(
    Effect.map((jobs) =>
      jobs.filter((j) => j.visibility === "private" && j.uploaderUserId === input.ownerUserId)
    )
  );

/** Change who may see the job behind a note. The jobs list carries the file name. */
export const setDocumentJobVisibilityEffect = (input: {
  readonly orgId: string;
  readonly notePath: string;
  readonly visibility: "org" | "private";
  readonly ownerUserId?: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const jobs = yield* readDocumentJobsEffect(input);
    for (const job of jobs.filter((j) => j.notePath === input.notePath)) {
      yield* mutateOneJobEffect({
        orgId: input.orgId,
        jobId: job.id,
        env: input.env,
        change: (cur) =>
          cur
            ? {
                ...cur,
                visibility: input.visibility,
                uploaderUserId: input.ownerUserId ?? cur.uploaderUserId,
              }
            : null,
      });
    }
  });

/**
 * Give one person's private jobs to another person.
 * A job being read goes back to waiting without its lease. The reader then drops what it made
 * for the old owner, and the next read creates the note for the new owner.
 */
export const reassignPrivateDocumentJobsEffect = (input: {
  readonly orgId: string;
  readonly fromUserId: string;
  readonly toUserId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<number, Error> =>
  Effect.gen(function* () {
    const jobs = yield* listPrivateDocumentJobsForOwnerEffect({
      orgId: input.orgId,
      ownerUserId: input.fromUserId,
      env: input.env,
    });
    for (const job of jobs) {
      yield* mutateOneJobEffect({
        orgId: input.orgId,
        jobId: job.id,
        env: input.env,
        change: (cur) => {
          if (!cur) return null;
          const next = { ...cur, uploaderUserId: input.toUserId };
          return cur.status === "reading"
            ? { ...next, status: "waiting", leaseOwner: undefined, leaseExpiresAt: undefined }
            : next;
        },
      });
    }
    return jobs.length;
  });

export const deleteDocumentJobRecordsEffect = (input: {
  readonly orgId: string;
  readonly notePath?: string | null;
  readonly jobId?: string | null;
  readonly uploadId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<number, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const jobs = yield* readDocumentJobsEffect({ orgId: input.orgId, env });
    const matched = jobs.filter(
      (j) =>
        (input.jobId && j.id === input.jobId) ||
        (input.notePath && j.notePath === input.notePath) ||
        (input.uploadId && j.uploadId === input.uploadId)
    );
    if (matched.length === 0) return 0;

    if (isPostgresJobsEnabled(env)) {
      for (const job of matched) {
        const ctrl = activeControllers.get(activeControllerKey(input.orgId, job.id));
        if (ctrl) ctrl.abort();
        yield* Effect.tryPromise({
          try: () => deletePostgresDocumentJob({ orgId: input.orgId, jobId: job.id, env }),
          catch: () => undefined,
        }).pipe(Effect.ignore);
        yield* Effect.tryPromise({
          try: () =>
            removeStagingBytes({
              orgId: input.orgId,
              jobId: job.id,
              ext: job.ext,
              stagingRelPath: job.stagingRelPath,
              env,
            }),
          catch: () => undefined,
        }).pipe(Effect.ignore);
        if (!job.notePath && job.sha256) {
          yield* cleanupUnreferencedOriginalForHashEffect({
            orgId: input.orgId,
            sha256: job.sha256,
            ext: job.ext,
            env,
          }).pipe(Effect.ignore);
        }
      }
      return matched.length;
    }

    const dir = yield* resolveJobsDirEffect({ orgId: input.orgId, env });
    for (const job of matched) {
      const ctrl = activeControllers.get(activeControllerKey(input.orgId, job.id));
      if (ctrl) ctrl.abort();
      yield* Effect.tryPromise({
        try: () => rm(join(dir, `${safeJobId(job.id)}.json`), { force: true }),
        catch: () => undefined,
      }).pipe(Effect.ignore);
      yield* Effect.tryPromise({
        try: () =>
          removeStagingBytes({
            orgId: input.orgId,
            jobId: job.id,
            ext: job.ext,
            stagingRelPath: job.stagingRelPath,
            env,
          }),
        catch: () => undefined,
      }).pipe(Effect.ignore);
      if (!job.notePath && job.sha256) {
        yield* cleanupUnreferencedOriginalForHashEffect({
          orgId: input.orgId,
          sha256: job.sha256,
          ext: job.ext,
          env,
        }).pipe(Effect.ignore);
      }
    }
    return matched.length;
  });

/**
 * Non-blocking background drain loop for an org. Yields between jobs via `setImmediate`
 * so large batches (e.g. 500 files) never starve HTTP requests or Agent Chat turns.
 */
export function scheduleDocumentJobDrain(input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly leaseOwner?: string;
}): void {
  const key = input.orgId.trim();
  if (!key) return;
  if (activeDrains.has(key)) {
    // The running drain may have just seen an empty queue, so it looks once more when it ends.
    drainAgain.add(key);
    return;
  }

  const task = (async () => {
    try {
      await Effect.runPromise(
        recoverInterruptedDocumentJobsEffect({ orgId: key, env: input.env })
      ).catch(() => undefined);

      const worker = async () => {
        for (;;) {
          await new Promise<void>((r) => setImmediate(r));
          const processed = await Effect.runPromise(
            processNextDocumentJobEffect({
              orgId: key,
              env: input.env,
              leaseOwner: input.leaseOwner,
            })
          ).catch(() => null);
          if (!processed) break;
        }
      };

      const workers = Array.from({ length: MAX_CONCURRENT_BACKGROUND_JOBS }, () => worker());
      await Promise.all(workers);
    } finally {
      activeDrains.delete(key);
      if (drainAgain.delete(key)) scheduleDocumentJobDrain(input);
    }
  })();

  activeDrains.set(key, task);
}

/** Await an org's background document work, including a drain queued behind it (for tests). */
export async function waitForDocumentJobDrainForTests(orgId: string): Promise<void> {
  for (let task = activeDrains.get(orgId); task; task = activeDrains.get(orgId)) await task;
}

/**
 * Item #6 — Discover all orgs with waiting or expired-lease `reading` jobs on server boot,
 * recover expired leases, and kick the background worker immediately without waiting for a
 * new upload. Wired into `apps/dashboard/src/instrumentation.ts`.
 */
export async function startDocumentJobStartupRecovery(
  env: NodeJS.ProcessEnv = process.env
): Promise<{ readonly orgsResumed: readonly string[] }> {
  const orgIds = new Set<string>();

  if (isPostgresJobsEnabled(env)) {
    const pgOrgs = await listPostgresOrgsWithPendingDocumentJobs(env).catch(() => [] as string[]);
    for (const id of pgOrgs) orgIds.add(id);
  } else {
    const home = resolveStateHome(env);
    const orgsRoot = join(home, "orgs");
    const entries = await readdir(orgsRoot, { withFileTypes: true }).catch(() => []);
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const orgId = ent.name;
      const jobsDir = join(orgsRoot, orgId, ...DOCUMENT_JOBS_DIR_SEGMENTS);
      const jobs = await listJobFiles(jobsDir);
      const nowMs = Date.now();
      const hasPending = jobs.some(
        (j) =>
          j.status === "waiting" ||
          (j.status === "reading" && (!j.leaseExpiresAt || Date.parse(j.leaseExpiresAt) <= nowMs))
      );
      if (hasPending) orgIds.add(orgId);
    }
  }

  const resumed = [...orgIds];
  for (const orgId of resumed) {
    await Effect.runPromise(recoverInterruptedDocumentJobsEffect({ orgId, env })).catch(
      () => undefined
    );
    scheduleDocumentJobDrain({ orgId, env });
  }
  return { orgsResumed: resumed };
}

/**
 * Item #7 — Remove staged bytes (`clawql_document_staging` / `Documents/.staging`) for
 * `failed` jobs older than 7 days (configurable via `retentionMs` for tests) and clear
 * `stagingRelPath` so the UI stops offering retry on pruned uploads.
 */
export const pruneExpiredFailedDocumentStagingEffect = (input: {
  readonly orgId: string;
  readonly nowMs?: number;
  readonly retentionMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<number, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const nowMs = input.nowMs ?? Date.now();
    const retentionMs = input.retentionMs ?? FAILED_JOB_STAGING_RETENTION_MS;
    const cutoffMs = nowMs - retentionMs;
    const cutoffIso = new Date(cutoffMs).toISOString();

    if (isPostgresJobsEnabled(env)) {
      const pruned = yield* Effect.tryPromise({
        try: () =>
          pruneExpiredFailedPostgresDocumentStaging({
            orgId: input.orgId,
            olderThanIso: cutoffIso,
            env,
          }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      if (pruned > 0) {
        const jobs = yield* readDocumentJobsEffect({ orgId: input.orgId, env }).pipe(
          Effect.catch(() => Effect.succeed([] as DocumentConversionJob[]))
        );
        for (const job of jobs) {
          if (job.status === "failed" && !job.notePath && job.sha256) {
            yield* cleanupUnreferencedOriginalForHashEffect({
              orgId: input.orgId,
              sha256: job.sha256,
              ext: job.ext,
              env,
            }).pipe(Effect.ignore);
          }
        }
      }
      return pruned;
    }

    const dir = yield* resolveJobsDirEffect({ orgId: input.orgId, env });
    const prunedResult = yield* Effect.tryPromise({
      try: () =>
        withFileJobsLock(dir, async () => {
          const jobs = await listJobFiles(dir);
          let pruned = 0;
          const prunedJobs: DocumentConversionJob[] = [];
          for (const job of jobs) {
            if (job.status !== "failed" || (!job.stagingRelPath && !job.batchProgress)) continue;
            const ts = Date.parse(job.finishedAt ?? job.updatedAt);
            if (!Number.isFinite(ts) || ts >= cutoffMs) continue;
            await removeStagingBytes({
              orgId: input.orgId,
              jobId: job.id,
              ext: job.ext,
              stagingRelPath: job.stagingRelPath,
              env,
            });
            await writeJobFileAtomic(dir, {
              ...job,
              stagingRelPath: undefined,
              batchProgress: undefined,
            });
            prunedJobs.push(job);
            pruned += 1;
          }
          return { pruned, prunedJobs };
        }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    for (const job of prunedResult.prunedJobs) {
      if (!job.notePath && job.sha256) {
        yield* cleanupUnreferencedOriginalForHashEffect({
          orgId: input.orgId,
          sha256: job.sha256,
          ext: job.ext,
          env,
        }).pipe(Effect.ignore);
      }
    }
    return prunedResult.pruned;
  });

/**
 * Run one full sweep across all orgs:
 * 1. Recover expired `reading` leases and resume waiting jobs (Item #6).
 * 2. Prune staged bytes for `failed` jobs older than 7 days (Item #7).
 */
export async function runDocumentJobSweepOnce(input?: {
  readonly env?: NodeJS.ProcessEnv;
  readonly nowMs?: number;
  readonly retentionMs?: number;
}): Promise<{
  readonly orgsResumed: readonly string[];
  readonly failedStagingPruned: number;
}> {
  const env = input?.env ?? process.env;
  const nowMs = input?.nowMs ?? Date.now();
  const retentionMs = input?.retentionMs ?? FAILED_JOB_STAGING_RETENTION_MS;
  const cutoffIso = new Date(nowMs - retentionMs).toISOString();

  const { orgsResumed } = await startDocumentJobStartupRecovery(env);

  let failedStagingPruned = 0;
  const pruneOrgs = new Set<string>();
  if (isPostgresJobsEnabled(env)) {
    const pgOrgs = await listPostgresOrgsWithExpiredFailedDocumentStaging({
      olderThanIso: cutoffIso,
      env,
    }).catch(() => [] as string[]);
    for (const id of pgOrgs) pruneOrgs.add(id);
  } else {
    const home = resolveStateHome(env);
    const entries = await readdir(join(home, "orgs"), { withFileTypes: true }).catch(() => []);
    for (const ent of entries) {
      if (ent.isDirectory()) pruneOrgs.add(ent.name);
    }
  }

  for (const orgId of pruneOrgs) {
    const count = await Effect.runPromise(
      pruneExpiredFailedDocumentStagingEffect({ orgId, nowMs, retentionMs, env })
    ).catch(() => 0);
    failedStagingPruned += count;
  }

  return { orgsResumed, failedStagingPruned };
}

/**
 * T31 Step 1 — Refresh Prometheus gauges for waiting jobs, failed jobs, and
 * age in seconds of the oldest waiting T44 document conversion job across all orgs.
 */
export function refreshDocumentJobQueueMetricsEffect(
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now()
): Effect.Effect<{
  readonly waiting: number;
  readonly failed: number;
  readonly oldestWaitingAgeSeconds: number;
}> {
  return Effect.tryPromise({
    try: async () => {
      const orgIds = new Set<string>();
      if (isPostgresJobsEnabled(env)) {
        const pgOrgs = await listPostgresOrgsWithPendingDocumentJobs(env).catch(
          () => [] as string[]
        );
        for (const id of pgOrgs) orgIds.add(id);
      } else {
        const home = resolveStateHome(env);
        const entries = await readdir(join(home, "orgs"), { withFileTypes: true }).catch(() => []);
        for (const ent of entries) {
          if (ent.isDirectory()) orgIds.add(ent.name);
        }
      }

      let waiting = 0;
      let failed = 0;
      let oldestWaitingMs = Number.POSITIVE_INFINITY;

      for (const orgId of orgIds) {
        const jobs = await Effect.runPromise(readDocumentJobsEffect({ orgId, env })).catch(
          () => [] as DocumentConversionJob[]
        );
        for (const job of jobs) {
          if (job.status === "waiting") {
            waiting += 1;
            const ts = Date.parse(job.createdAt);
            if (Number.isFinite(ts) && ts < oldestWaitingMs) {
              oldestWaitingMs = ts;
            }
          } else if (job.status === "failed") {
            failed += 1;
          }
        }
      }

      const oldestWaitingAgeSeconds =
        waiting > 0 && Number.isFinite(oldestWaitingMs)
          ? Math.max(0, (nowMs - oldestWaitingMs) / 1000)
          : 0;

      setDocumentJobQueueMetrics({ waiting, failed, oldestWaitingAgeSeconds });
      return { waiting, failed, oldestWaitingAgeSeconds };
    },
    catch: () => ({ waiting: 0, failed: 0, oldestWaitingAgeSeconds: 0 }),
  }).pipe(Effect.orElseSucceed(() => ({ waiting: 0, failed: 0, oldestWaitingAgeSeconds: 0 })));
}

let activeSweeperTimer: ReturnType<typeof setInterval> | null = null;
let sweepInFlight = false;

/**
 * Item #6 — Start the lightweight periodic expired-lease & 7-day failed-staging sweeper
 * (runs every 60s by default on every server, `.unref()`'d so tests/shutdown exit cleanly).
 */
export function ensureDocumentJobLeaseSweeperStarted(
  env: NodeJS.ProcessEnv = process.env,
  intervalMs: number = DOCUMENT_JOB_SWEEP_INTERVAL_MS
): () => void {
  if (!activeSweeperTimer) {
    activeSweeperTimer = setInterval(
      () => {
        if (sweepInFlight) return;
        sweepInFlight = true;
        void runDocumentJobSweepOnce({ env })
          .catch(() => undefined)
          .finally(() => {
            sweepInFlight = false;
          });
      },
      Math.max(50, intervalMs)
    );
    activeSweeperTimer.unref?.();
  }
  return () => {
    if (activeSweeperTimer) {
      clearInterval(activeSweeperTimer);
      activeSweeperTimer = null;
    }
  };
}
