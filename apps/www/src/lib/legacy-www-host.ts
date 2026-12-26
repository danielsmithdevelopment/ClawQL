/**
 * Page-by-page redirect from legacy `clawql.com` / `www.clawql.com` hosts
 * to `https://ontologiql.com`. Preserves pathname and query string.
 *
 * Gated behind `CLAWQL_ENABLE_ONTOLOGIQL_REDIRECTS` (OFF by default) so
 * deploying before `ontologiql.com` DNS and certificates are live never
 * takes `clawql.com` offline.
 */

export const LEGACY_WWW_HOSTS = new Set(['clawql.com', 'www.clawql.com'])
export const CANONICAL_WWW_ORIGIN = 'https://ontologiql.com'
export const ONTOLOGIQL_REDIRECTS_ENV_VAR = 'CLAWQL_ENABLE_ONTOLOGIQL_REDIRECTS'

export function isOntologiqlRedirectsEnabled(
  env?: Readonly<Record<string, string | undefined>>,
): boolean {
  const raw = env?.[ONTOLOGIQL_REDIRECTS_ENV_VAR]?.trim().toLowerCase()
  return raw === 'true' || raw === '1'
}

function hostnameFromHost(hostHeader: string): string {
  const host = hostHeader.split(',')[0]?.trim().toLowerCase() ?? ''
  return host.replace(/:\d+$/, '')
}

export function legacyWwwHostRedirectResponse(input: {
  readonly host: string
  readonly pathname: string
  readonly search: string
  readonly env?: Readonly<Record<string, string | undefined>>
}): Response | null {
  if (!isOntologiqlRedirectsEnabled(input.env)) return null
  if (!LEGACY_WWW_HOSTS.has(hostnameFromHost(input.host))) return null
  const path = input.pathname.startsWith('/') ? input.pathname : `/${input.pathname}`
  return Response.redirect(`${CANONICAL_WWW_ORIGIN}${path}${input.search}`, 308)
}
