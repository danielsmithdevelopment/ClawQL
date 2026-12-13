import { Effect } from "effect";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import {
  readManagedDataSource,
  resolveWithFallbackEffect,
} from "@/lib/managed/data-source";
import {
  ERASURE_PREVIEW,
  MEMORY_FIELDS,
  MEMORY_RESULTS,
  MEMORY_UPLOADS,
} from "@/lib/managed/fixtures-ops";
import {
  filterVaultNotes,
  getOrgVaultNoteEffect,
  listOrgVaultNotesEffect,
  MEMORY_VIEWER_CAP_MESSAGE,
  MEMORY_VIEWER_MAX_NOTES,
  type VaultMemoryNote,
} from "@/lib/managed/live/memory-vault";
import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";

export type ManagedMemoryResult = {
  readonly id: string;
  readonly kind: string;
  readonly title: string;
  readonly summary: string;
  readonly badge: string;
  readonly badgeTone: "neutral" | "ok" | "warn";
  /** Visible IFC / taint labels (org members keep read access; labels must not be stripped). */
  readonly labels: readonly string[];
};
export type ManagedMemoryField = (typeof MEMORY_FIELDS)[number];
export type ManagedMemoryUpload = (typeof MEMORY_UPLOADS)[number];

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

const readErasedSubjectsEffect = (input: {
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string[], Error> =>
  Effect.gen(function* () {
    const path = yield* resolveErasePathEffect(input);
    return yield* Effect.tryPromise({
      try: async () => {
        try {
          const raw = await readFile(path, "utf8");
          const parsed = JSON.parse(raw) as { subjects?: string[] };
          return Array.isArray(parsed.subjects) ? parsed.subjects : [];
        } catch (e: unknown) {
          if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return [];
          throw e;
        }
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });

const writeErasedSubjectsEffect = (
  subjects: readonly string[],
  input: {
    readonly orgId?: string | null;
    readonly env?: NodeJS.ProcessEnv;
  },
): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const path = yield* resolveErasePathEffect(input);
    yield* Effect.tryPromise({
      try: async () => {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(
          path,
          `${JSON.stringify({ version: 1, subjects, updatedAt: new Date().toISOString() }, null, 2)}\n`,
          "utf8",
        );
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });

function withEmptyLabels(
  rows: readonly (Omit<ManagedMemoryResult, "labels"> & { readonly labels?: readonly string[] })[],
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
    }),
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
}): Effect.Effect<LiveMemoryBundle> =>
  listOrgVaultNotesEffect({ orgId: input.orgId, env: input.env }).pipe(
    Effect.map((listed) => ({
      results: filterVaultNotes(listed.notes, input).map(vaultToResult),
      capped: listed.capped,
    })),
    // Missing / unreadable Memory/ → honest empty live list (not fixture bleed).
    Effect.catch(() => Effect.succeed({ results: [] as ManagedMemoryResult[], capped: false })),
  );

export const listManagedMemoryEffect = (
  input: {
    readonly query?: string;
    readonly kind?: string;
    readonly orgId?: string | null;
    readonly env?: NodeJS.ProcessEnv;
  } = {},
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
    })),
  );
};

export const getManagedMemoryEffect = (
  id: string,
  input: {
    readonly orgId?: string | null;
    readonly env?: NodeJS.ProcessEnv;
  } = {},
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
  const fixtureResult = fixtureHit
    ? withEmptyLabels([fixtureHit])[0] ?? null
    : null;
  const fixtureDetail: Detail = {
    result: fixtureResult,
    fields: fixtureResult ? MEMORY_FIELDS : [],
  };
  const liveDetail: Effect.Effect<Detail> = getOrgVaultNoteEffect(id, {
    orgId: input.orgId,
    env,
  }).pipe(
    Effect.map((note): Detail =>
      note
        ? { result: vaultToResult(note), fields: [] }
        : { result: null, fields: [] },
    ),
    Effect.catch(() => Effect.succeed({ result: null, fields: [] } satisfies Detail)),
  );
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
  } = {},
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
      isLiveUseful: (b) => b.uploads.length > 0,
      live: Effect.succeed({
        uploads: [] as ManagedMemoryUpload[],
        erasurePreview: EMPTY_ERASURE_PREVIEW,
      } satisfies Bundle),
    });

    return {
      uploads: resolved.data.uploads,
      erasedSubjects,
      erasurePreview: resolved.data.erasurePreview,
      source: resolved.source,
    };
  });

export const eraseManagedMemorySubjectEffect = (
  input: {
    readonly subject: string;
    readonly acceptIrreversible: boolean;
    readonly acceptAuditKept: boolean;
    readonly orgId?: string | null;
    readonly env?: NodeJS.ProcessEnv;
  },
): Effect.Effect<
  {
    readonly ok: true;
    readonly subject: string;
    readonly source: "live" | "fixture";
    readonly jobId: string;
  },
  Error
> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const subject = input.subject.trim();
    if (!subject) {
      return yield* Effect.fail(new Error("subject required"));
    }
    if (!input.acceptIrreversible || !input.acceptAuditKept) {
      return yield* Effect.fail(new Error("acceptance_required"));
    }
    const scope = { orgId: input.orgId, env };
    const existing = yield* readErasedSubjectsEffect(scope);
    const next = existing.includes(subject) ? existing : [...existing, subject];
    yield* writeErasedSubjectsEffect(next, scope);
    return {
      ok: true as const,
      subject,
      source: "live" as const,
      jobId: `era_${Date.now().toString(36)}`,
    };
  });

/** Test helper — clears durable erase list for a temp CLAWQL_HOME. */
export const resetManagedMemoryEraseEffect = (input: {
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
} = {}): Effect.Effect<void, Error> =>
  writeErasedSubjectsEffect([], {
    orgId: input.orgId,
    env: input.env ?? process.env,
  });
