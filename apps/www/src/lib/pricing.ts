/** Self-hosting the open source code is free. Hosted pricing is not announced yet. */

export const selfHostedFree = {
  name: 'Self-hosted',
  price: 'Free',
  subheadline: 'Self-hosting the open source code is free on Apache 2.0. You run it on your own computers.',
  features: [
    'search, execute, audit, cache, and skills',
    'memory_ingest and memory_recall',
    'Apache 2.0 — you pay infrastructure costs only',
  ],
} as const

export const hostedPricingCopy = {
  headline: 'Hosted pricing is not announced yet',
  body: 'Hosted pricing is not announced yet. Request access.',
  requestAccessLabel: 'Request access',
  requestAccessHref: '/signup',
} as const

/** Kept so older imports compile while hosted prices are unpublished. */
export const pricing = {
  selfHosted: {
    name: selfHostedFree.name,
    shortName: 'Self-hosted' as const,
    price: selfHostedFree.price,
    period: '',
    subheadline: selfHostedFree.subheadline,
    features: [...selfHostedFree.features],
  },
} as const

export const hostedFreeTrial = {
  durationDays: 0,
  headline: 'Request access',
  subheadline: hostedPricingCopy.body,
  noCreditCard: true,
} as const

export const earlyAccessPriceDisclaimer = hostedPricingCopy.body

/** Hosted list prices and Stripe checkout stay closed until T48 publishes the catalog. */
export const hostedSelfServeCheckoutOpen = false

export const unlimitedExecutionsTagline =
  'MCP executions are not billed as a separate meter. Customers bring their own model key.'
