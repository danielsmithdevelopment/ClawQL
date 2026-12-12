/** Managed product console (cloud.clawql.com) — not this marketing app. */

const DEFAULT_CONSOLE_ORIGIN = 'https://cloud.clawql.com'

export function managedConsoleOrigin(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.NEXT_PUBLIC_CLAWQL_CONSOLE_URL?.trim()
  if (!raw) return DEFAULT_CONSOLE_ORIGIN
  return raw.replace(/\/$/, '')
}

/** Stripe success_url — land on the managed console after Checkout. */
export function checkoutSuccessUrl(env: NodeJS.ProcessEnv = process.env): string {
  return `${managedConsoleOrigin(env)}/?checkout=complete`
}

/** Cookie Domain for sharing Supabase session with cloud.clawql.com. */
export function managedAuthCookieDomain(hostname: string): string | undefined {
  const host = hostname.split(':')[0]?.toLowerCase() ?? ''
  if (!host || host === 'localhost' || host.endsWith('.localhost')) return undefined
  if (host === 'clawql.com' || host.endsWith('.clawql.com')) return '.clawql.com'
  return undefined
}

/**
 * Persist Supabase access token so cloud.clawql.com can read it after Stripe redirects
 * (dashboard looks for sb-access-token / clawql-supabase-access-token).
 */
export function persistManagedAuthCookies(input: {
  accessToken: string
  refreshToken?: string
  maxAgeSeconds?: number
}): void {
  if (typeof document === 'undefined') return
  const maxAge = input.maxAgeSeconds ?? 60 * 60 * 24 * 7
  const hostname = typeof window !== 'undefined' ? window.location.hostname : ''
  const domain = managedAuthCookieDomain(hostname)
  const domainPart = domain ? `; Domain=${domain}` : ''
  const secure = typeof window !== 'undefined' && window.location.protocol === 'https:' ? '; Secure' : ''
  const base = `Path=/; Max-Age=${maxAge}; SameSite=Lax${secure}${domainPart}`
  document.cookie = `clawql-supabase-access-token=${encodeURIComponent(input.accessToken)}; ${base}`
  document.cookie = `sb-access-token=${encodeURIComponent(input.accessToken)}; ${base}`
  if (input.refreshToken) {
    document.cookie = `clawql-supabase-refresh-token=${encodeURIComponent(input.refreshToken)}; ${base}`
  }
}
