import { Effect } from "effect";
import { runPaymentsEffect } from "../runtime/payments-effect-runtime.js";
import { UsageStoreService } from "./usage-store-service.js";
import type {
  MonthlyUsage,
  UsageMetric,
  UsageReservation,
  UsageReservationResult,
  UsageStore,
} from "./usage-types.js";

export type { MonthlyUsage, UsageMetric, UsageReservation, UsageReservationResult, UsageStore };

export function createUsageStore(env: NodeJS.ProcessEnv = process.env): UsageStore {
  return {
    getUsage: (tenantId, month) =>
      runPaymentsEffect(
        Effect.gen(function* () {
          const usage = yield* UsageStoreService;
          return yield* usage.getUsage(tenantId, month);
        }),
        env
      ),
    increment: (tenantId, metric, amount, planId) =>
      runPaymentsEffect(
        Effect.gen(function* () {
          const usage = yield* UsageStoreService;
          return yield* usage.increment(tenantId, metric, amount, planId);
        }),
        env
      ),
    reserve: (tenantId, items, planId) =>
      runPaymentsEffect(
        Effect.gen(function* () {
          const usage = yield* UsageStoreService;
          return yield* usage.reserve(tenantId, items, planId);
        }),
        env
      ),
    release: (tenantId, items, month) =>
      runPaymentsEffect(
        Effect.gen(function* () {
          const usage = yield* UsageStoreService;
          return yield* usage.release(tenantId, items, month);
        }),
        env
      ),
    decrementMemory: (tenantId, amountMb) =>
      runPaymentsEffect(
        Effect.gen(function* () {
          const usage = yield* UsageStoreService;
          return yield* usage.decrementMemory(tenantId, amountMb);
        }),
        env
      ),
  };
}
