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

export type UsageReservation = {
  readonly metric: UsageMetric;
  readonly amount: number;
  /** Infinity counts the use without a limit. */
  readonly limit: number;
};

export type UsageReservationResult =
  | { readonly ok: true; readonly month: string }
  | {
      readonly ok: false;
      readonly metric: UsageMetric;
      readonly used: number;
      readonly limit: number;
    };

export type UsageStore = {
  readonly getUsage: (tenantId: string, month?: string) => Promise<MonthlyUsage>;
  readonly increment: (
    tenantId: string,
    metric: UsageMetric,
    amount?: number,
    planId?: ClawqlPlanId
  ) => Promise<MonthlyUsage>;
  /** Checks every limit and counts the use in one step, so parallel requests cannot share it. */
  readonly reserve: (
    tenantId: string,
    items: readonly UsageReservation[],
    planId?: ClawqlPlanId
  ) => Promise<UsageReservationResult>;
  /** Gives back a reservation whose work did not happen. */
  readonly release: (
    tenantId: string,
    items: readonly UsageReservation[],
    month: string
  ) => Promise<void>;
  readonly decrementMemory: (tenantId: string, amountMb: number) => Promise<MonthlyUsage>;
};
