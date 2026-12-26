import { describe, expect, it } from 'vitest'
import { hostedSelfServeCheckoutOpen } from './pricing'
import { isSelfServeCheckoutConfigured, selfServeCheckoutRedirectUrls } from './self-serve-checkout'

describe('self-serve checkout CTA', () => {
  it('exposes billing portal return separate from checkout success', () => {
    const urls = selfServeCheckoutRedirectUrls({
      NEXT_PUBLIC_SITE_URL: 'https://ontologiql.com',
      NEXT_PUBLIC_CLAWQL_CONSOLE_URL: 'https://cloud.ontologiql.com',
    })
    expect(urls.successUrl).toContain('checkout%3Dcomplete')
    expect(urls.billingReturnUrl).toContain('%2Fsettings')
    expect(urls.billingReturnUrl).not.toContain('checkout')
  })

  it('keeps checkout disabled until hosted pricing is published', () => {
    expect(hostedSelfServeCheckoutOpen).toBe(false)
    const configured = isSelfServeCheckoutConfigured({
      NEXT_PUBLIC_CLAWQL_SELF_SERVE_CHECKOUT: '1',
      NEXT_PUBLIC_CLAWQL_CHECKOUT_API: 'https://api.example/payments/checkout/session',
    })
    expect(configured).toBe(true)
    expect(hostedSelfServeCheckoutOpen && configured).toBe(false)
  })
})