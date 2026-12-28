/**
 * Production sign-up guard for apps/www (T34 Step 5 / WEB-02).
 *
 * - Keeps hosted sign-up closed (waitlist mode) until T48 prices are approved
 *   (`hostedSelfServeCheckoutOpen === true`), and then always requires a paid plan.
 * - Fails loudly when production sign-up or self-serve checkout is enabled
 *   with missing or malformed env vars — never falls back silently to waitlist.
 */

import { hostedSelfServeCheckoutOpen } from './pricing'
import { publicEnv, type PublicEnv } from './public-env'

export const REQUIRED_PRODUCTION_SIGNUP_ENV_KEYS = [
  'NEXT_PUBLIC_SUPABASE_URL',
  'NEXT_PUBLIC_SUPABASE_ANON_KEY',
  'NEXT_PUBLIC_CLAWQL_CONSOLE_URL',
  'NEXT_PUBLIC_CLAWQL_SELF_SERVE_CHECKOUT',
  'NEXT_PUBLIC_CLAWQL_CHECKOUT_API',
] as const

const DISPOSABLE_DOMAINS = new Set([
  '10minutemail.com',
  '10minutemail.net',
  '20minutemail.com',
  'burnermail.io',
  'discard.email',
  'dispostable.com',
  'dropmail.me',
  'emailondeck.com',
  'fakeinbox.com',
  'getairmail.com',
  'getnada.com',
  'guerrillamail.com',
  'guerrillamail.net',
  'guerrillamail.org',
  'harakirimail.com',
  'maildrop.cc',
  'mailinator.com',
  'mailnesia.com',
  'mintemail.com',
  'mohmal.com',
  'mytemp.email',
  'sharklasers.com',
  'temp-mail.io',
  'temp-mail.org',
  'tempail.com',
  'tempmail.com',
  'tempr.email',
  'throwaway.email',
  'trashmail.com',
  'yopmail.com',
])

function isTruthy(value: string | undefined): boolean {
  if (!value) return false
  const n = value.trim().toLowerCase()
  return n === '1' || n === 'true' || n === 'yes' || n === 'on'
}

function isValidHttpUrl(raw: string | undefined): boolean {
  if (!raw?.trim()) return false
  try {
    const parsed = new URL(raw.trim())
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

export type SignupGuardValidationResult = {
  readonly mode: 'waitlist' | 'production_signup'
  readonly ok: boolean
  readonly errors: readonly string[]
}

/**
 * Validate website sign-up configuration for build-time and runtime checks.
 * Never silently downgrades to the waitlist when real sign-up is requested.
 */
export function validateWebsiteSignupEnv(
  env: PublicEnv = publicEnv,
  opts?: { readonly hostedCheckoutOpen?: boolean },
): SignupGuardValidationResult {
  const pricesOpen = opts?.hostedCheckoutOpen ?? hostedSelfServeCheckoutOpen
  const prodSignupRequested = isTruthy(env.NEXT_PUBLIC_CLAWQL_PRODUCTION_SIGNUP)
  const checkoutFlagOn = isTruthy(env.NEXT_PUBLIC_CLAWQL_SELF_SERVE_CHECKOUT)
  const mustValidateRealSignup = prodSignupRequested || checkoutFlagOn || pricesOpen

  if (!mustValidateRealSignup) {
    return { mode: 'waitlist', ok: true, errors: [] }
  }

  const errors: string[] = []
  if (prodSignupRequested && !pricesOpen) {
    errors.push(
      'NEXT_PUBLIC_CLAWQL_PRODUCTION_SIGNUP=1 cannot be enabled while hosted pricing (T48) is closed (hostedSelfServeCheckoutOpen=false).',
    )
  }

  if (!isValidHttpUrl(env.NEXT_PUBLIC_SUPABASE_URL)) {
    errors.push('Missing or invalid NEXT_PUBLIC_SUPABASE_URL (must be an https:// URL).')
  }
  if (!env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim()) {
    errors.push('Missing NEXT_PUBLIC_SUPABASE_ANON_KEY.')
  }
  if (!isValidHttpUrl(env.NEXT_PUBLIC_CLAWQL_CONSOLE_URL)) {
    errors.push('Missing or invalid NEXT_PUBLIC_CLAWQL_CONSOLE_URL (must be an https:// URL).')
  }
  if (!checkoutFlagOn) {
    errors.push(
      'Hosted sign-up requires a paid plan: set NEXT_PUBLIC_CLAWQL_SELF_SERVE_CHECKOUT=1.',
    )
  }
  if (!isValidHttpUrl(env.NEXT_PUBLIC_CLAWQL_CHECKOUT_API)) {
    errors.push('Missing or invalid NEXT_PUBLIC_CLAWQL_CHECKOUT_API (must be an https:// URL).')
  }

  return {
    mode: 'production_signup',
    ok: errors.length === 0,
    errors,
  }
}

/**
 * Only show the console "Sign in" link on the public /signup page when real
 * hosted sign-up is open — never link prospects to an unlaunched console while
 * hosted sign-up is still closed (waitlist mode).
 */
export function shouldShowSignupConsoleSignInLink(
  env: PublicEnv = publicEnv,
  opts?: { readonly hostedCheckoutOpen?: boolean },
): boolean {
  const pricesOpen = opts?.hostedCheckoutOpen ?? hostedSelfServeCheckoutOpen
  return (
    pricesOpen &&
    isTruthy(env.NEXT_PUBLIC_CLAWQL_SELF_SERVE_CHECKOUT) &&
    Boolean(env.NEXT_PUBLIC_CLAWQL_CHECKOUT_API?.trim())
  )
}

/** Normalize user email on the marketing sign-up form. */
export function normalizeSignupEmail(raw: string): string {
  return raw.trim().toLowerCase()
}

/** Client-side check matching server-side throwaway domain blocking. */
export function isThrowawaySignupEmail(raw: string): boolean {
  const cleaned = normalizeSignupEmail(raw)
  const at = cleaned.lastIndexOf('@')
  if (at <= 0 || at === cleaned.length - 1) return false
  const domain = cleaned.slice(at + 1).replace(/\.+$/, '')
  if (!domain) return false
  if (DISPOSABLE_DOMAINS.has(domain)) return true
  const labels = domain.split('.')
  for (let i = 1; i <= labels.length - 2; i += 1) {
    if (DISPOSABLE_DOMAINS.has(labels.slice(i).join('.'))) return true
  }
  return false
}
