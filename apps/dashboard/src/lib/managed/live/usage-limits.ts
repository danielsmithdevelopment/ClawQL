/**
 * Persist Usage & billing org/team limits under org-scoped $CLAWQL_HOME.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { Effect } from "effect";

import { appendManagedAuditRuntimeEffect } from "@/lib/managed/live/impersonation";
import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";
import type { ManagedSession } from "@/lib/managed/session";

export type UsageLimitsPatch = {
  readonly monthBudget?: number;
  readonly hardStop?: boolean;
  readonly teamBudgets?: readonly { readonly team: string; readonly amount: number }[];
};

export type StoredUsageLimits = {
  readonly version: 1;
  readonly monthBudget?: number;
  readonly hardStop?: boolean;
  readonly teamBudgets?: readonly { readonly team: string; readonly amount: number }[];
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

async function readStored(path: string): Promise<StoredUsageLimits | null> {
  try {
    const raw = await readFile(path, "utf8");
    const parsed = JSON.parse(raw) as StoredUsageLimits;
    if (parsed?.version !== 1) return null;
    return parsed;
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw e;
  }
}

/** Load Dashboard/usage-limits.json when present; null if missing or unreadable shape. */
export const loadManagedUsageLimitsEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<StoredUsageLimits | null, Error> =>
  Effect.gen(function* () {
    const path = yield* resolveUsageLimitsPathEffect(input);
    return yield* Effect.tryPromise({
      try: () => readStored(path),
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

    const existing = yield* loadManagedUsageLimitsEffect({
      orgId: input.session.orgId,
      env,
    }).pipe(Effect.catch(() => Effect.succeed(null)));

    const payload: StoredUsageLimits = {
      version: 1 as const,
      monthBudget: input.patch.monthBudget ?? existing?.monthBudget,
      hardStop:
        input.patch.hardStop !== undefined
          ? Boolean(input.patch.hardStop)
          : Boolean(existing?.hardStop),
      teamBudgets: input.patch.teamBudgets ?? existing?.teamBudgets ?? [],
      updatedAt: new Date().toISOString(),
      updatedBy: input.session.userId,
    };

    yield* Effect.tryPromise({
      try: async () => {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });

    yield* appendManagedAuditRuntimeEffect({
      orgId: input.session.orgId,
      actor: input.session.displayName || input.session.email,
      action: "billing.limits",
      outcome: payload.hardStop
        ? `Saved limits (hard stop on, budget $${payload.monthBudget ?? "—"})`
        : `Saved limits (alert only, budget $${payload.monthBudget ?? "—"})`,
      tone: "ok",
    });

    return {
      ok: true as const,
      limits: {
        monthBudget: payload.monthBudget,
        hardStop: payload.hardStop,
        teamBudgets: payload.teamBudgets,
      },
      source: "live" as const,
    };
  });
