import type { ClawqlPlanId } from "./tiers.js";

export type UsageMetric = "inference_calls" | "documents" | "memory_mb";

export type MonthlyUsage = {
  month: string;
  tenantId: string;
  planId: ClawqlPlanId;
  inferenceCalls: number;
  documents: number;
  /** @deprecated Use memoryMbStored. Kept so existing readers still compile. */
  memoryMbPeak: number;
  /** Megabytes the org currently stores. Not reset monthly. */
  memoryMbStored: number;
};

export type UsageStore = {
  readonly getUsage: (tenantId: string, month?: string) => Promise<MonthlyUsage>;
  readonly increment: (
    tenantId: string,
    metric: UsageMetric,
    amount?: number,
    planId?: ClawqlPlanId
  ) => Promise<MonthlyUsage>;
  readonly decrementMemory: (tenantId: string, amountMb: number) => Promise<MonthlyUsage>;
};
