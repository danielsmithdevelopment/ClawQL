/**
 * Org document data policy at Dashboard/data-policy.json.
 * Missing or broken files fail closed to local_only.
 */
import { readJsonObjectFile, writeJsonObjectFileAtomic } from "clawql-core";
import {
  LOCAL_ONLY_DOCUMENT_POLICY,
  parseDocumentDataPolicy,
  type DocumentDataPolicy,
} from "clawql-core/data-policy";
import { Effect } from "effect";

import { appendManagedAuditRuntimeStrictEffect } from "@/lib/managed/live/impersonation";
import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";
import type { ManagedSession } from "@/lib/managed/session";

export const resolveDataPolicyPathEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, Error> =>
  resolveManagedStorePathEffect({
    orgId: input.orgId,
    segments: ["Dashboard", "data-policy.json"],
    env: input.env,
  }).pipe(Effect.mapError((e) => new Error(e.detail ?? e.reason)));

export const loadManagedDocumentDataPolicyEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<DocumentDataPolicy> =>
  Effect.gen(function* () {
    const path = yield* resolveDataPolicyPathEffect(input).pipe(
      Effect.catch(() => Effect.succeed(null))
    );
    if (!path) return LOCAL_ONLY_DOCUMENT_POLICY;
    const parsed = yield* Effect.tryPromise({
      try: () => readJsonObjectFile(path, input.env),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }).pipe(Effect.catch(() => Effect.succeed(null)));
    if (!parsed) return LOCAL_ONLY_DOCUMENT_POLICY;
    return parseDocumentDataPolicy(parsed) ?? LOCAL_ONLY_DOCUMENT_POLICY;
  });

const NOT_CHOSEN_PRESENTATION_POLICY: DocumentDataPolicy = {
  version: 1,
  documents: "not_chosen",
  allowedProviders: [],
  changedBy: "",
  changedAt: "",
};

export type ManagedDocumentDataPolicyBundle = {
  readonly policy: DocumentDataPolicy;
  readonly needsAdminChoice: boolean;
  readonly policyLoadFailed?: boolean;
};

export const loadManagedDocumentDataPolicyBundleEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<ManagedDocumentDataPolicyBundle> =>
  Effect.gen(function* () {
    const path = yield* resolveDataPolicyPathEffect(input).pipe(
      Effect.catch(() => Effect.succeed(null))
    );
    if (!path) {
      return { policy: NOT_CHOSEN_PRESENTATION_POLICY, needsAdminChoice: true };
    }
    const loadResult = yield* Effect.tryPromise({
      try: () => readJsonObjectFile(path, input.env),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }).pipe(
      Effect.match({
        onFailure: () => ({ kind: "failed" as const }),
        onSuccess: (value) => ({ kind: "ok" as const, value }),
      })
    );
    if (loadResult.kind === "failed") {
      return {
        policy: NOT_CHOSEN_PRESENTATION_POLICY,
        needsAdminChoice: false,
        policyLoadFailed: true,
      };
    }
    const parsed = loadResult.value;
    if (!parsed) {
      return { policy: NOT_CHOSEN_PRESENTATION_POLICY, needsAdminChoice: true };
    }
    const policy = parseDocumentDataPolicy(parsed);
    if (!policy) {
      return {
        policy: NOT_CHOSEN_PRESENTATION_POLICY,
        needsAdminChoice: false,
        policyLoadFailed: true,
      };
    }
    return { policy, needsAdminChoice: policy.documents === "not_chosen" };
  });

export const saveManagedDocumentDataPolicyEffect = (input: {
  readonly session: ManagedSession;
  readonly documents: DocumentDataPolicy["documents"];
  readonly allowedProviders: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<DocumentDataPolicy, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const orgId = input.session.orgId.trim();
    if (!orgId) return yield* Effect.fail(new Error("org required"));
    const path = yield* resolveDataPolicyPathEffect({ orgId, env });
    const allowedProviders = input.allowedProviders.map((p) => p.trim()).filter(Boolean);
    if (allowedProviders.some((p) => p.toLowerCase() === "unknown")) {
      return yield* Effect.fail(new Error('allowedProviders cannot include "unknown"'));
    }
    const next: DocumentDataPolicy = {
      version: 1,
      documents: input.documents,
      allowedProviders,
      changedBy: input.session.userId,
      changedAt: new Date().toISOString(),
    };
    yield* appendManagedAuditRuntimeStrictEffect(
      {
        orgId,
        actor: input.session.userId,
        action: "data_policy.update",
        outcome: `documents=${next.documents}`,
        tone: "ok",
      },
      env
    );
    yield* Effect.tryPromise({
      try: () => writeJsonObjectFileAtomic(path, next, { mode: 0o600, env }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return next;
  });
