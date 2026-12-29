import { Context, Effect, Layer } from "effect";
import { readJsonObjectFile, updateJsonObject } from "clawql-core";
import { resolveUsagePath } from "../config/paths.js";
import { PaymentError } from "../errors/payment-errors.js";
import type { ClawqlPlanId } from "../plans/tiers.js";
import type {
  MonthlyUsage,
  UsageMetric,
  UsageReservation,
  UsageReservationResult,
} from "../plans/usage-types.js";
import { loadStripePrices } from "./stripe-prices.js";

type UsageFile = {
  records: MonthlyUsage[];
  memoryStoredMb: Record<string, number>;
};

function currentMonth(): string {
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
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

function recordFor(
  file: UsageFile,
  tenantId: string,
  month: string,
  planId: ClawqlPlanId
): MonthlyUsage {
  let record = file.records.find((r) => r.tenantId === tenantId && r.month === month);
  if (!record) {
    record = {
      month,
      tenantId,
      planId,
      inferenceCalls: 0,
      documents: 0,
      memoryMbPeak: 0,
      memoryMbStored: 0,
    };
    file.records.push(record);
  }
  return record;
}

function usedOf(file: UsageFile, record: MonthlyUsage, metric: UsageMetric): number {
  switch (metric) {
    case "inference_calls":
      return record.inferenceCalls;
    case "documents":
      return record.documents;
    case "memory_mb":
      return file.memoryStoredMb[record.tenantId] ?? 0;
  }
}

function addUse(file: UsageFile, record: MonthlyUsage, metric: UsageMetric, amount: number): void {
  const next = Math.max(0, usedOf(file, record, metric) + amount);
  switch (metric) {
    case "inference_calls":
      record.inferenceCalls = next;
      break;
    case "documents":
      record.documents = next;
      break;
    case "memory_mb":
      file.memoryStoredMb[record.tenantId] = next;
      break;
  }
  const stored = file.memoryStoredMb[record.tenantId] ?? 0;
  record.memoryMbStored = stored;
  record.memoryMbPeak = stored;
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
    readonly reserve: (
      tenantId: string,
      items: readonly UsageReservation[],
      planId?: ClawqlPlanId
    ) => Effect.Effect<UsageReservationResult, PaymentError>;
    readonly release: (
      tenantId: string,
      items: readonly UsageReservation[],
      month: string
    ) => Effect.Effect<void, PaymentError>;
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
          const record = recordFor(file, tenantId, currentMonth(), planId ?? defaultPlanId(env));
          if (planId) record.planId = planId;
          addUse(file, record, metric, amount);
          return withStoredMemory(record, record.memoryMbStored);
        }),
      reserve: (tenantId, items, planId) =>
        mutateUsageFileEffect(env, (file): UsageReservationResult => {
          const month = currentMonth();
          const record = recordFor(file, tenantId, month, planId ?? defaultPlanId(env));
          for (const { metric, amount, limit } of items) {
            const used = usedOf(file, record, metric);
            if (used + amount > limit) return { ok: false, metric, used, limit };
          }
          if (planId) record.planId = planId;
          for (const { metric, amount } of items) addUse(file, record, metric, amount);
          return { ok: true, month };
        }),
      release: (tenantId, items, month) =>
        mutateUsageFileEffect(env, (file) => {
          const record = recordFor(file, tenantId, month, defaultPlanId(env));
          for (const { metric, amount } of items) addUse(file, record, metric, -amount);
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
