/**
 * Persist Usage & billing org monthly budget under org-scoped $CLAWQL_HOME.
 *
 * Launch honesty: only the monthly budget (shown against forecast) is live.
 * It does not send notifications or enforce a hard stop. Hard-stop and team
 * budgets are not enforced by metering/gateway yet — do not persist them as if
 * they were.
 */
import { readJsonObjectFile, updateJsonObject } from "clawql-core";
import { Effect } from "effect";

import { appendManagedAuditRuntimeEffect } from "@/lib/managed/live/impersonation";
import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";
import type { ManagedSession } from "@/lib/managed/session";

export type UsageLimitsPatch = {
  readonly monthBudget?: number;
};

export type StoredUsageLimits = {
  readonly version: 1;
  readonly monthBudget?: number;
  readonly updatedAt: string;
  readonly updatedBy?: string;
};

export const resolveUsageLimitsPathEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, Error> =>
  resolveManagedStorePathEffect({
    orgId: input.orgId,
    segments: ["Dashboard", "usage-limits.json"],
    env: input.env,
  }).pipe(Effect.mapError((e) => new Error(e.detail ?? e.reason)));

function parseStored(path: string, parsed: Record<string, unknown>): StoredUsageLimits {
  if (parsed.version !== 1) {
    throw new Error(`corrupt usage-limits file (unsupported version): ${path}`);
  }
  const monthBudget = parsed.monthBudget;
  if (
    monthBudget !== undefined &&
    (typeof monthBudget !== "number" || !Number.isFinite(monthBudget))
  ) {
    throw new Error(`corrupt usage-limits file (monthBudget): ${path}`);
  }
  const updatedAt = parsed.updatedAt;
  if (typeof updatedAt !== "string" || !updatedAt.trim()) {
    throw new Error(`corrupt usage-limits file (updatedAt): ${path}`);
  }
  const updatedBy = parsed.updatedBy;
  if (updatedBy !== undefined && typeof updatedBy !== "string") {
    throw new Error(`corrupt usage-limits file (updatedBy): ${path}`);
  }
  return {
    version: 1,
    monthBudget: typeof monthBudget === "number" ? monthBudget : undefined,
    updatedAt,
    updatedBy: typeof updatedBy === "string" ? updatedBy : undefined,
  };
}

async function readStored(
  path: string,
  env?: NodeJS.ProcessEnv
): Promise<StoredUsageLimits | null> {
  const parsed = await readJsonObjectFile(path, env);
  if (!parsed) return null;
  return parseStored(path, parsed);
}

/** Load Dashboard/usage-limits.json when present; null only if missing. Corrupt files fail. */
export const loadManagedUsageLimitsEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<StoredUsageLimits | null, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const path = yield* resolveUsageLimitsPathEffect(input);
    return yield* Effect.tryPromise({
      try: () => readStored(path, env),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });

export const saveManagedUsageLimitsEffect = (input: {
  readonly session: ManagedSession;
  readonly patch: UsageLimitsPatch;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<
  { readonly ok: true; readonly limits: UsageLimitsPatch; readonly source: "live" },
  Error
> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const path = yield* resolveUsageLimitsPathEffect({
      orgId: input.session.orgId,
      env,
    });

    const payload = yield* Effect.tryPromise({
      try: async () => {
        let saved!: StoredUsageLimits;
        await updateJsonObject(
          path,
          (parsed) => {
            const existing = parsed ? parseStored(path, parsed) : null;
            saved = {
              version: 1 as const,
              monthBudget: input.patch.monthBudget ?? existing?.monthBudget,
              updatedAt: new Date().toISOString(),
              updatedBy: input.session.userId,
            };
            return saved as unknown as Record<string, unknown>;
          },
          env
        );
        return saved;
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });

    yield* appendManagedAuditRuntimeEffect(
      {
        orgId: input.session.orgId,
        actor: input.session.displayName || input.session.email,
        action: "billing.limits",
        outcome: `Saved monthly budget ($${payload.monthBudget ?? "—"})`,
        tone: "ok",
      },
      input.env
    );

    return {
      ok: true as const,
      limits: {
        monthBudget: payload.monthBudget,
      },
      source: "live" as const,
    };
  });
