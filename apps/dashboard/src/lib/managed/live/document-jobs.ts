/**
 * T44 step 2 — Durable, fair, cancellable background document conversion job queue.
 *
 * - Persists job records in `Auth/document-jobs.json` via atomic CAS `updateJsonObject()`
 *   (stored in Postgres `clawql_state` with org RLS when `CLAWQL_STATE_DATABASE_URL` is set;
 *   atomic JSON file fallback when unset).
 * - Persists staged bytes in `Documents/.staging/<jobId><ext>` (mode 0600) so server
 *   restarts recover interrupted `reading` jobs back to `waiting` cleanly.
 * - Retries at most twice (`DOCUMENT_JOB_MAX_RETRIES = 2`, max 3 total attempts).
 * - Schedules fairly across users via per-user round-robin so one person's large batch
 *   (e.g. 500 files) never starves another user's upload or Agent Chat turn.
 * - Preserves T43 visibility (`org` | `private`) and T24 `data:local-only` labels.
 */
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";

import { readJsonObjectFile, updateJsonObject } from "clawql-core";
import type { OfficeExtractOptions } from "clawql-memory/recall/recall";
import { Effect } from "effect";

import {
  classifyUploadFile,
  getMemoryConsoleUploadMaxBytes,
  normalizeUploadFilename,
  uploadManagedMemoryFileEffect,
  type ManagedMemoryUploadRecord,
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

const DOCUMENT_JOBS_STAGING_FOLDER = "Documents/.staging";
const MAX_CONCURRENT_BACKGROUND_JOBS = 2;

export type DocumentConversionJob = {
  readonly id: string;
  readonly orgId: string;
  readonly filename: string;
  readonly ext: string;
  readonly contentType: string;
  readonly sizeBytes: number;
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
  readonly stagingRelPath?: string;
  readonly notePath?: string;
  readonly uploadId?: string;
  readonly notice?: string;
  readonly error?: string;
};

type DocumentJobStore = {
  version: 1;
  jobs: DocumentConversionJob[];
  lastServedUserId: string | null;
  updatedAt: string;
};

const activeControllers = new Map<string, AbortController>();
const activeDrains = new Map<string, Promise<void>>();

const resolveJobsStorePathEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, Error> =>
  resolveManagedStorePathEffect({
    orgId: input.orgId,
    segments: ["Auth", "document-jobs.json"],
    env: input.env,
  }).pipe(Effect.mapError((e) => new Error(e.detail ?? e.reason)));

function parseJobStore(raw: Record<string, unknown> | null): DocumentJobStore {
  const list = raw && Array.isArray(raw.jobs) ? (raw.jobs as DocumentConversionJob[]) : [];
  const lastServed =
    raw && typeof raw.lastServedUserId === "string" ? raw.lastServedUserId : null;
  const updatedAt =
    raw && typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString();
  return {
    version: 1,
    jobs: list.filter(
      (j): j is DocumentConversionJob =>
        Boolean(j && typeof j.id === "string" && typeof j.status === "string")
    ),
    lastServedUserId: lastServed,
    updatedAt,
  };
}

export const readDocumentJobsEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<DocumentConversionJob[], Error> =>
  Effect.gen(function* () {
    const path = yield* resolveJobsStorePathEffect(input);
    const raw = yield* Effect.tryPromise({
      try: () => readJsonObjectFile(path, input.env),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return parseJobStore(raw).jobs;
  });

const mutateJobStoreEffect = <A>(
  input: { readonly orgId: string; readonly env?: NodeJS.ProcessEnv },
  change: (store: DocumentJobStore) => {
    readonly jobs: readonly DocumentConversionJob[];
    readonly lastServedUserId?: string | null;
    readonly result: A;
  }
): Effect.Effect<A, Error> =>
  Effect.gen(function* () {
    const path = yield* resolveJobsStorePathEffect(input);
    let captured!: A;
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(
          path,
          (raw) => {
            const current = parseJobStore(raw);
            const next = change(current);
            captured = next.result;
            const out: DocumentJobStore = {
              version: 1,
              jobs: [...next.jobs],
              lastServedUserId:
                next.lastServedUserId !== undefined
                  ? next.lastServedUserId
                  : current.lastServedUserId,
              updatedAt: new Date().toISOString(),
            };
            return out as unknown as Record<string, unknown>;
          },
          input.env
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return captured;
  });

/**
 * Pure fair per-user round-robin picker: chooses the oldest `waiting` job belonging
 * to the next distinct user after `lastServedUserId` (wrapping around), so a 500-file
 * batch from user A never delays user B's single file.
 */
export function pickNextFairDocumentJob(
  jobs: readonly DocumentConversionJob[],
  lastServedUserId: string | null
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
  if (userOrder.length === 1 || !lastServedUserId) {
    return firstByUser.get(userOrder[0]!) ?? null;
  }
  const idx = userOrder.indexOf(lastServedUserId);
  const nextUser =
    idx >= 0 ? userOrder[(idx + 1) % userOrder.length]! : userOrder[0]!;
  return firstByUser.get(nextUser) ?? null;
}

async function writeStagedBytes(input: {
  readonly vault: string;
  readonly jobId: string;
  readonly ext: string;
  readonly bytes: Uint8Array;
}): Promise<string> {
  const cleanExt = input.ext.toLowerCase().replace(/[^.a-z0-9]/g, "");
  const rel = `${DOCUMENT_JOBS_STAGING_FOLDER}/${input.jobId}${cleanExt}`;
  const stagingRoot = resolve(input.vault, DOCUMENT_JOBS_STAGING_FOLDER);
  await mkdir(stagingRoot, { recursive: true });
  const abs = resolve(input.vault, rel);
  if (!abs.startsWith(`${stagingRoot}${sep}`)) {
    throw new Error("invalid_staging_path");
  }
  const tmp = `${abs}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, input.bytes, { mode: 0o600 });
  await rename(tmp, abs);
  return rel;
}

async function removeStagedBytes(vault: string, stagingRelPath?: string): Promise<void> {
  const rel = stagingRelPath?.trim();
  if (!rel) return;
  const stagingRoot = resolve(vault, DOCUMENT_JOBS_STAGING_FOLDER);
  const abs = resolve(vault, rel);
  if (!abs.startsWith(`${stagingRoot}${sep}`)) return;
  await rm(abs, { force: true });
}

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

    const vault = yield* resolveDashboardManagedHomeEffect({ orgId, env }).pipe(
      Effect.mapError((e) => new Error(e.detail ?? e.reason))
    );

    const now = new Date().toISOString();
    const jobId = `docjob_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
    const filename = normalizeUploadFilename(input.filename);

    const stagingRelPath = yield* Effect.tryPromise({
      try: () =>
        writeStagedBytes({
          vault,
          jobId,
          ext: classified.ext,
          bytes: input.bytes,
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

    yield* mutateJobStoreEffect({ orgId, env }, (store) => ({
      jobs: [job, ...store.jobs],
      result: undefined,
    }));

    return job;
  });

/**
 * Recover jobs that were left in `reading` state before a server restart.
 * Jobs with remaining retries move back to `waiting`; exhausted jobs become `failed`.
 */
export const recoverInterruptedDocumentJobsEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<{ readonly requeued: number; readonly failed: number }, Error> =>
  mutateJobStoreEffect(input, (store) => {
    const now = new Date().toISOString();
    let requeued = 0;
    let failed = 0;
    const nextJobs = store.jobs.map((job) => {
      if (job.status !== "reading") return job;
      if (activeControllers.has(job.id)) return job;
      if (job.retries < DOCUMENT_JOB_MAX_RETRIES) {
        requeued += 1;
        return {
          ...job,
          status: "waiting" as const,
          retries: job.retries + 1,
          updatedAt: now,
        };
      }
      failed += 1;
      return {
        ...job,
        status: "failed" as const,
        updatedAt: now,
        finishedAt: now,
        error: "Interrupted during server restart after maximum retries.",
      };
    });
    return { jobs: nextJobs, result: { requeued, failed } };
  });

export type ProcessNextJobOptions = {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly maxPdfPages?: number;
  readonly officeOptions?: OfficeExtractOptions;
  readonly doclingFetchImpl?: typeof fetch;
  readonly uploadImpl?: (
    input: UploadManagedMemoryFileInput
  ) => Effect.Effect<{ readonly upload: ManagedMemoryUploadRecord; readonly notePath: string }, Error>;
};

/**
 * Claim the next fair waiting job and process it. Returns `null` when no waiting job exists.
 */
export const processNextDocumentJobEffect = (
  input: ProcessNextJobOptions
): Effect.Effect<DocumentConversionJob | null, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const claimed = yield* mutateJobStoreEffect({ orgId: input.orgId, env }, (store) => {
      const picked = pickNextFairDocumentJob(store.jobs, store.lastServedUserId);
      if (!picked) return { jobs: store.jobs, result: null as DocumentConversionJob | null };
      const now = new Date().toISOString();
      const updated: DocumentConversionJob = {
        ...picked,
        status: "reading",
        attempts: picked.attempts + 1,
        startedAt: now,
        updatedAt: now,
        error: undefined,
      };
      return {
        jobs: store.jobs.map((j) => (j.id === picked.id ? updated : j)),
        lastServedUserId: picked.uploaderUserId,
        result: updated,
      };
    });

    if (!claimed) return null;

    const controller = new AbortController();
    activeControllers.set(claimed.id, controller);

    const vault = yield* resolveDashboardManagedHomeEffect({ orgId: input.orgId, env }).pipe(
      Effect.mapError((e) => new Error(e.detail ?? e.reason))
    );

    try {
      const stagingRel = claimed.stagingRelPath;
      if (!stagingRel) {
        throw new Error("missing_staged_file");
      }
      const stagingRoot = resolve(vault, DOCUMENT_JOBS_STAGING_FOLDER);
      const absStaging = resolve(vault, stagingRel);
      if (!absStaging.startsWith(`${stagingRoot}${sep}`)) {
        throw new Error("invalid_staging_path");
      }

      const rawBytes = yield* Effect.tryPromise({
        try: async () => new Uint8Array(await readFile(absStaging)),
        catch: () => new Error("staged_file_missing"),
      });

      if (controller.signal.aborted) {
        throw new Error("job_cancelled");
      }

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
        maxPdfPages: input.maxPdfPages,
        officeOptions: input.officeOptions,
        signal: controller.signal,
        doclingFetchImpl: input.doclingFetchImpl,
      }).pipe(Effect.result);

      if (uploadOutcome._tag === "Success") {
        const res = uploadOutcome.success;
        // Re-check whether user cancelled while conversion ran.
        const finalJob = yield* mutateJobStoreEffect({ orgId: input.orgId, env }, (store) => {
          const cur = store.jobs.find((j) => j.id === claimed.id);
          if (!cur || cur.status === "cancelled") {
            return { jobs: store.jobs, result: cur ?? claimed };
          }
          const now = new Date().toISOString();
          const done: DocumentConversionJob = {
            ...cur,
            status: "ready",
            notePath: res.notePath,
            uploadId: res.upload.id,
            notice: res.upload.notice,
            error: undefined,
            updatedAt: now,
            finishedAt: now,
            stagingRelPath: undefined,
          };
          return {
            jobs: store.jobs.map((j) => (j.id === claimed.id ? done : j)),
            result: done,
          };
        });
        yield* Effect.tryPromise({
          try: () => removeStagedBytes(vault, stagingRel),
          catch: () => undefined,
        }).pipe(Effect.ignore);
        return finalJob;
      }

      const errMsg =
        uploadOutcome.failure instanceof Error
          ? uploadOutcome.failure.message
          : String(uploadOutcome.failure);

      // Permanent validation/security errors should not be retried blindly.
      const permanentFailure =
        controller.signal.aborted ||
        errMsg === "job_cancelled" ||
        errMsg === "file_too_large" ||
        errMsg === "type_not_allowed" ||
        errMsg === "empty_file" ||
        errMsg === "empty_content" ||
        /password-protected|zip_bomb|unpacked|compression ratio|damaged|corrupt|unsafe_xml|XML entity/i.test(
          errMsg
        );

      const finalJob = yield* mutateJobStoreEffect({ orgId: input.orgId, env }, (store) => {
        const cur = store.jobs.find((j) => j.id === claimed.id);
        if (!cur || cur.status === "cancelled") {
          return { jobs: store.jobs, result: cur ?? claimed };
        }
        const now = new Date().toISOString();
        if (!permanentFailure && cur.retries < DOCUMENT_JOB_MAX_RETRIES) {
          const requeued: DocumentConversionJob = {
            ...cur,
            status: "waiting",
            retries: cur.retries + 1,
            error: errMsg,
            updatedAt: now,
          };
          return {
            jobs: store.jobs.map((j) => (j.id === claimed.id ? requeued : j)),
            result: requeued,
          };
        }
        const failedJob: DocumentConversionJob = {
          ...cur,
          status: "failed",
          error: errMsg,
          updatedAt: now,
          finishedAt: now,
        };
        return {
          jobs: store.jobs.map((j) => (j.id === claimed.id ? failedJob : j)),
          result: failedJob,
        };
      });
      return finalJob;
    } catch (cause) {
      const errMsg = cause instanceof Error ? cause.message : String(cause);
      const finalJob = yield* mutateJobStoreEffect({ orgId: input.orgId, env }, (store) => {
        const cur = store.jobs.find((j) => j.id === claimed.id);
        if (!cur || cur.status === "cancelled") {
          return { jobs: store.jobs, result: cur ?? claimed };
        }
        const now = new Date().toISOString();
        const failedJob: DocumentConversionJob = {
          ...cur,
          status: controller.signal.aborted ? "cancelled" : "failed",
          error: controller.signal.aborted ? undefined : errMsg,
          updatedAt: now,
          finishedAt: now,
        };
        return {
          jobs: store.jobs.map((j) => (j.id === claimed.id ? failedJob : j)),
          result: failedJob,
        };
      });
      return finalJob;
    } finally {
      activeControllers.delete(claimed.id);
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
    const controller = activeControllers.get(input.jobId);
    if (controller) controller.abort();

    const cancelled = yield* mutateJobStoreEffect({ orgId: input.orgId, env }, (store) => {
      const target = store.jobs.find((j) => j.id === input.jobId);
      if (!target) return { jobs: store.jobs, result: null as DocumentConversionJob | null };
      if (!input.isAdmin && target.uploaderUserId !== input.requesterUserId) {
        return { jobs: store.jobs, result: null as DocumentConversionJob | null };
      }
      if (target.status === "ready") {
        return { jobs: store.jobs, result: target };
      }
      const now = new Date().toISOString();
      const updated: DocumentConversionJob = {
        ...target,
        status: "cancelled",
        updatedAt: now,
        finishedAt: now,
        stagingRelPath: undefined,
      };
      return {
        jobs: store.jobs.map((j) => (j.id === input.jobId ? updated : j)),
        result: updated,
      };
    });

    if (cancelled) {
      const vault = yield* resolveDashboardManagedHomeEffect({ orgId: input.orgId, env }).pipe(
        Effect.catch(() => Effect.succeed(null))
      );
      if (vault) {
        yield* Effect.tryPromise({
          try: () =>
            removeStagedBytes(vault, `${DOCUMENT_JOBS_STAGING_FOLDER}/${cancelled.id}${cancelled.ext}`),
          catch: () => undefined,
        }).pipe(Effect.ignore);
      }
    }

    return cancelled;
  });

export const retryDocumentJobEffect = (input: {
  readonly orgId: string;
  readonly jobId: string;
  readonly requesterUserId: string;
  readonly isAdmin?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<DocumentConversionJob | null, Error> =>
  mutateJobStoreEffect(input, (store) => {
    const target = store.jobs.find((j) => j.id === input.jobId);
    if (!target) return { jobs: store.jobs, result: null as DocumentConversionJob | null };
    if (!input.isAdmin && target.uploaderUserId !== input.requesterUserId) {
      return { jobs: store.jobs, result: null as DocumentConversionJob | null };
    }
    if (target.status !== "failed" || !target.stagingRelPath) {
      return { jobs: store.jobs, result: null as DocumentConversionJob | null };
    }
    const now = new Date().toISOString();
    const updated: DocumentConversionJob = {
      ...target,
      status: "waiting",
      retries: 0,
      error: undefined,
      updatedAt: now,
      finishedAt: undefined,
    };
    return {
      jobs: store.jobs.map((j) => (j.id === input.jobId ? updated : j)),
      result: updated,
    };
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
    const { removed } = yield* mutateJobStoreEffect({ orgId: input.orgId, env }, (store) => {
      const matched: DocumentConversionJob[] = [];
      const kept: DocumentConversionJob[] = [];
      for (const j of store.jobs) {
        const hit =
          (input.jobId && j.id === input.jobId) ||
          (input.notePath && j.notePath === input.notePath) ||
          (input.uploadId && j.uploadId === input.uploadId);
        if (hit) {
          matched.push(j);
          const ctrl = activeControllers.get(j.id);
          if (ctrl) ctrl.abort();
        } else {
          kept.push(j);
        }
      }
      return { jobs: kept, result: { removed: matched } };
    });

    const vault = yield* resolveDashboardManagedHomeEffect({ orgId: input.orgId, env }).pipe(
      Effect.catch(() => Effect.succeed(null))
    );
    if (vault && removed.length > 0) {
      for (const job of removed) {
        yield* Effect.tryPromise({
          try: () => removeStagedBytes(vault, job.stagingRelPath),
          catch: () => undefined,
        }).pipe(Effect.ignore);
      }
    }

    return removed.length;
  });

/**
 * Non-blocking background drain loop for an org. Yields between jobs via `setImmediate`
 * so large batches (e.g. 500 files) never starve HTTP requests or Agent Chat turns.
 */
export function scheduleDocumentJobDrain(input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): void {
  const key = input.orgId.trim();
  if (!key || activeDrains.has(key)) return;

  const task = (async () => {
    try {
      await Effect.runPromise(
        recoverInterruptedDocumentJobsEffect({ orgId: key, env: input.env })
      ).catch(() => undefined);

      const worker = async () => {
        for (;;) {
          await new Promise<void>((r) => setImmediate(r));
          const processed = await Effect.runPromise(
            processNextDocumentJobEffect({ orgId: key, env: input.env })
          ).catch(() => null);
          if (!processed) break;
        }
      };

      const workers = Array.from({ length: MAX_CONCURRENT_BACKGROUND_JOBS }, () => worker());
      await Promise.all(workers);
    } finally {
      activeDrains.delete(key);
    }
  })();

  activeDrains.set(key, task);
}
