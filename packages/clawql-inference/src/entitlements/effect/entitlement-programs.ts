import {
  buildEntitlementLimitReachedEntry,
  entitlementsFromPlan,
  billingRulesEnabled,
  inferenceCreditCostCents,
  isCreditsInferenceEnforcementActive,
  isStripeMeterReportingActive,
  limitForResource,
  limitReachedReason,
} from "clawql-payments";
import {
  DeductionService,
  EntitlementService,
  PaymentAuditService,
  PaymentsConfigService,
  StripeMeterService,
  UsageStoreService,
  type PaymentsServices,
} from "clawql-payments/plugin";
import { randomUUID } from "node:crypto";
import { Effect } from "effect";
import { isInferenceEntitlementEnforcementActive } from "../flags.js";
import { EntitlementLimitError } from "../errors.js";

export type InferenceTenantContext = {
  team?: string;
  tenantId?: string;
};

/** Resolve billing tenant from request context or payments config. */
export function resolveInferenceTenantIdEffect(
  context: InferenceTenantContext = {}
): Effect.Effect<string, unknown, PaymentsConfigService> {
  return Effect.gen(function* () {
    if (context.tenantId?.trim()) return context.tenantId.trim();
    if (context.team?.trim()) return context.team.trim();
    const configService = yield* PaymentsConfigService;
    const config = yield* configService.load();
    return config.tenantId?.trim() || "default";
  });
}

export type AssertInferenceEntitlementInput = {
  tenantId: string;
  requested?: number;
  correlationId?: string;
};

/** Assert monthly inference entitlement; audit and fail when over limit. */
export function assertInferenceEntitlementEffect(
  input: AssertInferenceEntitlementInput
): Effect.Effect<void, unknown, PaymentsServices> {
  return Effect.gen(function* () {
    const env = process.env;
    if (!Effect.runSync(billingRulesEnabled(env))) return;
    const configService = yield* PaymentsConfigService;
    const config = yield* configService.load();
    const entitlements = entitlementsFromPlan(config.plan, env);
    const usageStore = yield* UsageStoreService;
    const usage = yield* usageStore.getUsage(input.tenantId);
    const entitlement = yield* EntitlementService;
    const check = yield* entitlement.checkLimit({
      entitlements,
      usage,
      resource: "inference_calls",
      requested: input.requested ?? 1,
    });

    if (!check.allowed) {
      const audit = yield* PaymentAuditService;
      yield* audit.appendEntry(
        buildEntitlementLimitReachedEntry({
          tenantId: input.tenantId,
          plan: config.plan,
          resource: "inference_calls",
          correlationId: input.correlationId,
        })
      );
      return yield* Effect.fail(new EntitlementLimitError(check.reason));
    }
  });
}

export type RecordInferenceBillingInput = {
  tenantId: string;
  amount?: number;
  correlationId?: string;
  env: NodeJS.ProcessEnv;
};

/** Increment inference usage counter for the current month. */
export function recordInferenceUsageEffect(
  input: Omit<RecordInferenceBillingInput, "env"> & { env?: NodeJS.ProcessEnv }
): Effect.Effect<void, unknown, PaymentsServices> {
  return Effect.gen(function* () {
    const env = input.env ?? process.env;
    if (!isInferenceEntitlementEnforcementActive(env)) return;
    const configService = yield* PaymentsConfigService;
    const config = yield* configService.load();
    const usageStore = yield* UsageStoreService;
    yield* usageStore.increment(input.tenantId, "inference_calls", input.amount ?? 1, config.plan);
  });
}

/** Increment usage counters and report Stripe meter events when configured. */
export function recordInferenceBillingEffect(
  input: RecordInferenceBillingInput
): Effect.Effect<void, unknown, PaymentsServices> {
  return Effect.gen(function* () {
    if (isInferenceEntitlementEnforcementActive(input.env)) {
      const configService = yield* PaymentsConfigService;
      const config = yield* configService.load();
      const usageStore = yield* UsageStoreService;
      yield* usageStore.increment(
        input.tenantId,
        "inference_calls",
        input.amount ?? 1,
        config.plan
      );
    }
    if (isStripeMeterReportingActive(input.env)) {
      const meter = yield* StripeMeterService;
      yield* meter.reportInferenceUsageIfEnabled({
        tenantId: input.tenantId,
        value: input.amount ?? 1,
        correlationId: input.correlationId,
        env: input.env,
      });
    }
  });
}

export type InferenceCallClaim = {
  /** The model answered. Take the credits and report the call. */
  readonly settle: Effect.Effect<void, unknown>;
  /** The model did not answer. Give the call and the credits back. */
  readonly giveBack: Effect.Effect<void>;
};

/**
 * Claim one model call before it runs: a call from the month's plan and the credits it costs.
 * Every way of reaching a model has to come through here, streamed or not.
 */
export function claimInferenceCallEffect(input: {
  readonly tenantId: string;
  readonly model?: string;
  readonly correlationId?: string;
  readonly env: NodeJS.ProcessEnv;
}): Effect.Effect<InferenceCallClaim, unknown, PaymentsServices> {
  return Effect.gen(function* () {
    const { tenantId, correlationId, env } = input;
    const configService = yield* PaymentsConfigService;
    const usageStore = yield* UsageStoreService;
    const deduction = yield* DeductionService;
    const meter = yield* StripeMeterService;
    let returnCall: Effect.Effect<void> = Effect.void;

    if (isInferenceEntitlementEnforcementActive(env)) {
      const config = yield* configService.load();
      const limited = yield* billingRulesEnabled(env);
      const items = [
        {
          metric: "inference_calls",
          amount: 1,
          limit: limited
            ? limitForResource(entitlementsFromPlan(config.plan, env), "inference_calls")
            : Number.POSITIVE_INFINITY,
        },
      ] as const;
      const reserved = yield* usageStore.reserve(tenantId, items, config.plan);
      if (!reserved.ok) {
        const audit = yield* PaymentAuditService;
        yield* audit.appendEntry(
          buildEntitlementLimitReachedEntry({
            tenantId,
            plan: config.plan,
            resource: "inference_calls",
            correlationId,
          })
        );
        return yield* Effect.fail(
          new EntitlementLimitError(
            limitReachedReason("inference_calls", reserved.used, reserved.limit)
          )
        );
      }
      returnCall = usageStore
        .release(tenantId, items, reserved.month)
        .pipe(Effect.catch(() => Effect.void));
    }

    const costCents = yield* inferenceCreditCostCents(env);
    const takesCredits = (yield* isCreditsInferenceEnforcementActive(env)) && costCents > 0;
    // The correlation id comes from the caller. A key made from it alone would let one paid
    // call cover every later call that repeats the header.
    const idempotencyKey = `inference:${tenantId}:${correlationId?.trim() || "call"}:${randomUUID()}`;
    if (takesCredits) {
      yield* deduction
        .hold({
          tenantId,
          amountCents: costCents,
          idempotencyKey,
          resource: "inference_calls",
          correlationId,
          note: input.model ? `inference ${input.model}` : "inference",
        })
        .pipe(
          Effect.tapError(() => returnCall),
          Effect.mapError((e) => new EntitlementLimitError(e.reason || "Insufficient credits"))
        );
    }

    return {
      settle: Effect.gen(function* () {
        if (takesCredits) {
          yield* deduction
            .capture({
              tenantId,
              idempotencyKey,
              actualAmountCents: costCents,
              correlationId,
              note: "inference completed",
            })
            .pipe(Effect.catch(() => Effect.void));
        }
        if (isStripeMeterReportingActive(env)) {
          yield* meter.reportInferenceUsageIfEnabled({ tenantId, value: 1, correlationId, env });
        }
      }),
      giveBack: Effect.gen(function* () {
        yield* returnCall;
        if (takesCredits) {
          yield* deduction
            .release({
              tenantId,
              idempotencyKey,
              correlationId,
              note: "inference failed — release hold",
            })
            .pipe(Effect.catch(() => Effect.void));
        }
      }),
    };
  });
}
