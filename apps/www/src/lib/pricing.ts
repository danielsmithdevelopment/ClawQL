import stripePrices from '../../../../packages/clawql-payments/src/plans/stripe-prices.json'
import { isSelfServeCheckoutConfigured } from './self-serve-checkout'

export type BillingPeriod = 'Monthly' | 'Yearly'

/** Gateway + memory tiers (no IDP bundle). */
export type GatewayTierId = 'developer' | 'teams'

/** IDP plugin bundle tiers — document pipeline + VDR. */
export type IdpTierId = 'starter' | 'business' | 'professional'

export type ManagedTierId = GatewayTierId | IdpTierId

/** Comparison table columns — self-hosted plus all managed tiers. */
export const pricingPlanNames = ['Self-hosted', 'Developer', 'Teams', 'Starter', 'Business', 'Professional'] as const

export type PricingPlanName = (typeof pricingPlanNames)[number]

/** Customer-facing promise — no execution caps or overage on hosted tiers. */
export const unlimitedExecutionsTagline =
  'Unlimited MCP executions on every hosted tier — no caps, no overage, no meter.'

/** Public list prices are early-access and subject to change until unit costs are measured on a real host. */
export const earlyAccessPriceDisclaimer =
  'Early-access list prices — subject to change. Self-host remains free on Apache 2.0.'

/** Hosted entry point — waitlist by default; Stripe Checkout copy when self-serve env is set. */
const hostedFreeTrialWaitlist = {
  durationDays: 14,
  headline: 'Request early access',
  subheadline:
    'Join the managed hosting waitlist for Developer-tier evaluation — persistent vault memory, unlimited executions, global edge endpoint. Self-host free today while slots open.',
  noCreditCard: true,
} as const

const hostedFreeTrialSelfServe = {
  durationDays: 14,
  headline: 'Start with Stripe Checkout',
  subheadline:
    'Subscribe to the managed gateway tier you picked on Pricing (Developer / Pro or Teams) — persistent vault memory, unlimited executions, global edge endpoint. After payment you land on the console; org provisions via webhook.',
  noCreditCard: false,
} as const

export const hostedFreeTrial = isSelfServeCheckoutConfigured() ? hostedFreeTrialSelfServe : hostedFreeTrialWaitlist

/** Gateway-tier hosting benefits (customer-facing; no provider names). */
export const gatewayEdgeHostingFeature = 'Global edge-hosted MCP endpoint'
export const vaultRecallStorageFeature = 'Vault storage — no egress penalties on memory recall'
export const singleMcpEndpointFeature = 'One MCP endpoint on every tier — same URL when you upgrade'

/** Annual billing: ~2 months free on paid managed tiers. */
export const annualBillingSavingsLabel = '2 months free'

export const annualBillingTotals = {
  developer: '$290/yr',
  teams: '$990/yr',
  starter: '$2,988/yr',
  business: '$5,988/yr',
  professional: '$12,000/yr',
} as const

export const pluginBundles = {
  gateway: {
    name: 'MCP Gateway',
    description:
      'search, execute, audit, cache, skills_list, skills_get — always-on Core. Global edge hosting on gateway tiers. Unlimited integrations and executions. Vault-backed memory with no per-recall egress penalties.',
    tiers: ['Developer', 'Teams'] as const,
  },
  memory: {
    name: 'Memory & Search',
    description: 'Obsidian vault, memory_ingest/recall, Onyx semantic search over your indexed data.',
    tiers: ['Developer', 'Teams'] as const,
  },
  idp: {
    name: 'IDP Plugin Bundle',
    description:
      'Opt-in dedicated document-processing infrastructure — Tika, Gotenberg, Stirling, archive layer, classify/extract, Coneshare VDR, sovereign inference. Provisions when you activate Starter or above.',
    tiers: ['Starter', 'Business', 'Professional'] as const,
  },
} as const

export const sovereignSecurityPack = {
  name: 'Sovereign Security Pack',
  monthlyPrice: '$200',
  period: '/mo',
  subheadline:
    'Optional on any paid tier. Included in Enterprise. Paid extras beyond base WORM (on by default): Kata isolation, model weight verification, Panguard fail-closed ATR, and monthly posture reports.',
  features: [
    'Kata Container VM isolation for agent workloads',
    'Model weight integrity verification (SHA-256 + Cosign)',
    'Panguard ATR fail-closed enforcement',
    'Presidio pre-log redaction pipeline',
    'Monthly automated security posture report',
  ],
} as const

export const pricing = {
  selfHosted: {
    name: 'Self-hosted',
    shortName: 'Self-hosted' as const,
    price: '$0',
    period: '',
    subheadline:
      'The full Apache 2.0 stack runs on your hardware — Helm chart, GHCR images, no license fee, no feature restrictions. Compose plugins via CLAWQL_INSTANCE_SPEC / CLAWQL_TIER (and CLAWQL_ENABLE_* when the instance allows). Provider catalog is empty by default.',
    features: [
      'search, execute, audit, cache, skills_* (Core — always on)',
      'memory_ingest & memory_recall (default on)',
      'Full IDP pipeline when you opt in (8 vendors)',
      'Apache 2.0 — you pay infra costs only',
      'Helm charts & GHCR images',
    ],
  },
  developer: {
    name: 'Developer',
    shortName: 'Developer' as const,
    monthlyPrice: '$29',
    annualPricePerMonth: '$24',
    period: '/mo',
    badge: 'Gateway + memory · early access',
    pluginBundle: 'gateway' as const,
    valueAnchor:
      'Unlimited executions + vault memory + compounding efficiency layers (shipped and planned) — compare metered gateways on measured equal-arm results.',
    subheadline:
      'MCP gateway + agent memory vault for developers connecting Claude Code, Cursor, or Codex to your APIs. Request early access for managed hosting, or self-host free today.',
    features: [
      'Unlimited MCP executions',
      gatewayEdgeHostingFeature,
      vaultRecallStorageFeature,
      singleMcpEndpointFeature,
      '1 user · unlimited integrations',
      'memory_ingest & memory_recall vault',
      'Email support (72 hr)',
    ],
  },
  teams: {
    name: 'Teams',
    shortName: 'Teams' as const,
    monthlyPrice: '$99',
    annualPricePerMonth: '$82',
    period: '/mo',
    badge: 'Gateway + memory + search',
    pluginBundle: 'memory' as const,
    valueAnchor: 'Agent infrastructure — semantic memory across connected tools without document processing.',
    subheadline:
      'Full Onyx semantic search + memory vault + MCP gateway for teams building agent workflows. Add Starter when you need document processing.',
    features: [
      'Unlimited MCP executions',
      gatewayEdgeHostingFeature,
      vaultRecallStorageFeature,
      singleMcpEndpointFeature,
      '5 users · unlimited integrations',
      'Full Onyx semantic search',
      'Obsidian vault + ingest_external_knowledge',
    ],
  },
  starter: {
    name: 'Starter',
    shortName: 'Starter' as const,
    monthlyPrice: '$299',
    annualPricePerMonth: '$249',
    period: '/mo',
    badge: 'IDP plugin bundle',
    pluginBundle: 'idp' as const,
    valueAnchor: 'Replaces DocSend + basic IDP — you opted into document processing explicitly.',
    subheadline:
      'Activates the IDP plugin bundle on dedicated tenant infrastructure: Tika, Gotenberg, Stirling, archive layer, classify/extract, Coneshare VDR, sovereign inference. Your MCP endpoint and vault memory stay the same.',
    features: [
      'Unlimited MCP executions',
      'Dedicated tenant · full IDP pipeline',
      '5,000 documents/month',
      '5 users · 50 GB storage',
      'Coneshare VDR + dynamic watermarking',
      'Sovereign LLM · full IDP pipeline',
      'Email support (48 hr)',
    ],
  },
  business: {
    name: 'Business',
    shortName: 'Business' as const,
    monthlyPrice: '$599',
    annualPricePerMonth: '$499',
    period: '/mo',
    badge: 'IDP plugin bundle',
    pluginBundle: 'idp' as const,
    valueAnchor: 'Equivalent incumbent stack: $3,000–6,000/mo across IDP + VDR + search.',
    subheadline:
      'Full IDP bundle + priority processing, enhanced Onyx, 25,000 documents/month. Enterprise SLA available on request.',
    features: [
      'Unlimited MCP executions',
      '25,000 documents/month',
      '25 users · 500 GB storage',
      'Coneshare VDR · full analytics',
      'Onyx cross-document search',
      'Email support (24 hr)',
    ],
  },
  professional: {
    name: 'Professional',
    shortName: 'Professional' as const,
    monthlyPrice: '$1,200',
    annualPricePerMonth: '$1,000',
    period: '/mo',
    badge: 'Full stack',
    pluginBundle: 'idp' as const,
    valueAnchor: 'Vertical deployments — lending, legal, real estate. One fine-tune adapter included.',
    subheadline:
      'Full IDP bundle + dedicated namespace, SSO/SAML (sales-assisted setup), one vertical fine-tune adapter. Enterprise SLA available on request.',
    features: [
      'Unlimited MCP executions',
      '75,000 documents/month',
      'Unlimited users · 2 TB storage',
      'Dedicated namespace + priority queue',
      'One vertical fine-tune adapter',
      'SSO/SAML (sales-assisted setup) · Slack Connect · Enterprise SLA available on request',
    ],
  },
  enterprise: {
    name: 'Enterprise',
    priceFrom: '$3,500',
    period: '/mo',
    subheadline:
      'Large enterprises and regulated industries. Dedicated node, custom fine-tune with retraining, multi-region (EU available), DPA/BAA on request, dedicated CSM. Sovereign Security Pack included.',
    features: [
      'Unlimited documents · custom storage',
      'Dedicated node (dedicated hardware, not shared namespace)',
      'Custom vertical fine-tune + retraining',
      'EU multi-region · white-label Coneshare',
      'Sovereign Security Pack included',
      'Dedicated CSM & Order Form SLA — Enterprise SLA available on request.',
    ],
  },
} as const

export function managedPrice(tier: ManagedTierId, billing: BillingPeriod): string {
  const t = pricing[tier]
  return billing === 'Monthly' ? t.monthlyPrice : t.annualPricePerMonth
}

export function annualBillingNoteText(billing: BillingPeriod, tier: ManagedTierId): string | null {
  if (billing !== 'Yearly') return null
  const total = annualBillingTotals[tier]
  return ` Billed annually (${total}) — ${annualBillingSavingsLabel} vs monthly billing.`
}

/** Business tier all-in max with optional Sovereign Security Pack. */
export const businessAllInMonthly = '$799'

function formatUsdFromCents(cents: number | null): string {
  if (cents == null) return 'Contact sales'
  if (cents === 0) return '$0'
  return `$${cents / 100}`
}

function formatLimit(value: number | null, unit: string): string {
  if (value == null) return 'Custom'
  return `${value.toLocaleString('en-US')} ${unit}`
}

/** Launch billing plans from the same file Stripe setup reads. */
export const launchCatalog = stripePrices

export const launchPlans = stripePrices.plans.map((plan) => ({
  id: plan.id,
  name: plan.name,
  monthlyPrice: formatUsdFromCents(plan.monthlyAmountCents),
  period: plan.monthlyAmountCents == null ? '' : '/mo',
  seats: plan.seats,
  documentsPerMonth: plan.documentsPerMonth,
  memoryMb: plan.memoryMb,
  inferenceCallsPerMonth: plan.inferenceCallsPerMonth,
  checkout: plan.checkout,
  features: [
    `Seats: ${plan.seats == null ? 'Custom' : plan.seats}`,
    `Documents / month: ${formatLimit(plan.documentsPerMonth, '').trim()}`,
    `Memory: ${formatLimit(plan.memoryMb, 'MB')}`,
    'Customers bring their own model key — model usage is not billed',
    'Unlimited MCP executions',
  ],
}))
