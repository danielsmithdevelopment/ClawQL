/**
 * File-backed TOTP step-up enrollment store.
 * Callers choose the path (e.g. `$CLAWQL_HOME/Payments/step-up-totp.json`).
 * Never put secrets in payment WORM or audit logs.
 *
 * IO is Effect-based via {@link StepUpStoreService}; hosts provide {@link createStepUpStoreLayer}
 * (e.g. clawql-payments' CreditsStepUpService) and run it at their own boundary.
 */

import { Context, Data, Effect, Layer } from "effect";
import { readJsonObjectFile, updateJsonObject } from "clawql-core";

import { generateTotpSecretEffect, totpOtpauthUrlEffect, verifyTotpEffect } from "./totp.js";

export type StepUpTotpEnrollment = {
  readonly subjectId: string;
  readonly secretBase32: string;
  readonly enrolledAt: string;
  readonly label?: string;
};

type StepUpFile = {
  subjects: Record<string, StepUpTotpEnrollment>;
};

export type StepUpEnrollInput = {
  subjectId: string;
  label?: string;
  secretBase32?: string;
  issuer?: string;
};

export type StepUpEnrollResult = {
  enrollment: StepUpTotpEnrollment;
  otpauthUrl: string;
  created: boolean;
};

/** Typed failure for step-up store IO (Effect failure channel). */
export class StepUpStoreError extends Data.TaggedError("StepUpStoreError")<{
  readonly reason: string;
  readonly cause?: unknown;
}> {}

function errMsg(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function parseStepUpObject(parsed: Record<string, unknown>): StepUpFile {
  const file = parsed as StepUpFile & {
    /** @deprecated payments used `tenants` before the shared store. */
    tenants?: Record<string, StepUpTotpEnrollment & { tenantId?: string }>;
  };
  if (file.subjects && typeof file.subjects === "object" && !Array.isArray(file.subjects)) {
    return { subjects: file.subjects };
  }
  // Migrate legacy payments shape `{ tenants: { [id]: { tenantId, ... } } }`
  if (file.tenants && typeof file.tenants === "object" && !Array.isArray(file.tenants)) {
    const subjects: Record<string, StepUpTotpEnrollment> = {};
    for (const [id, row] of Object.entries(file.tenants)) {
      subjects[id] = {
        subjectId: row.subjectId ?? row.tenantId ?? id,
        secretBase32: row.secretBase32,
        enrolledAt: row.enrolledAt,
        label: row.label,
      };
    }
    return { subjects };
  }
  throw new Error("corrupt step-up store (expected subjects or legacy tenants object)");
}

function loadFileEffect(path: string): Effect.Effect<StepUpFile, StepUpStoreError> {
  return Effect.tryPromise({
    try: async () => {
      const parsed = await readJsonObjectFile(path);
      if (!parsed) return { subjects: {} } satisfies StepUpFile;
      return parseStepUpObject(parsed);
    },
    catch: (cause) =>
      new StepUpStoreError({ reason: `Failed to read step-up store: ${errMsg(cause)}`, cause }),
  });
}

function updateFileEffect<T>(
  path: string,
  change: (file: StepUpFile) => { readonly file: StepUpFile; readonly result: T }
): Effect.Effect<T, StepUpStoreError> {
  return Effect.tryPromise({
    try: async () => {
      let result!: T;
      await updateJsonObject(path, (parsed) => {
        const current = parsed
          ? parseStepUpObject(parsed)
          : ({ subjects: {} } satisfies StepUpFile);
        const out = change({ subjects: { ...current.subjects } });
        result = out.result;
        return out.file as unknown as Record<string, unknown>;
      });
      return result;
    },
    catch: (cause) =>
      new StepUpStoreError({ reason: `Failed to write step-up store: ${errMsg(cause)}`, cause }),
  });
}

export class StepUpStoreService extends Context.Service<
  StepUpStoreService,
  {
    readonly path: string;
    readonly getEnrollment: (
      subjectId: string
    ) => Effect.Effect<StepUpTotpEnrollment | undefined, StepUpStoreError>;
    readonly enroll: (
      input: StepUpEnrollInput
    ) => Effect.Effect<StepUpEnrollResult, StepUpStoreError>;
    readonly verify: (subjectId: string, token: string) => Effect.Effect<boolean, StepUpStoreError>;
    readonly require: (
      subjectId: string,
      token: string | undefined,
      enrollHint?: string
    ) => Effect.Effect<void, StepUpStoreError>;
  }
>()("clawql/StepUpStoreService") {}

export function stepUpStoreServiceFromPath(path: string) {
  const getEnrollment = (
    subjectId: string
  ): Effect.Effect<StepUpTotpEnrollment | undefined, StepUpStoreError> =>
    Effect.gen(function* () {
      const id = subjectId.trim();
      if (!id) return undefined;
      const file = yield* loadFileEffect(path);
      return file.subjects[id];
    });

  return StepUpStoreService.of({
    path,
    getEnrollment,
    enroll: (input) =>
      Effect.gen(function* () {
        const subjectId = input.subjectId.trim();
        if (!subjectId) {
          return yield* Effect.fail(new StepUpStoreError({ reason: "subjectId required" }));
        }
        const issuer = input.issuer ?? "Ontologiql";
        const candidateSecret = input.secretBase32?.trim() || (yield* generateTotpSecretEffect());
        const { enrollment, created } = yield* updateFileEffect(path, (file) => {
          const existing = file.subjects[subjectId];
          if (existing) {
            return { file, result: { enrollment: existing, created: false } };
          }
          const createdEnrollment: StepUpTotpEnrollment = {
            subjectId,
            secretBase32: candidateSecret,
            enrolledAt: new Date().toISOString(),
            label: input.label?.trim() || undefined,
          };
          file.subjects[subjectId] = createdEnrollment;
          return { file, result: { enrollment: createdEnrollment, created: true } };
        });
        const otpauthUrl = yield* totpOtpauthUrlEffect({
          secretBase32: enrollment.secretBase32,
          accountName: subjectId,
          issuer,
        });
        return {
          enrollment,
          otpauthUrl,
          created,
        } satisfies StepUpEnrollResult;
      }),
    verify: (subjectId, token) =>
      getEnrollment(subjectId).pipe(
        Effect.flatMap((enrollment) =>
          enrollment
            ? verifyTotpEffect(enrollment.secretBase32, token).pipe(
                Effect.mapError(
                  (err) => new StepUpStoreError({ reason: err.reason, cause: err.cause })
                )
              )
            : Effect.succeed(false)
        )
      ),
    require: (subjectId, token, enrollHint) =>
      Effect.gen(function* () {
        const enrollment = yield* getEnrollment(subjectId);
        if (!enrollment) {
          return yield* Effect.fail(
            new StepUpStoreError({
              reason:
                enrollHint ??
                `TOTP step-up required but subject ${subjectId} is not enrolled — enroll via clawql-auth step-up`,
            })
          );
        }
        if (!token?.trim()) {
          return yield* Effect.fail(new StepUpStoreError({ reason: "TOTP code required" }));
        }
        const valid = yield* verifyTotpEffect(enrollment.secretBase32, token).pipe(
          Effect.mapError((err) => new StepUpStoreError({ reason: err.reason, cause: err.cause }))
        );
        if (!valid) {
          return yield* Effect.fail(new StepUpStoreError({ reason: "Invalid TOTP code" }));
        }
      }),
  });
}

/** Build an isolated step-up store service layer for a given file path. */
export function createStepUpStoreLayer(path: string): Layer.Layer<StepUpStoreService> {
  return Layer.succeed(StepUpStoreService, stepUpStoreServiceFromPath(path));
}
