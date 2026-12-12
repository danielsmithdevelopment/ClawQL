/**
 * Persist Usage & billing org/team limits under org-scoped $CLAWQL_HOME.
 */
import { mkdir, writeFile } from "node:fs/promises";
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
    const path = yield* resolveManagedStorePathEffect({
      orgId: input.session.orgId,
      segments: ["Dashboard", "usage-limits.json"],
      env,
    }).pipe(Effect.mapError((e) => new Error(e.detail ?? e.reason)));

    const payload = {
      version: 1 as const,
      monthBudget: input.patch.monthBudget,
      hardStop: Boolean(input.patch.hardStop),
      teamBudgets: input.patch.teamBudgets ?? [],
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
      outcome: input.patch.hardStop
        ? `Saved limits (hard stop on, budget $${input.patch.monthBudget ?? "—"})`
        : `Saved limits (alert only, budget $${input.patch.monthBudget ?? "—"})`,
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
