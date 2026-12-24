import {
  isCatalogPlanId,
  loadStripePrices,
  stripePricePlan,
  type StripePricePlan,
} from "./stripe-prices.js";

export type ClawqlPlanId = string;

export type ClawqlPlanDefinition = {
  /**
   * Inference gateway calls (PorTAL / OpenAI-compatible). Separate from MCP
   * search/execute — hosted gateway tiers never meter MCP executions (GTM).
   */
  inference_calls_per_month: number;
  documents_per_month: number;
  memory_mb: number;
  seats: number;
  x402_enabled: boolean;
  stripe_price_id: string | null;
  /** Always true on hosted plans — Worker must not enforce an execution meter. */
  mcp_executions_unlimited: true;
};

function finiteOrUnlimited(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : Number.POSITIVE_INFINITY;
}

function definitionFromPricePlan(plan: StripePricePlan): ClawqlPlanDefinition {
  return {
    inference_calls_per_month: finiteOrUnlimited(plan.inferenceCallsPerMonth),
    documents_per_month: finiteOrUnlimited(plan.documentsPerMonth),
    memory_mb: finiteOrUnlimited(plan.memoryMb),
    seats: finiteOrUnlimited(plan.seats),
    x402_enabled: plan.checkout === true,
    stripe_price_id: plan.stripePriceId ?? null,
    mcp_executions_unlimited: true,
  };
}

export function clawqlPlans(
  env: NodeJS.ProcessEnv = process.env
): Record<string, ClawqlPlanDefinition> {
  const catalog = loadStripePrices(env);
  const out: Record<string, ClawqlPlanDefinition> = {};
  for (const plan of catalog.plans) {
    out[plan.id] = definitionFromPricePlan(plan);
  }
  out[catalog.internalPlan.id] = definitionFromPricePlan({
    id: catalog.internalPlan.id,
    checkout: false,
    customerVisible: false,
  });
  return out;
}

/** Live view of the price file. Prefer {@link clawqlPlans} when env is not process.env. */
export const CLAWQL_PLANS: Record<string, ClawqlPlanDefinition> = new Proxy(
  {} as Record<string, ClawqlPlanDefinition>,
  {
    get(_target, prop) {
      if (typeof prop !== "string") return undefined;
      return clawqlPlans()[prop];
    },
    ownKeys() {
      return Object.keys(clawqlPlans());
    },
    getOwnPropertyDescriptor(_target, prop) {
      if (typeof prop !== "string") return undefined;
      const value = clawqlPlans()[prop];
      if (!value) return undefined;
      return { configurable: true, enumerable: true, value };
    },
    has(_target, prop) {
      return typeof prop === "string" && prop in clawqlPlans();
    },
  }
);

export function getPlanDefinition(
  planId: ClawqlPlanId,
  env: NodeJS.ProcessEnv = process.env
): ClawqlPlanDefinition {
  return definitionFromPricePlan(stripePricePlan(planId, env));
}

export function isClawqlPlanId(value: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return isCatalogPlanId(value, env);
}
