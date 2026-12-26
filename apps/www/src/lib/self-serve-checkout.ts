/** Build-time / runtime flags for www self-serve Stripe Checkout CTA. */

import { hostedSelfServeCheckoutOpen } from './pricing'
import { billingPortalReturnUrl, checkoutSuccessUrl } from './managed-console'
import { site } from './site'

export function isSelfServeCheckoutConfigured(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    env.NEXT_PUBLIC_CLAWQL_SELF_SERVE_CHECKOUT === '1' &&
    Boolean(env.NEXT_PUBLIC_CLAWQL_CHECKOUT_API?.trim())
  )
}

/** True only when hosted pricing is published and checkout env vars are set. */
export function isSignupStripeCheckoutActive(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return hostedSelfServeCheckoutOpen && isSelfServeCheckoutConfigured(env)
}

export function selfServeCheckoutApiUrl(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  return env.NEXT_PUBLIC_CLAWQL_CHECKOUT_API?.trim() || undefined
}

/** Absolute success / cancel URLs for Stripe Checkout Session create. */
export function selfServeCheckoutRedirectUrls(
  env: NodeJS.ProcessEnv = process.env,
): { successUrl: string; cancelUrl: string; billingReturnUrl: string } {
  const origin =
    typeof window !== 'undefined'
      ? window.location.origin
      : env.NEXT_PUBLIC_SITE_URL?.trim() || 'https://ontologiql.com'
  const basePath = env.NEXT_PUBLIC_BASE_PATH ?? ''
  return {
    successUrl: checkoutSuccessUrl(env),
    cancelUrl: `${origin}${basePath}${site.urls.signup}/`,
    billingReturnUrl: billingPortalReturnUrl(env),
  }
}
