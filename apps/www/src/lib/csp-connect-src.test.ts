import { describe, expect, it } from 'vitest'
import { cspConnectSrc } from '../../scripts/csp-connect-src.mjs'

describe('website CSP connect-src', () => {
  it('is unchanged while sign-up is not configured', () => {
    expect(cspConnectSrc({})).toBe("connect-src 'self' https://docs.clawql.com https://gateway.clawql.app")
  })

  it('lets the sign-up form reach Supabase Auth and checkout, by origin only', () => {
    expect(
      cspConnectSrc({
        NEXT_PUBLIC_SUPABASE_URL: 'https://proj.supabase.co/',
        NEXT_PUBLIC_CLAWQL_CHECKOUT_API: 'https://pay.example/payments/checkout/session',
      }),
    ).toBe(
      "connect-src 'self' https://docs.clawql.com https://gateway.clawql.app https://proj.supabase.co https://pay.example",
    )
  })

  it.each(['https://*.supabase.co', 'https://*', 'http://proj.supabase.co', 'data:text/plain,x'])(
    'refuses %s, so a setting cannot widen the policy',
    (value) => {
      expect(() => cspConnectSrc({ NEXT_PUBLIC_SUPABASE_URL: value })).toThrow(/without a wildcard/)
    },
  )
})
