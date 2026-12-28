/** Managed product console (cloud.clawql.com) — not this marketing app. */

import { publicEnv, type PublicEnv } from './public-env'

const DEFAULT_CONSOLE_ORIGIN = 'https://cloud.clawql.com'

export function managedConsoleOrigin(env: PublicEnv = publicEnv): string {
  const raw = env.NEXT_PUBLIC_CLAWQL_CONSOLE_URL?.trim()
  if (!raw) return DEFAULT_CONSOLE_ORIGIN
  return raw.replace(/\/$/, '')
}

/** Console sign-in URL (httpOnly session cookies are set only by the console). */
export function managedConsoleLoginUrl(
  env: PublicEnv = publicEnv,
  nextPath = '/',
): string {
  const next = nextPath.startsWith('/') ? nextPath : `/${nextPath}`
  return `${managedConsoleOrigin(env)}/login?next=${encodeURIComponent(next)}`
}

/**
 * Stripe Checkout success_url — land on console login with a post-auth next path.
 * Tokens are never written from www; the console sets httpOnly cookies on sign-in.
 */
export function checkoutSuccessUrl(env: PublicEnv = publicEnv): string {
  return managedConsoleLoginUrl(env, '/?checkout=complete')
}

/** Stripe billing portal return — not the post-checkout success handoff. */
export function billingPortalReturnUrl(env: PublicEnv = publicEnv): string {
  return managedConsoleLoginUrl(env, '/settings')
}
