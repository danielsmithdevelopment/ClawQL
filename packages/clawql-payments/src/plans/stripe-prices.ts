/**
 * One price file is the only source of plan ids, names, prices, limits and extra charges.
 * Production has no paid plans until T48 is approved. Tests may point CLAWQL_PRICE_FILE
 * at a made-up catalog.
 */
import { readFileSync } from "node:fs";
import productionCatalog from "./stripe-prices.json" with { type: "json" };

export type StripePricePlan = {
  readonly id: string;
  readonly name?: string;
  readonly monthlyAmountCents?: number | null;
  readonly checkout: boolean;
  readonly stripePriceId?: string | null;
  readonly stripePriceEnv?: string | null;
  readonly seats?: number | null;
  readonly documentsPerMonth?: number | null;
  readonly memoryMb?: number | null;
  readonly inferenceCallsPerMonth?: number | null;
  readonly customerVisible?: boolean;
};

export type StripePriceTopUp = {
  readonly label: string;
  readonly unitAmountCents: number;
  readonly envVar: string;
};

export type StripeInternalPlan = {
  readonly id: string;
  readonly checkout: false;
  readonly customerVisible: false;
};

export type StripePricesCatalog = {
  readonly currency: string;
  readonly company: string;
  readonly product: string;
  readonly statementDescriptor: string;
  readonly chargeModelUsage: boolean;
  readonly plans: readonly StripePricePlan[];
  readonly internalPlan: StripeInternalPlan;
  readonly topUps: readonly StripePriceTopUp[];
};

export function loadStripePrices(env: NodeJS.ProcessEnv = process.env): StripePricesCatalog {
  const override = env.CLAWQL_PRICE_FILE?.trim();
  if (override) {
    return JSON.parse(readFileSync(override, "utf8")) as StripePricesCatalog;
  }
  return productionCatalog as StripePricesCatalog;
}

export const STRIPE_PRICES = loadStripePrices({});

export function paidCheckoutPlans(
  catalog: StripePricesCatalog = loadStripePrices()
): StripePricePlan[] {
  return catalog.plans.filter(
    (plan) =>
      plan.checkout === true &&
      plan.monthlyAmountCents != null &&
      plan.monthlyAmountCents > 0 &&
      plan.customerVisible !== false
  );
}

export function checkoutIsOpen(catalog: StripePricesCatalog = loadStripePrices()): boolean {
  return paidCheckoutPlans(catalog).length > 0;
}

export function stripePricePlan(
  planId: string,
  env: NodeJS.ProcessEnv = process.env
): StripePricePlan {
  const catalog = loadStripePrices(env);
  if (catalog.internalPlan.id === planId) {
    return {
      id: catalog.internalPlan.id,
      checkout: false,
      customerVisible: false,
    };
  }
  const plan = catalog.plans.find((p) => p.id === planId);
  if (!plan) {
    throw new Error(`price file is missing plan ${planId}`);
  }
  return plan;
}

/** The plan's name as customers see it. Unknown and nameless plans show their id. */
export function planDisplayName(planId: string, env: NodeJS.ProcessEnv = process.env): string {
  const id = planId.trim();
  const catalog = loadStripePrices(env);
  const named = catalog.plans.find((plan) => plan.id === id)?.name?.trim();
  return named || id.charAt(0).toUpperCase() + id.slice(1);
}

export function planIdFromStripePriceId(
  priceId: string,
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  const id = priceId.trim();
  if (!id) return undefined;
  const catalog = loadStripePrices(env);
  for (const plan of catalog.plans) {
    if (plan.stripePriceId && plan.stripePriceId === id) return plan.id;
    const envName = plan.stripePriceEnv?.trim();
    if (envName && env[envName]?.trim() === id) return plan.id;
  }
  return undefined;
}

export function customerMayChoosePlan(
  planId: string,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const catalog = loadStripePrices(env);
  if (planId === catalog.internalPlan.id) return false;
  return paidCheckoutPlans(catalog).some((plan) => plan.id === planId);
}

export function isCatalogPlanId(planId: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const catalog = loadStripePrices(env);
  if (planId === catalog.internalPlan.id) return true;
  return catalog.plans.some((plan) => plan.id === planId);
}

/** Fail closed when the production catalog would charge for model usage. */
export function assertStripePricesMatchPlans(env: NodeJS.ProcessEnv = process.env): void {
  const catalog = loadStripePrices(env);
  if (catalog.chargeModelUsage !== false) {
    throw new Error("launch catalog must not charge for model usage");
  }
  if (catalog.internalPlan.checkout !== false || catalog.internalPlan.customerVisible !== false) {
    throw new Error("internal plan must not be customer-visible or checkout-enabled");
  }
}
