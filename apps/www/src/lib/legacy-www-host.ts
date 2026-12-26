/**
 * Page-by-page redirect from legacy `clawql.com` / `www.clawql.com` hosts
 * to `https://ontologiql.com`. Preserves pathname and query string.
 */

export const LEGACY_WWW_HOSTS = new Set(['clawql.com', 'www.clawql.com'])
export const CANONICAL_WWW_ORIGIN = 'https://ontologiql.com'

function hostnameFromHost(hostHeader: string): string {
  const host = hostHeader.split(',')[0]?.trim().toLowerCase() ?? ''
  return host.replace(/:\d+$/, '')
}

export function legacyWwwHostRedirectResponse(input: {
  readonly host: string
  readonly pathname: string
  readonly search: string
}): Response | null {
  if (!LEGACY_WWW_HOSTS.has(hostnameFromHost(input.host))) return null
  const path = input.pathname.startsWith('/') ? input.pathname : `/${input.pathname}`
  return Response.redirect(`${CANONICAL_WWW_ORIGIN}${path}${input.search}`, 308)
}
