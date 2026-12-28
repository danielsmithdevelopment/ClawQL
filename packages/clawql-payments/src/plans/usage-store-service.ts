import { Context, Effect, Layer } from "effect";
import { readJsonObjectFile, updateJsonObject } from "clawql-core";
import { resolveUsagePath } from "../config/paths.js";
import { PaymentError } from "../errors/payment-errors.js";
import type { ClawqlPlanId } from "../plans/tiers.js";
import type { MonthlyUsage, UsageMetric } from "../plans/usage-types.js";
import { loadStripePrices } from "./stripe-prices.js";

type UsageFile = {
  records: MonthlyUsage[];
  memoryStoredMb: Record<string, number>;
};

function currentMonth(): string {
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

function usageKey(tenantId: string, month: string): string {
  return `${tenantId}:${month}`;
}

function defaultPlanId(env: NodeJS.ProcessEnv): ClawqlPlanId {
  return loadStripePrices(env).internalPlan.id;
}

function parseUsageFile(parsed: Record<string, unknown> | null, path: string): UsageFile {
  if (!parsed) return { records: [], memoryStoredMb: {} };
  if (!Array.isArray(parsed.records)) {
    throw new Error(`corrupt usage store (expected records array): ${path}`);
  }
  const memoryStoredMb =
    parsed.memoryStoredMb && typeof parsed.memoryStoredMb === "object"
      ? { ...(parsed.memoryStoredMb as Record<string, number>) }
      : {};
  return {
    records: (parsed.records as UsageFile["records"]).map((row) => ({ ...row })),
    memoryStoredMb,
  };
}

function loadUsageFileEffect(env: NodeJS.ProcessEnv): Effect.Effect<UsageFile, PaymentError> {
  return Effect.tryPromise({
    try: async () => {
      const path = resolveUsagePath(env);
      return parseUsageFile(await readJsonObjectFile(path, env), path);
    },
    catch: (cause) =>
      new PaymentError({
        reason: "failed to load usage file",
        cause,
      }),
  });
}

function mutateUsageFileEffect<T>(
  env: NodeJS.ProcessEnv,
  change: (file: UsageFile) => T
): Effect.Effect<T, PaymentError> {
  return Effect.tryPromise({
    try: async () => {
      const path = resolveUsagePath(env);
      let result!: T;
      await updateJsonObject(
        path,
        (current) => {
          const file = parseUsageFile(current, path);
          result = change(file);
          return file as unknown as Record<string, unknown>;
        },
        env
      );
      return result;
    },
    catch: (cause) =>
      new PaymentError({
        reason: "failed to save usage file",
        cause,
      }),
  });
}

function withStoredMemory(record: MonthlyUsage, stored: number): MonthlyUsage {
  return {
    ...record,
    memoryMbStored: stored,
    memoryMbPeak: stored,
  };
}

/** Effect service for plan usage counters. Memory is stored, not monthly. */
export class UsageStoreService extends Context.Service<
  UsageStoreService,
  {
    readonly getUsage: (
      tenantId: string,
      month?: string
    ) => Effect.Effect<MonthlyUsage, PaymentError>;
    readonly increment: (
      tenantId: string,
      metric: UsageMetric,
      amount?: number,
      planId?: ClawqlPlanId
    ) => Effect.Effect<MonthlyUsage, PaymentError>;
    readonly decrementMemory: (
      tenantId: string,
      amountMb: number
    ) => Effect.Effect<MonthlyUsage, PaymentError>;
  }
>()("clawql/UsageStoreService") {}

export function usageStoreLiveLayer(
  env: NodeJS.ProcessEnv = process.env
): Layer.Layer<UsageStoreService> {
  return Layer.succeed(
    UsageStoreService,
    UsageStoreService.of({
      getUsage: (tenantId, month = currentMonth()) =>
        Effect.gen(function* () {
          const file = yield* loadUsageFileEffect(env);
          const stored = file.memoryStoredMb[tenantId] ?? 0;
          const existing = file.records.find((r) => r.tenantId === tenantId && r.month === month);
          const base =
            existing ??
            ({
              month,
              tenantId,
              planId: defaultPlanId(env),
              inferenceCalls: 0,
              documents: 0,
              memoryMbPeak: 0,
              memoryMbStored: 0,
            } satisfies MonthlyUsage);
          return withStoredMemory(base, stored);
        }),
      increment: (tenantId, metric, amount = 1, planId) =>
        mutateUsageFileEffect(env, (file) => {
          const month = currentMonth();
          const key = usageKey(tenantId, month);
          let record = file.records.find((r) => usageKey(r.tenantId, r.month) === key);
          if (!record) {
            record = {
              month,
              tenantId,
              planId: planId ?? defaultPlanId(env),
              inferenceCalls: 0,
              documents: 0,
              memoryMbPeak: 0,
              memoryMbStored: 0,
            };
            file.records.push(record);
          }
          if (planId) record.planId = planId;
          switch (metric as UsageMetric) {
            case "inference_calls":
              record.inferenceCalls += amount;
              break;
            case "documents":
              record.documents += amount;
              break;
            case "memory_mb": {
              const next = Math.max(0, (file.memoryStoredMb[tenantId] ?? 0) + amount);
              file.memoryStoredMb[tenantId] = next;
              break;
            }
          }
          const stored = file.memoryStoredMb[tenantId] ?? 0;
          record.memoryMbStored = stored;
          record.memoryMbPeak = stored;
          return withStoredMemory(record, stored);
        }),
      decrementMemory: (tenantId, amountMb) =>
        mutateUsageFileEffect(env, (file) => {
          const next = Math.max(0, (file.memoryStoredMb[tenantId] ?? 0) - Math.max(0, amountMb));
          file.memoryStoredMb[tenantId] = next;
          const month = currentMonth();
          const record = file.records.find((r) => r.tenantId === tenantId && r.month === month);
          const base =
            record ??
            ({
              month,
              tenantId,
              planId: defaultPlanId(env),
              inferenceCalls: 0,
              documents: 0,
              memoryMbPeak: next,
              memoryMbStored: next,
            } satisfies MonthlyUsage);
          return withStoredMemory(base, next);
        }),
    })
  );
}
