import { createHash } from "node:crypto";
import {
  readJsonObjectFile,
  recordErasedNoteTombstoneEffect,
  updateJsonObject,
  writeJsonObjectFileAtomic,
} from "clawql-core";
import { name, PrincipalId, VaultPath } from "clawql-gdp";
import {
  eraseAuthorizedEffect,
  executeMemoryEraseAuthorizedEffect,
} from "clawql-memory/erase/erase";
import { runWithVaultRoot } from "clawql-memory/vault/config";
import { canReadNoteMarkdown, noteAccessFromMarkdown } from "clawql-memory/visibility/can-read-note";
import { readVaultTextFile } from "clawql-memory/vault/utils";
import { Effect } from "effect";
import { mkdir } from "node:fs/promises";

import { readManagedDataSource, resolveWithFallbackEffect } from "@/lib/managed/data-source";
import {
  ERASURE_PREVIEW,
  MEMORY_FIELDS,
  MEMORY_RESULTS,
  MEMORY_UPLOADS,
} from "@/lib/managed/fixtures-ops";
import { appendManagedAuditRuntimeEffect } from "@/lib/managed/live/impersonation";
import { hasActiveDocumentJobForHashEffect } from "@/lib/managed/live/document-job-hash-guard";
import {
  assertConsoleMemoryEraseAuthorizedEffect,
  markManagedMemoryUploadErasedEffect,
  readManagedMemoryUploadRecordsEffect,
  type ManagedMemoryUploadRecord,
} from "@/lib/managed/live/memory-upload";
import type { ManagedSession } from "@/lib/managed/session";
import {
  getOrgVaultNoteEffect,
  listOrgVaultNotesEffect,
  MEMORY_VIEWER_CAP_MESSAGE,
  MEMORY_VIEWER_MAX_NOTES,
  type VaultMemoryNote,
} from "@/lib/managed/live/memory-vault";
import {
  resolveDashboardManagedHomeEffect,
  resolveManagedStorePathEffect,
} from "@/lib/managed/org-home";

export type ManagedMemoryResult = {
  readonly id: string;
  readonly kind: string;
  readonly title: string;
  readonly summary: string;
  readonly badge: string;
  readonly badgeTone: "neutral" | "ok" | "warn";
  /** Visible IFC / taint labels (org members keep read access; labels must not be stripped). */
  readonly labels: readonly string[];
  /** When the note last changed. Absent for sample data. */
  readonly updatedAt?: string;
  /** T16 / T44: present when the note has a stored original document under Documents/. */
  readonly originalAvailable?: boolean;
  readonly originalExt?: string | null;
  readonly originalFilename?: string | null;
  readonly fromScan?: boolean;
  readonly pageImageCount?: number;
};
export type ManagedMemoryField = (typeof MEMORY_FIELDS)[number];
export type ManagedMemoryUpload = ManagedMemoryUploadRecord | (typeof MEMORY_UPLOADS)[number];

export type ManagedMemoryEraseCertificate = {
  readonly jobId: string;
  readonly pathId: string;
  readonly contentHash: string;
  readonly issuedAt: string;
  readonly notePath: string;
};

export { MEMORY_VIEWER_CAP_MESSAGE, MEMORY_VIEWER_MAX_NOTES };

function vaultToResult(note: VaultMemoryNote): ManagedMemoryResult {
  return {
    id: note.id,
    kind: note.kind,
    title: note.title,
    summary: note.summary,
    badge: note.badge,
    badgeTone: note.badgeTone,
    labels: note.labels,
    updatedAt: note.updatedAt,
  };
}

export type ManagedErasurePreview = {
  readonly subject: string;
  readonly ticket: string;
  readonly received: string;
  readonly matched: string;
  readonly rows: readonly {
    readonly where: string;
    readonly found: string;
    readonly how: string;
  }[];
  readonly reason: string;
};

const EMPTY_ERASURE_PREVIEW: ManagedErasurePreview = {
  subject: "",
  ticket: "",
  received: "",
  matched: "",
  rows: [],
  reason: "",
};

const resolveErasePathEffect = (input: {
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, Error> =>
  resolveManagedStorePathEffect({
    orgId: input.orgId,
    segments: ["Auth", "memory-erasure.json"],
    overrideEnvKey: "CLAWQL_MEMORY_ERASE_PATH",
    env: input.env,
  }).pipe(Effect.mapError((e) => new Error(e.detail ?? e.reason)));

function parseErasedSubjects(parsed: Record<string, unknown> | null): string[] {
  if (!parsed) return [];
  const raw = parsed as { subjects?: string[] };
  return Array.isArray(raw.subjects) ? [...raw.subjects] : [];
}

const readErasedSubjectsEffect = (input: {
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string[], Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const path = yield* resolveErasePathEffect(input);
    return yield* Effect.tryPromise({
      try: async () => parseErasedSubjects(await readJsonObjectFile(path, env)),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });

const appendErasedSubjectEffect = (
  subject: string,
  input: {
    readonly orgId?: string | null;
    readonly env?: NodeJS.ProcessEnv;
  }
): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const path = yield* resolveErasePathEffect(input);
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(
          path,
          (parsed) => {
            const existing = parseErasedSubjects(parsed);
            const subjects = existing.includes(subject) ? existing : [...existing, subject];
            return { version: 1, subjects, updatedAt: new Date().toISOString() };
          },
          env
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });

const writeErasedSubjectsEffect = (
  subjects: readonly string[],
  input: {
    readonly orgId?: string | null;
    readonly env?: NodeJS.ProcessEnv;
  }
): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const path = yield* resolveErasePathEffect(input);
    yield* Effect.tryPromise({
      try: () =>
        writeJsonObjectFileAtomic(
          path,
          { version: 1, subjects, updatedAt: new Date().toISOString() },
          { mode: 0o600, env }
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });

function withEmptyLabels(
  rows: readonly (Omit<ManagedMemoryResult, "labels"> & { readonly labels?: readonly string[] })[]
): ManagedMemoryResult[] {
  return rows.map((row) => ({
    ...row,
    labels: row.labels ?? [],
  }));
}

function filterFixtureResults(input?: {
  readonly query?: string;
  readonly kind?: string;
}): ManagedMemoryResult[] {
  const q = (input?.query ?? "").trim().toLowerCase();
  const kind = (input?.kind ?? "all").trim().toUpperCase();
  return withEmptyLabels(
    MEMORY_RESULTS.filter((row) => {
      if (kind && kind !== "ALL" && row.kind !== kind) return false;
      if (!q) return true;
      return (
        row.title.toLowerCase().includes(q) ||
        row.summary.toLowerCase().includes(q) ||
        row.id.toLowerCase().includes(q)
      );
    })
  );
}

type LiveMemoryBundle = {
  readonly results: ManagedMemoryResult[];
  readonly capped: boolean;
};

const listLiveVaultResultsEffect = (input: {
  readonly query?: string;
  readonly kind?: string;
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly requesterUserId?: string | null;
}): Effect.Effect<LiveMemoryBundle> =>
  Effect.gen(function* () {
    const listed = yield* listOrgVaultNotesEffect({
      orgId: input.orgId,
      env: input.env,
      requesterUserId: input.requesterUserId,
      query: input.query,
      kind: input.kind,
    });
    const uploadsByNotePath = new Map<
      string,
      {
        readonly originalExt: string | null;
        readonly originalFilename: string;
        readonly fromScan: boolean;
        readonly pageImageCount: number;
      }
    >();
    if (input.orgId?.trim()) {
      const uploads = yield* readManagedMemoryUploadRecordsEffect({
        orgId: input.orgId,
        env: input.env,
      }).pipe(Effect.catch(() => Effect.succeed([])));
      for (const row of uploads) {
        if (row.erased || !row.notePath || !row.originalPath) continue;
        if (uploadsByNotePath.has(row.notePath)) continue;
        const dot = row.originalPath.lastIndexOf(".");
        uploadsByNotePath.set(row.notePath, {
          originalExt: dot >= 0 ? row.originalPath.slice(dot).toLowerCase() : null,
          originalFilename: row.file,
          fromScan: Boolean(row.fromScan || row.needsTextRecognition),
          pageImageCount: row.pageImageCount ?? 0,
        });
      }
    }
    return {
      results: listed.notes.map((note) => {
        const base = vaultToResult(note);
        const orig = uploadsByNotePath.get(base.id);
        return orig
          ? {
              ...base,
              originalAvailable: true,
              originalExt: orig.originalExt,
              originalFilename: orig.originalFilename,
              ...(orig.fromScan ? { fromScan: true } : {}),
              ...(orig.pageImageCount > 0 ? { pageImageCount: orig.pageImageCount } : {}),
            }
          : base;
      }),
      capped: listed.capped,
    } satisfies LiveMemoryBundle;
  }).pipe(
    // Missing / unreadable Memory/ → honest empty live list (not fixture bleed).
    Effect.catch(() => Effect.succeed({ results: [] as ManagedMemoryResult[], capped: false }))
  );

export const listManagedMemoryEffect = (
  input: {
    readonly query?: string;
    readonly kind?: string;
    readonly orgId?: string | null;
    readonly env?: NodeJS.ProcessEnv;
    readonly requesterUserId?: string | null;
  } = {}
): Effect.Effect<{
  readonly results: readonly ManagedMemoryResult[];
  readonly source: "live" | "fixture";
  readonly capped: boolean;
  readonly capMessage: string | null;
}> => {
  const env = input.env ?? process.env;
  const fixtureResults = filterFixtureResults(input);
  return resolveWithFallbackEffect({
    source: readManagedDataSource(env),
    fixture: { results: fixtureResults, capped: false } satisfies LiveMemoryBundle,
    empty: { results: [], capped: false } satisfies LiveMemoryBundle,
    env,
    isLiveUseful: (bundle) => bundle.results.length > 0,
    live: listLiveVaultResultsEffect(input),
  }).pipe(
    Effect.map(({ data, source }) => ({
      results: data.results,
      source,
      capped: data.capped,
      capMessage: data.capped ? MEMORY_VIEWER_CAP_MESSAGE : null,
    }))
  );
};

export const getManagedMemoryEffect = (
  id: string,
  input: {
    readonly orgId?: string | null;
    readonly env?: NodeJS.ProcessEnv;
    readonly requesterUserId?: string | null;
  } = {}
): Effect.Effect<{
  readonly result: ManagedMemoryResult | null;
  readonly fields: readonly ManagedMemoryField[];
  readonly source: "live" | "fixture";
}> => {
  const env = input.env ?? process.env;
  type Detail = {
    readonly result: ManagedMemoryResult | null;
    readonly fields: readonly ManagedMemoryField[];
  };
  const fixtureHit = MEMORY_RESULTS.find((r) => r.id === id) ?? null;
  const fixtureResult = fixtureHit ? (withEmptyLabels([fixtureHit])[0] ?? null) : null;
  const fixtureDetail: Detail = {
    result: fixtureResult,
    fields: fixtureResult ? MEMORY_FIELDS : [],
  };
  const liveDetail: Effect.Effect<Detail> = Effect.gen(function* () {
    const note = yield* getOrgVaultNoteEffect(id, {
      orgId: input.orgId,
      env,
      requesterUserId: input.requesterUserId,
    });
    if (!note) return { result: null, fields: [] } satisfies Detail;
    let originalAvailable = false;
    let originalExt: string | null = null;
    let originalFilename: string | null = null;
    let fromScan = false;
    let pageImageCount = 0;
    if (input.orgId?.trim()) {
      const uploads = yield* readManagedMemoryUploadRecordsEffect({
        orgId: input.orgId,
        env,
      }).pipe(Effect.catch(() => Effect.succeed([])));
      const matched = uploads.find(
        (row) => !row.erased && row.notePath === note.id && Boolean(row.originalPath)
      );
      if (matched?.originalPath) {
        originalAvailable = true;
        const dot = matched.originalPath.lastIndexOf(".");
        originalExt = dot >= 0 ? matched.originalPath.slice(dot).toLowerCase() : null;
        originalFilename = matched.file;
        fromScan = Boolean(matched.fromScan || matched.needsTextRecognition);
        pageImageCount = matched.pageImageCount ?? 0;
      }
    }
    return {
      result: {
        ...vaultToResult(note),
        ...(originalAvailable
          ? {
              originalAvailable: true,
              originalExt,
              originalFilename,
              ...(fromScan ? { fromScan: true } : {}),
              ...(pageImageCount > 0 ? { pageImageCount } : {}),
            }
          : {}),
      },
      fields: [],
    } satisfies Detail;
  }).pipe(Effect.catch(() => Effect.succeed({ result: null, fields: [] } satisfies Detail)));
  return resolveWithFallbackEffect({
    source: readManagedDataSource(env),
    fixture: fixtureDetail,
    empty: { result: null, fields: [] },
    env,
    isLiveUseful: (d) => d.result != null,
    live: liveDetail,
  }).pipe(Effect.map(({ data, source }) => ({ ...data, source })));
};

export const listManagedMemoryUploadsEffect = (
  input: {
    readonly orgId?: string | null;
    readonly env?: NodeJS.ProcessEnv;
    readonly requesterUserId?: string | null;
  } = {}
): Effect.Effect<{
  readonly uploads: readonly ManagedMemoryUpload[];
  readonly erasedSubjects: readonly string[];
  readonly erasurePreview: ManagedErasurePreview;
  readonly source: "live" | "fixture";
}> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const erasedSubjects = yield* readErasedSubjectsEffect({
      orgId: input.orgId,
      env,
    }).pipe(Effect.catch(() => Effect.succeed([] as string[])));

    type Bundle = {
      readonly uploads: readonly ManagedMemoryUpload[];
      readonly erasurePreview: ManagedErasurePreview;
    };

    const liveUploads: Effect.Effect<Bundle> = Effect.gen(function* () {
      const orgId = input.orgId?.trim();
      if (!orgId) {
        return {
          uploads: [] as ManagedMemoryUpload[],
          erasurePreview: EMPTY_ERASURE_PREVIEW,
        } satisfies Bundle;
      }
      const uploads = yield* readManagedMemoryUploadRecordsEffect({ orgId, env }).pipe(
        Effect.catch(() => Effect.succeed([] as ManagedMemoryUploadRecord[]))
      );
      const vault = yield* resolveDashboardManagedHomeEffect({ orgId, env }).pipe(
        Effect.mapError((e) => new Error(e.detail ?? e.reason)),
        Effect.catch(() => Effect.succeed(""))
      );
      const visible: ManagedMemoryUploadRecord[] = [];
      for (const row of uploads.filter((u) => !u.erased)) {
        if (!vault || !row.notePath) continue;
        const readable = yield* Effect.tryPromise({
          try: async () => {
            const raw = await readVaultTextFile(vault, row.notePath);
            return canReadNoteMarkdown(raw, input.requesterUserId ?? null);
          },
          catch: () => new Error("unreadable"),
        }).pipe(Effect.catch(() => Effect.succeed(false)));
        if (readable) visible.push(row);
      }
      return {
        uploads: visible,
        erasurePreview: EMPTY_ERASURE_PREVIEW,
      } satisfies Bundle;
    });

    const resolved = yield* resolveWithFallbackEffect({
      source: readManagedDataSource(env),
      fixture: {
        uploads: [...MEMORY_UPLOADS],
        erasurePreview: {
          subject: ERASURE_PREVIEW.subject,
          ticket: ERASURE_PREVIEW.ticket,
          received: ERASURE_PREVIEW.received,
          matched: ERASURE_PREVIEW.matched,
          rows: [...ERASURE_PREVIEW.rows],
          reason: ERASURE_PREVIEW.reason,
        },
      } satisfies Bundle,
      empty: { uploads: [], erasurePreview: EMPTY_ERASURE_PREVIEW } satisfies Bundle,
      env,
      // Live uploads registry (and empty org) are honest — never fall back to fixture demos.
      isLiveUseful: () => true,
      live: liveUploads,
    });

    return {
      uploads: resolved.data.uploads,
      erasedSubjects,
      erasurePreview: resolved.data.erasurePreview,
      source: resolved.source,
    };
  });

function normalizeEraseNotePath(subject: string): string {
  const cleaned = subject.trim().replace(/\\/g, "/").replace(/^\/+/, "");
  if (!cleaned || cleaned.split("/").some((p) => p === "..")) {
    throw new Error("invalid_subject_path");
  }
  if (!cleaned.startsWith("Memory/")) {
    throw new Error("subject_must_be_memory_path");
  }
  return cleaned;
}

/**
 * Erase a vault note via clawql-memory crypto-shred path and return a completion
 * certificate (opaque pathId + contentHash). Subject must be a vault-relative
 * Memory/ path (console explorer note id).
 */
export const eraseManagedMemorySubjectEffect = (input: {
  readonly subject: string;
  readonly acceptIrreversible: boolean;
  readonly acceptAuditKept: boolean;
  readonly orgId?: string | null;
  readonly actor?: string | null;
  /** Required for vault-note erase ACL (billing admin OR uploader). */
  readonly session?: ManagedSession | null;
  /** Audit name for this erase. An admin removing another person's private item uses its own. */
  readonly auditAction?: "memory.erase" | "memory.private.delete";
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<
  {
    readonly ok: true;
    readonly subject: string;
    readonly source: "live" | "fixture";
    readonly jobId: string;
    readonly certificateReady: true;
    readonly certificate: ManagedMemoryEraseCertificate;
  },
  Error
> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const subjectRaw = input.subject.trim();
    if (!subjectRaw) {
      return yield* Effect.fail(new Error("subject required"));
    }
    if (!input.acceptIrreversible || !input.acceptAuditKept) {
      return yield* Effect.fail(new Error("acceptance_required"));
    }

    const dataSource = readManagedDataSource(env);
    const jobId = `era_${Date.now().toString(36)}`;
    const issuedAt = new Date().toISOString();
    const isVaultNote = subjectRaw.replace(/\\/g, "/").startsWith("Memory/");

    // Fixture mode, or non-path subject names (ops-surfaces / GDPR subject list):
    // durable erased-subjects tombstone + opaque certificate.
    if (dataSource === "fixture" || !isVaultNote) {
      const scope = { orgId: input.orgId, env };
      yield* appendErasedSubjectEffect(subjectRaw, scope);
      const subjectHash = createHash("sha256").update(subjectRaw, "utf8").digest("hex");
      return {
        ok: true as const,
        subject: subjectRaw,
        source: dataSource === "fixture" ? ("fixture" as const) : ("live" as const),
        jobId,
        certificateReady: true as const,
        certificate: {
          jobId,
          pathId: subjectHash.slice(0, 32),
          contentHash: subjectHash,
          issuedAt,
          notePath: subjectRaw,
        },
      };
    }

    const notePath = yield* Effect.try({
      try: () => normalizeEraseNotePath(subjectRaw),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });

    const orgId = input.orgId?.trim();
    if (!orgId) {
      return yield* Effect.fail(new Error("org_required"));
    }

    const session = input.session;
    if (!session) {
      return yield* Effect.fail(new Error("erase_forbidden"));
    }
    yield* assertConsoleMemoryEraseAuthorizedEffect({
      session,
      orgId,
      notePath,
      env,
    });

    const vault = yield* resolveDashboardManagedHomeEffect({ orgId, env }).pipe(
      Effect.mapError((e) => new Error(e.detail ?? e.reason))
    );

    yield* Effect.tryPromise({
      try: () => mkdir(vault, { recursive: true }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });

    const principalId = (input.actor?.trim() || orgId).slice(0, 200);

    // Inspect upload metadata for any stored original file under Documents/ so
    // post-restore tombstone replay can also remove unreferenced originals.
    const uploadRecords = yield* readManagedMemoryUploadRecordsEffect({ orgId, env }).pipe(
      Effect.catch(() => Effect.succeed([]))
    );
    const matchingUpload = uploadRecords.find(
      (u) => u.notePath === notePath || u.id === notePath
    ) as (Record<string, unknown> & { notePath?: string }) | undefined;
    const originalRelPath =
      typeof matchingUpload?.originalRelPath === "string" && matchingUpload.originalRelPath.trim()
        ? matchingUpload.originalRelPath.trim()
        : typeof matchingUpload?.originalPath === "string" && matchingUpload.originalPath.trim()
          ? matchingUpload.originalPath.trim()
          : undefined;

    // The erased list is shown to the whole org, and a private note's path can carry its title.
    const wasOrgVisible = yield* Effect.tryPromise({
      try: async () =>
        noteAccessFromMarkdown(await readVaultTextFile(vault, notePath)).visibility === "org",
      catch: () => false,
    }).pipe(Effect.catch(() => Effect.succeed(false)));

    // T32 step 4: record the durable backup erasure tombstone BEFORE erasing the note.
    // Fail closed if recording fails so the note stays intact.
    yield* recordErasedNoteTombstoneEffect({
      orgId,
      notePath,
      originalRelPath,
      reason: "console_memory_erase",
      env,
    }).pipe(Effect.mapError((cause) => new Error(cause.reason)));

    const eraseResult = yield* Effect.tryPromise({
      try: async () => {
        return await runWithVaultRoot(vault, () =>
          Effect.runPromise(
            name(PrincipalId(principalId), VaultPath(notePath), (namedPrincipal, namedPath) =>
              Effect.gen(function* () {
                const proof = yield* eraseAuthorizedEffect(namedPrincipal, namedPath, {
                  principalId,
                  vaultPath: notePath,
                  memoryScope: "Memory",
                  keysEnforcementActive: false,
                });
                if (!proof) {
                  return { ok: false as const, error: "erase_unauthorized" };
                }
                return yield* executeMemoryEraseAuthorizedEffect(namedPrincipal, namedPath, proof, {
                  path: notePath,
                  originalRelPath,
                  correlationId: jobId,
                  env,
                  isDocumentOriginalStillInUse: async (originalRel, sha256) => {
                    if (sha256) {
                      const activeJob = await Effect.runPromise(
                        hasActiveDocumentJobForHashEffect({ orgId, sha256, env }).pipe(
                          Effect.catch(() => Effect.succeed(true))
                        )
                      );
                      if (activeJob) return true;
                    }
                    const uploads = await Effect.runPromise(
                      readManagedMemoryUploadRecordsEffect({ orgId, env }).pipe(
                        Effect.catch(() => Effect.succeed([] as ManagedMemoryUploadRecord[]))
                      )
                    );
                    return uploads.some(
                      (u) =>
                        !u.erased &&
                        u.notePath !== notePath &&
                        (u.originalPath?.toLowerCase() === originalRel.toLowerCase() ||
                          (Boolean(sha256) &&
                            u.sha256?.trim().toLowerCase() === sha256.toLowerCase()))
                    );
                  },
                });
              })
            )
          )
        );
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });

    if (!eraseResult.ok || !eraseResult.pathId || !eraseResult.contentHash) {
      return yield* Effect.fail(new Error(eraseResult.error ?? "erase_failed"));
    }

    const scope = { orgId, env };
    yield* appendErasedSubjectEffect(wasOrgVisible ? notePath : eraseResult.pathId, scope);
    yield* markManagedMemoryUploadErasedEffect({
      orgId,
      notePath,
      env,
    }).pipe(Effect.catch(() => Effect.void));
    yield* recordErasedNoteTombstoneEffect({
      orgId,
      notePath,
      originalRelPath,
      pathId: eraseResult.pathId,
      contentHash: eraseResult.contentHash,
      reason: "console_memory_erase",
      env,
    }).pipe(Effect.mapError((cause) => new Error(cause.reason)));

    const certificate: ManagedMemoryEraseCertificate = {
      jobId,
      pathId: eraseResult.pathId,
      contentHash: eraseResult.contentHash,
      issuedAt,
      notePath,
    };

    const { opaqueNoteIdForVaultPath } = yield* Effect.promise(
      () => import("clawql-memory/visibility/admin-private")
    );
    const noteId = yield* Effect.tryPromise({
      try: () => opaqueNoteIdForVaultPath({ vault, path: notePath }),
      catch: () => certificate.pathId,
    }).pipe(Effect.catch(() => Effect.succeed(certificate.pathId)));

    yield* appendManagedAuditRuntimeEffect(
      {
        orgId,
        actor: input.actor?.trim() || orgId,
        action: input.auditAction ?? "memory.erase",
        outcome: `Erased document (noteId=${noteId}; pathId=${certificate.pathId})`,
        tone: input.auditAction === "memory.private.delete" ? "warn" : "ok",
        noteId,
        privateItem: input.auditAction === "memory.private.delete" ? true : undefined,
        details: { noteId, pathId: certificate.pathId },
      },
      env
    );

    return {
      ok: true as const,
      subject: notePath,
      source: "live" as const,
      jobId,
      certificateReady: true as const,
      certificate,
    };
  });

/** Test helper — clears durable erase list for a temp CLAWQL_HOME. */
export const resetManagedMemoryEraseEffect = (
  input: {
    readonly orgId?: string | null;
    readonly env?: NodeJS.ProcessEnv;
  } = {}
): Effect.Effect<void, Error> =>
  writeErasedSubjectsEffect([], {
    orgId: input.orgId,
    env: input.env ?? process.env,
  });
