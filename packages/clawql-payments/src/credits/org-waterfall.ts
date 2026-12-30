/**
 * Org inference spend waterfall:
 *   1. Debit / hold member balance
 *   2. Fall through to company pool for the remainder
 *   3. Record Stripe overage intent when still short (billing admin)
 *
 * Does not charge Stripe here — returns `overageCents` for the caller / meter path.
 */

import { Context, Data, Effect, Layer } from "effect";
import {
  getCreditAccount,
  holdUpToCredits,
  releaseHold,
  spendableBalanceCents,
  type CreditHold,
  type CreditLedgerEntry,
} from "./ledger.js";
import { findMembership, getOrg } from "./org.js";
import { recordOrgWaterfallOverage, recordOrgWaterfallSplit } from "./org-waterfall-metrics.js";

export type WaterfallSourceKind = "member" | "pool" | "overage";

export type WaterfallSlice = {
  kind: WaterfallSourceKind;
  tenantId: string;
  amountCents: number;
  holdId?: string;
  idempotencyKey?: string;
};

export type OrgWaterfallHoldResult = {
  orgId: string;
  memberTenantId: string;
  requestedCents: number;
  slices: WaterfallSlice[];
  memberHold?: { hold: CreditHold; entry: CreditLedgerEntry };
  poolHold?: { hold: CreditHold; entry: CreditLedgerEntry };
  overageCents: number;
  fullyCoveredByCredits: boolean;
};

export type HoldOrgWaterfallInput = {
  orgId: string;
  memberTenantId: string;
  amountCents: number;
  idempotencyKey: string;
  resource?: string;
  correlationId?: string;
  note?: string;
  /**
   * When true (default), allow spend beyond member+pool and return overageCents
   * for Stripe meter / invoice. When false, throw if credits are insufficient.
   */
  allowOverage?: boolean;
};

export class OrgWaterfallError extends Data.TaggedError("OrgWaterfallError")<{
  readonly reason: string;
  readonly cause?: unknown;
}> {}

/**
 * Authorize spend with member → pool → overage hierarchy (Effect-primary).
 */
export function holdOrgWaterfallEffect(
  input: HoldOrgWaterfallInput,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<OrgWaterfallHoldResult, OrgWaterfallError> {
  return Effect.gen(function* () {
    const amount = Math.round(input.amountCents);
    if (!Number.isFinite(amount) || amount <= 0) {
      return yield* Effect.fail(new OrgWaterfallError({ reason: "amountCents must be > 0" }));
    }

    const org = yield* Effect.tryPromise({
      try: () => getOrg(input.orgId, env),
      catch: (cause) =>
        new OrgWaterfallError({
          reason: cause instanceof Error ? cause.message : "Failed to load org",
          cause,
        }),
    });
    if (!org) {
      return yield* Effect.fail(new OrgWaterfallError({ reason: `Unknown org: ${input.orgId}` }));
    }
    const member = findMembership(org, input.memberTenantId);
    if (!member) {
      return yield* Effect.fail(
        new OrgWaterfallError({ reason: `Not an active member: ${input.memberTenantId}` })
      );
    }

    const baseKey = input.idempotencyKey.trim();
    if (!baseKey) {
      return yield* Effect.fail(new OrgWaterfallError({ reason: "idempotencyKey required" }));
    }
    const attempt = <A>(what: string, run: () => Promise<A>) =>
      Effect.tryPromise({
        try: run,
        catch: (cause) =>
          new OrgWaterfallError({ reason: cause instanceof Error ? cause.message : what, cause }),
      });
    const short = (overage: number) =>
      new OrgWaterfallError({
        reason: `Insufficient org credits for ${input.memberTenantId}: need ${amount}c (short ${overage}c)`,
      });

    const allowOverage = input.allowOverage !== false;
    const memberKey = `${baseKey}:member`;
    const poolKey = `${baseKey}:pool`;
    if (!allowOverage) {
      const memberAcct = yield* attempt("Failed to load member account", () =>
        getCreditAccount(member.memberTenantId, env)
      );
      // A repeat already has its credits, so the balance says nothing about it.
      if (!memberAcct.holds.some((h) => h.idempotencyKey === memberKey)) {
        const poolAcct = yield* attempt("Failed to load pool account", () =>
          getCreditAccount(org.poolTenantId, env)
        );
        const available = spendableBalanceCents(memberAcct) + spendableBalanceCents(poolAcct);
        if (available < amount) return yield* Effect.fail(short(amount - available));
      }
    }

    // Each hold decides its amount when it is made, and a repeat gets the same hold. So the split
    // stays the same, whatever the balances are by then.
    const hold = (tenantId: string, amountCents: number, idempotencyKey: string, note: string) =>
      attempt("Hold failed", () =>
        holdUpToCredits(
          {
            tenantId,
            amountCents,
            idempotencyKey,
            resource: input.resource,
            correlationId: input.correlationId,
            note: input.note ?? note,
          },
          env
        ).then((result) => {
          // The credits are back, so this key does not pay for anything any more.
          if (result.hold.status === "released") {
            throw new Error("This spend was given back. Use a new idempotencyKey");
          }
          return result;
        })
      );
    const fromMember = yield* hold(
      member.memberTenantId,
      amount,
      memberKey,
      `org ${org.orgId} waterfall member`
    );
    const afterMember = amount - fromMember.hold.amountCents;
    const fromPool =
      afterMember > 0
        ? yield* hold(
            org.poolTenantId,
            afterMember,
            poolKey,
            `org ${org.orgId} waterfall pool fallthrough`
          )
        : undefined;
    const overageCents = afterMember - (fromPool?.hold.amountCents ?? 0);

    if (overageCents > 0 && !allowOverage) {
      // Someone else spent the credits after the check. Give back what was taken.
      yield* attempt("Release failed", async () => {
        await releaseHold({ tenantId: member.memberTenantId, idempotencyKey: memberKey }, env);
        await releaseHold({ tenantId: org.poolTenantId, idempotencyKey: poolKey }, env);
      });
      return yield* Effect.fail(short(overageCents));
    }

    const slices: WaterfallSlice[] = [];
    const addSlice = (kind: "member" | "pool", tenantId: string, held: CreditHold) => {
      if (held.amountCents === 0) return;
      slices.push({
        kind,
        tenantId,
        amountCents: held.amountCents,
        holdId: held.id,
        idempotencyKey: held.idempotencyKey,
      });
    };
    addSlice("member", member.memberTenantId, fromMember.hold);
    if (fromPool) addSlice("pool", org.poolTenantId, fromPool.hold);
    if (overageCents > 0) {
      slices.push({
        kind: "overage",
        tenantId: org.billingAdminTenantIds[0] ?? org.poolTenantId,
        amountCents: overageCents,
      });
    }

    const isRepeat = (fromPool ?? fromMember).alreadyExisted;
    if (!isRepeat) {
      if (overageCents > 0) recordOrgWaterfallOverage(org.orgId, overageCents);
      recordOrgWaterfallSplit(
        org.orgId,
        fromMember.hold.amountCents,
        fromPool?.hold.amountCents ?? 0,
        overageCents
      );
    }

    return {
      orgId: org.orgId,
      memberTenantId: member.memberTenantId,
      requestedCents: amount,
      slices,
      memberHold: fromMember.hold.amountCents > 0 ? fromMember : undefined,
      poolHold: fromPool && fromPool.hold.amountCents > 0 ? fromPool : undefined,
      overageCents,
      fullyCoveredByCredits: overageCents === 0,
    };
  });
}

/** Promise façade for callers that still await waterfall authorization. */
export async function holdOrgWaterfall(
  input: HoldOrgWaterfallInput,
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgWaterfallHoldResult> {
  return Effect.runPromise(holdOrgWaterfallEffect(input, env));
}

/** Effect surface over org member → pool → overage spend waterfall. */
export class OrgWaterfallService extends Context.Service<
  OrgWaterfallService,
  {
    readonly hold: (
      input: HoldOrgWaterfallInput
    ) => Effect.Effect<OrgWaterfallHoldResult, OrgWaterfallError>;
  }
>()("clawql/OrgWaterfallService") {}

export function orgWaterfallLiveLayer(
  env: NodeJS.ProcessEnv = process.env
): Layer.Layer<OrgWaterfallService> {
  return Layer.succeed(
    OrgWaterfallService,
    OrgWaterfallService.of({
      hold: (input) => holdOrgWaterfallEffect(input, env),
    })
  );
}
