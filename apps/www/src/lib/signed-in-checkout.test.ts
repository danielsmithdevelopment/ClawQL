import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  checkoutOptionsUrl,
  signedInCheckoutHandoff,
  startSignedInCheckoutSession,
} from './signed-in-checkout'

describe('signed-in-checkout', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('derives checkout options URL from the session API URL', () => {
    expect(checkoutOptionsUrl('https://api.example/payments/checkout/session')).toBe(
      'https://api.example/payments/checkout/options',
    )
  })

  it('completes new-company checkout when the buyer has no Stripe organizations', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith('/checkout/options') && init?.method === 'GET') {
          return new Response(JSON.stringify({ orgs: [] }), { status: 200 })
        }
        if (url.endsWith('/checkout/session') && init?.method === 'POST') {
          return new Response(
            JSON.stringify({
              kind: 'checkout',
              url: 'https://checkout.stripe.com/c/pay/cs_test',
            }),
            { status: 201 },
          )
        }
        throw new Error(`unexpected fetch ${url}`)
      }),
    )

    const result = await signedInCheckoutHandoff({
      checkoutSessionApiUrl: 'https://api.example/payments/checkout/session',
      accessToken: 'tok',
      plan: 'pro',
      orgName: 'New Co',
      ownerEmail: 'a@new.co',
      successUrl: 'https://ok',
      cancelUrl: 'https://cancel',
      billingReturnUrl: 'https://cloud.ontologiql.com/login?next=%2Fsettings',
    })
    expect(result.kind).toBe('checkout')
    expect(result.url).toContain('checkout.stripe.com')
  })

  it('requires an org choice before POST when returning organizations exist', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith('/checkout/options')) {
          return new Response(
            JSON.stringify({
              orgs: [{ orgId: 'alpha', displayName: 'Alpha', stripeSubscriptionStatus: 'canceled' }],
            }),
            { status: 200 },
          )
        }
        throw new Error('session must not be called without a choice')
      }),
    )

    await expect(
      signedInCheckoutHandoff({
        checkoutSessionApiUrl: 'https://api.example/payments/checkout/session',
        accessToken: 'tok',
        plan: 'pro',
        orgName: 'Alpha',
        ownerEmail: 'a@alpha.co',
        successUrl: 'https://ok',
        cancelUrl: 'https://cancel',
        billingReturnUrl: 'https://cloud.ontologiql.com/login?next=%2Fsettings',
      }),
    ).rejects.toMatchObject({ name: 'CheckoutOrgChoiceRequiredError' })
  })

  it('sends an active customer to the billing portal after they choose their org', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith('/checkout/session') && init?.method === 'POST') {
          const payload = JSON.parse(String(init.body)) as { existingOrgId?: string }
          expect(payload.existingOrgId).toBe('active-co')
          return new Response(
            JSON.stringify({
              kind: 'billing_portal',
              url: 'https://billing.stripe.com/session/test_portal',
            }),
            { status: 201 },
          )
        }
        throw new Error(`unexpected fetch ${url}`)
      }),
    )

    const result = await startSignedInCheckoutSession({
      checkoutSessionApiUrl: 'https://api.example/payments/checkout/session',
      accessToken: 'tok',
      plan: 'pro',
      orgName: 'Active Co',
      ownerEmail: 'a@active.co',
      successUrl: 'https://ok',
      cancelUrl: 'https://cancel',
      billingReturnUrl: 'https://cloud.ontologiql.com/login?next=%2Fsettings',
      choice: { type: 'existing', orgId: 'active-co' },
    })
    expect(result.kind).toBe('billing_portal')
    expect(result.url).toContain('billing.stripe.com')
  })
})