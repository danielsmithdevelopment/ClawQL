/**
 * Origins the site's own scripts may call (CSP connect-src).
 *
 * The sign-up form calls Supabase Auth and the checkout API straight from the browser,
 * so their origins must be listed when sign-up is configured. Without those settings the
 * list is unchanged.
 */
const ALWAYS = ["'self'", 'https://docs.clawql.com', 'https://gateway.clawql.app']

const LOCAL = new Set(['127.0.0.1', 'localhost'])

function exactOrigin(name, value) {
  const url = new URL(value.trim())
  const secure = url.protocol === 'https:' || (url.protocol === 'http:' && LOCAL.has(url.hostname))
  if (!secure || !/^[a-z0-9.-]+$/i.test(url.hostname)) {
    throw new Error(`${name} must be one https:// address without a wildcard (got ${url.origin})`)
  }
  return url.origin
}

/** @param {Record<string, string | undefined>} env */
export function cspConnectSrc(env) {
  const signup = ['NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_CLAWQL_CHECKOUT_API']
    .filter((name) => env[name]?.trim())
    .map((name) => exactOrigin(name, env[name]))
  return `connect-src ${[...new Set([...ALWAYS, ...signup])].join(' ')}`
}
