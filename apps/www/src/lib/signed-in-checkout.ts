/** Signed-in ClawQL checkout: org choice + Stripe Checkout or billing portal handoff. */

import type { SelfServeCheckoutPlan } from './checkout-plan'

export type CheckoutOrgOption = {
  orgId: string
  displayName: string
  stripeSubscriptionStatus: string | null
}

export type CheckoutOptionsResponse = {
  orgs: CheckoutOrgOption[]
  newCompanyLabel?: string
  message?: string
}

export type CheckoutSessionResponse = {
  kind?: 'checkout' | 'billing_portal'
  url?: string
  error?: string
  needsOrgChoice?: boolean
  orgs?: CheckoutOrgOption[]
}

export type SignedInCheckoutChoice =
  | { type: 'new_company' }
  | { type: 'existing'; orgId: string }

export function checkoutOptionsUrl(checkoutSessionApiUrl: string): string {
  const trimmed = checkoutSessionApiUrl.trim().replace(/\/$/, '')
  if (trimmed.endsWith('/checkout/session')) {
    return `${trimmed.slice(0, -'/session'.length)}/options`
  }
  if (trimmed.endsWith('/checkout')) {
    return `${trimmed}/options`
  }
  return `${trimmed}/checkout/options`
}

export async function fetchCheckoutOrgOptions(
  checkoutSessionApiUrl: string,
  accessToken: string,
): Promise<CheckoutOptionsResponse> {
  const res = await fetch(checkoutOptionsUrl(checkoutSessionApiUrl), {
    method: 'GET',
    headers: { authorization: `Bearer ${accessToken}` },
  })
  const body = (await res.json().catch(() => ({}))) as CheckoutOptionsResponse & { error?: string }
  if (!res.ok) {
    throw new Error(body.error || `Could not load billing organizations (${res.status})`)
  }
  return {
    orgs: Array.isArray(body.orgs) ? body.orgs : [],
    newCompanyLabel: body.newCompanyLabel,
    message: body.message,
  }
}

export type StartSignedInCheckoutInput = {
  checkoutSessionApiUrl: string
  accessToken: string
  plan: SelfServeCheckoutPlan
  orgName: string
  ownerEmail: string
  successUrl: string
  cancelUrl: string
  billingReturnUrl: string
  choice?: SignedInCheckoutChoice
}

/** POST checkout/session; returns redirect URL (Checkout or billing portal). */
export async function startSignedInCheckoutSession(
  input: StartSignedInCheckoutInput,
): Promise<{ url: string; kind: 'checkout' | 'billing_portal' }> {
  const bodyPayload: Record<string, unknown> = {
    plan: input.plan,
    orgName: input.orgName.trim(),
    ownerEmail: input.ownerEmail.trim(),
    successUrl: input.successUrl,
    cancelUrl: input.cancelUrl,
    billingReturnUrl: input.billingReturnUrl,
    billingMode: 'stripe_checkout',
  }
  if (input.choice?.type === 'new_company') {
    bodyPayload.newCompany = true
  } else if (input.choice?.type === 'existing') {
    bodyPayload.existingOrgId = input.choice.orgId
  }

  const res = await fetch(input.checkoutSessionApiUrl.trim(), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${input.accessToken}`,
    },
    body: JSON.stringify(bodyPayload),
  })
  const body = (await res.json().catch(() => ({}))) as CheckoutSessionResponse
  if (res.status === 409 && body.needsOrgChoice) {
    throw new CheckoutOrgChoiceRequiredError(body.orgs ?? [])
  }
  if (!res.ok || !body.url?.trim()) {
    throw new Error(body.error || `Checkout failed (${res.status})`)
  }
  const kind = body.kind === 'billing_portal' ? 'billing_portal' : 'checkout'
  return { url: body.url.trim(), kind }
}

export class CheckoutOrgChoiceRequiredError extends Error {
  readonly orgs: CheckoutOrgOption[]

  constructor(orgs: CheckoutOrgOption[]) {
    super('Choose an Ontologiql organization or start a new company.')
    this.name = 'CheckoutOrgChoiceRequiredError'
    this.orgs = orgs
  }
}

/**
 * Loads org options when signed in. Callers with orgs must collect a choice, then call again with `choice`.
 */
export async function signedInCheckoutHandoff(
  input: StartSignedInCheckoutInput,
): Promise<{ url: string; kind: 'checkout' | 'billing_portal' }> {
  if (!input.choice) {
    const options = await fetchCheckoutOrgOptions(input.checkoutSessionApiUrl, input.accessToken)
    if (options.orgs.length > 0) {
      throw new CheckoutOrgChoiceRequiredError(options.orgs)
    }
    return startSignedInCheckoutSession({ ...input, choice: { type: 'new_company' } })
  }
  return startSignedInCheckoutSession(input)
}