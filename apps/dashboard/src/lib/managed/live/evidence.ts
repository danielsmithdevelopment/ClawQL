import { readJsonObjectFile, updateJsonObject } from "clawql-core";
import { Effect } from "effect";

import { readManagedDataSource } from "@/lib/managed/data-source";
import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";

export type ManagedEvidenceAttachment = {
  readonly id: string;
  readonly reviewId: string;
  readonly uri: string;
  readonly fileName: string;
  readonly mimeType: string;
  readonly source: "camera" | "library";
  readonly capturedAtMs: number;
  readonly bytes?: number;
};

const resolveEvidencePathEffect = (input: {
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, Error> =>
  resolveManagedStorePathEffect({
    orgId: input.orgId,
    segments: ["Auth", "review-evidence.json"],
    overrideEnvKey: "CLAWQL_EVIDENCE_PATH",
    env: input.env,
  }).pipe(Effect.mapError((e) => new Error(e.detail ?? e.reason)));

function parseEvidence(parsed: Record<string, unknown> | null): ManagedEvidenceAttachment[] {
  if (!parsed) return [];
  const raw = parsed as { attachments?: ManagedEvidenceAttachment[] };
  return Array.isArray(raw.attachments) ? [...raw.attachments] : [];
}

const readEvidenceFileEffect = (
  path: string,
  env: NodeJS.ProcessEnv,
): Effect.Effect<ManagedEvidenceAttachment[], Error> =>
  Effect.tryPromise({
    try: async () => parseEvidence(await readJsonObjectFile(path, env)),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

export const listManagedEvidenceEffect = (input: {
  readonly reviewId: string;
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<
  {
    readonly attachments: ManagedEvidenceAttachment[];
    readonly source: "live" | "fixture";
  },
  Error
> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    if (readManagedDataSource(env) === "fixture") {
      return {
        attachments: [] as ManagedEvidenceAttachment[],
        source: "fixture" as const,
      };
    }
    const path = yield* resolveEvidencePathEffect({ orgId: input.orgId, env });
    const all = yield* readEvidenceFileEffect(path, env);
    return {
      attachments: all.filter((a) => a.reviewId === input.reviewId),
      source: "live" as const,
    };
  });

export const addManagedEvidenceEffect = (input: {
  readonly attachment: ManagedEvidenceAttachment;
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<
  { readonly attachment: ManagedEvidenceAttachment; readonly source: "live" },
  Error
> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    if (readManagedDataSource(env) === "fixture") {
      return yield* Effect.fail(new Error("Evidence upload disabled while CLAWQL_MANAGED_DATA_SOURCE=fixture"));
    }
    const att = input.attachment;
    if (!att.id?.trim() || !att.reviewId?.trim() || !att.uri?.trim()) {
      return yield* Effect.fail(new Error("id, reviewId, and uri required"));
    }
    const path = yield* resolveEvidencePathEffect({ orgId: input.orgId, env });
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(
          path,
          (parsed) => {
            const existing = parseEvidence(parsed);
            const next = [att, ...existing.filter((a) => a.id !== att.id)];
            return { version: 1, attachments: next };
          },
          env,
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return { attachment: att, source: "live" as const };
  });

export const removeManagedEvidenceEffect = (input: {
  readonly reviewId: string;
  readonly attachmentId: string;
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<{ readonly ok: true; readonly source: "live" }, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    if (readManagedDataSource(env) === "fixture") {
      return yield* Effect.fail(new Error("Evidence remove disabled while CLAWQL_MANAGED_DATA_SOURCE=fixture"));
    }
    const path = yield* resolveEvidencePathEffect({ orgId: input.orgId, env });
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(
          path,
          (parsed) => {
            const existing = parseEvidence(parsed);
            const next = existing.filter(
              (a) => !(a.reviewId === input.reviewId && a.id === input.attachmentId),
            );
            if (next.length === existing.length) {
              throw new Error("attachment_not_found");
            }
            return { version: 1, attachments: next };
          },
          env,
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return { ok: true as const, source: "live" as const };
  });
