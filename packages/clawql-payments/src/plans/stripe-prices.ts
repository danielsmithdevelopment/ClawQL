/**
 * Canonical launch prices and plan limits. Limits must match CLAWQL_PLANS.
 * The pricing page and Stripe setup both read catalog/stripe-prices.json.
 */
import catalog from "./stripe-prices.json" with { type: "json" };
import { CLAWQL_PLANS, type ClawqlPlanId } from "./tiers.js";

export type StripePricePlan = {
  readonly id: ClawqlPlanId;
  readonly name: string;
  readonly marketingAlias: string | null;
  readonly monthlyAmountCents: number | null;
  readonly checkout: boolean;
  readonly stripePriceEnv: string | null;
  readonly seats: number | null;
  readonly documentsPerMonth: number | null;
  readonly memoryMb: number | null;
  readonly inferenceCallsPerMonth: number | null;
};

export type StripePriceTopUp = {
  readonly label: string;
  readonly unitAmountCents: number;
  readonly envVar: string;
};

export type StripePricesCatalog = {
  readonly currency: string;
  readonly company: string;
  readonly product: string;
  readonly statementDescriptor: string;
  readonly chargeModelUsage: boolean;
  readonly plans: readonly StripePricePlan[];
  readonly topUps: readonly StripePriceTopUp[];
};

export const STRIPE_PRICES = catalog as StripePricesCatalog;

export function stripePricePlan(planId: ClawqlPlanId): StripePricePlan {
  const plan = STRIPE_PRICES.plans.find((p) => p.id === planId);
  if (!plan) {
    throw new Error(`stripe-prices.json is missing plan ${planId}`);
  }
  return plan;
}

function sameLimit(fileValue: number | null, codeValue: number): boolean {
  if (!Number.isFinite(codeValue)) return fileValue === null;
  return fileValue === codeValue;
}

/** Fail closed when the price file and CLAWQL_PLANS disagree. */
export function assertStripePricesMatchPlans(): void {
  for (const planId of Object.keys(CLAWQL_PLANS) as ClawqlPlanId[]) {
    const filePlan = stripePricePlan(planId);
    const code = CLAWQL_PLANS[planId];
    if (!sameLimit(filePlan.seats, code.seats)) {
      throw new Error(`seat limit mismatch for ${planId}`);
    }
    if (!sameLimit(filePlan.documentsPerMonth, code.documents_per_month)) {
      throw new Error(`documents limit mismatch for ${planId}`);
    }
    if (!sameLimit(filePlan.memoryMb, code.memory_mb)) {
      throw new Error(`memory limit mismatch for ${planId}`);
    }
    if (!sameLimit(filePlan.inferenceCallsPerMonth, code.inference_calls_per_month)) {
      throw new Error(`inference limit mismatch for ${planId}`);
    }
  }
  if (STRIPE_PRICES.chargeModelUsage !== false) {
    throw new Error("launch catalog must not charge for model usage");
  }
}
