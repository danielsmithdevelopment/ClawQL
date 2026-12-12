/**
 * Map marketing /pricing tier ids to Stripe Checkout plan ids (pro|team).
 * Self-serve Checkout only sells gateway tiers today — see clawql-payments CatalogPlanId.
 */

export type SelfServeCheckoutPlan = 'pro' | 'team'

/** Marketing gateway tiers on /pricing (and aliases customers may type). */
const MARKETING_TO_CHECKOUT: Record<string, SelfServeCheckoutPlan> = {
  developer: 'pro',
  pro: 'pro',
  teams: 'team',
  team: 'team',
}

export function resolveSelfServeCheckoutPlan(
  raw: string | null | undefined,
): SelfServeCheckoutPlan | null {
  if (!raw) return null
  const key = raw.trim().toLowerCase()
  return MARKETING_TO_CHECKOUT[key] ?? null
}

/**
 * Resolve `?plan=` for self-serve Checkout.
 * - Missing / blank → Developer (`pro`) default
 * - Known gateway aliases → mapped plan
 * - Anything else (Starter/Business/Professional/unknown) → `null` (contact sales; never silent pro)
 */
export function selfServeCheckoutPlanOrDefault(
  raw: string | null | undefined,
): SelfServeCheckoutPlan | null {
  if (raw == null || raw.trim() === '') return 'pro'
  return resolveSelfServeCheckoutPlan(raw)
}

export function checkoutPlanLabel(plan: SelfServeCheckoutPlan): string {
  return plan === 'team' ? 'Teams' : 'Developer (Pro)'
}
