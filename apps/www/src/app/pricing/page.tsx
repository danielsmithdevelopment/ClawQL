import { ButtonLink, PlainButtonLink } from '@/components/elements/button'
import { Section } from '@/components/elements/section'
import { ChevronIcon } from '@/components/icons/chevron-icon'
import { CallToActionSimpleCentered } from '@/components/sections/call-to-action-simple-centered'
import { FAQsAccordion, Faq } from '@/components/sections/faqs-accordion'
import { PlanComparisonTable } from '@/components/sections/plan-comparison-table'
import { Plan, PricingHeroMultiTier } from '@/components/sections/pricing-hero-multi-tier'
import { earlyAccessPriceDisclaimer, launchCatalog, launchPlans, pricing } from '@/lib/pricing'
import { pageMetadata } from '@/lib/seo'
import { site } from '@/lib/site'

export const metadata = pageMetadata({
  title: 'Pricing',
  description:
    'Launch plans for hosted use: Free, Pro, Team, and Enterprise. Seats, documents, and memory follow the product plan file. Model usage is not billed.',
  path: '/pricing',
})

function launchPlanCards() {
  return (
    <>
      {launchPlans.map((plan) => (
        <Plan
          key={plan.id}
          name={plan.name}
          price={plan.monthlyPrice}
          period={plan.period}
          subheadline={
            <p>
              {plan.id === 'enterprise'
                ? 'Negotiated invoice billing from Pragmatic Vectors LLC.'
                : `${plan.name} monthly subscription.`}
            </p>
          }
          features={[...plan.features]}
          cta={
            plan.checkout ? (
              <ButtonLink href={`${site.urls.signup}?plan=${plan.id}`} size="lg">
                Request access
              </ButtonLink>
            ) : plan.id === 'free' ? (
              <ButtonLink href={`${site.urls.docs}/readme/getting-started`} size="lg">
                Start free
              </ButtonLink>
            ) : (
              <ButtonLink href={site.urls.contact} size="lg">
                Contact sales
              </ButtonLink>
            )
          }
        />
      ))}
    </>
  )
}

export default function Page() {
  const byId = Object.fromEntries(launchPlans.map((plan) => [plan.id, plan]))
  return (
    <>
      <p className="mx-auto max-w-7xl px-6 pt-8 text-sm/6 text-mist-600 dark:text-mist-500">
        {earlyAccessPriceDisclaimer} Sold by {launchCatalog.company}.
      </p>
      <Section id="self-hosted" eyebrow="Open source" headline="Run it yourself, free forever">
        <div className="flex flex-col gap-6 rounded-xl bg-mist-950/2.5 p-6 sm:flex-row sm:items-center sm:justify-between dark:bg-white/5">
          <div className="max-w-2xl">
            <p className="text-sm/7 text-mist-700 dark:text-mist-400">{pricing.selfHosted.subheadline}</p>
            <ul className="mt-4 space-y-1 text-sm/7 text-mist-600 dark:text-mist-600">
              {pricing.selfHosted.features.map((feature) => (
                <li key={feature}>· {feature}</li>
              ))}
            </ul>
          </div>
          <ButtonLink href={`${site.urls.docs}/readme/getting-started`} size="lg" className="shrink-0">
            Quick start
          </ButtonLink>
        </div>
      </Section>

      <PricingHeroMultiTier
        id="pricing-launch"
        headline="Hosted plans"
        subheadline={
          <p>
            Free, Pro, Team, and Enterprise. Limits below are the same seats, documents, memory, and inference quotas
            the product enforces. Customers bring their own model key, so model usage is not billed.
          </p>
        }
        options={['Monthly']}
        plans={{ Monthly: launchPlanCards() }}
      />

      <PlanComparisonTable
        id="pricing-compare"
        plans={['Self-hosted', 'Free', 'Pro', 'Team', 'Enterprise']}
        features={[
          {
            title: 'Plan limits',
            features: [
              {
                name: 'Seats',
                value: {
                  'Self-hosted': 'Your infra',
                  Free: String(byId.free?.seats ?? ''),
                  Pro: String(byId.pro?.seats ?? ''),
                  Team: String(byId.team?.seats ?? ''),
                  Enterprise: 'Custom',
                },
              },
              {
                name: 'Documents / month',
                value: {
                  'Self-hosted': 'Unlimited (your infra)',
                  Free: String(byId.free?.documentsPerMonth ?? ''),
                  Pro: String(byId.pro?.documentsPerMonth ?? ''),
                  Team: String(byId.team?.documentsPerMonth ?? ''),
                  Enterprise: 'Custom',
                },
              },
              {
                name: 'Memory (MB)',
                value: {
                  'Self-hosted': 'Your infra',
                  Free: String(byId.free?.memoryMb ?? ''),
                  Pro: String(byId.pro?.memoryMb ?? ''),
                  Team: String(byId.team?.memoryMb ?? ''),
                  Enterprise: 'Custom',
                },
              },
              {
                name: 'Model usage',
                value: {
                  'Self-hosted': 'Your keys',
                  Free: 'Not billed',
                  Pro: 'Not billed',
                  Team: 'Not billed',
                  Enterprise: 'Not billed',
                },
              },
              {
                name: 'MCP executions',
                value: {
                  'Self-hosted': 'Unlimited (your infra)',
                  Free: 'Unlimited',
                  Pro: 'Unlimited',
                  Team: 'Unlimited',
                  Enterprise: 'Unlimited',
                },
              },
            ],
          },
          {
            title: 'Support & SLA',
            features: [
              {
                name: 'SLA',
                value: {
                  'Self-hosted': '—',
                  Free: 'None published',
                  Pro: 'None published',
                  Team: 'None published',
                  Enterprise: 'Order Form only',
                },
              },
            ],
          },
        ]}
      />

      <FAQsAccordion id="faqs" headline="Pricing questions">
        <Faq
          id="faq-1"
          question="Is self-hosted really free?"
          answer="Yes. Self-host remains free on Apache 2.0. You pay only for compute and storage on your own hardware."
        />
        <Faq
          id="faq-2"
          question="Do you charge for model usage?"
          answer="No. Customers bring their own model key. Hosted plans do not meter or invoice model tokens."
        />
        <Faq
          id="faq-3"
          question="What happens if a payment fails?"
          answer="Stripe retries the card. While retries continue the subscription is past due and the console stays available. If Stripe marks the subscription unpaid, the organization becomes read-only. Data is not deleted, and export stays available."
        />
        <Faq
          id="faq-4"
          question="Who appears on the invoice?"
          answer={`${launchCatalog.product} products are sold by ${launchCatalog.company}. Card statements use ${launchCatalog.statementDescriptor}.`}
        />
      </FAQsAccordion>

      <CallToActionSimpleCentered
        id="call-to-action"
        headline="Self-host free or request hosted access"
        subheadline={
          <p>
            Install with <code className="text-sm">npx clawql-mcp</code> on your hardware, or request hosted Pro at{' '}
            {byId.pro?.monthlyPrice}/mo or Team at {byId.team?.monthlyPrice}/mo.
          </p>
        }
        cta={
          <div className="flex items-center gap-4">
            <ButtonLink href={site.urls.signup} size="lg">
              Request access
            </ButtonLink>
            <PlainButtonLink href={site.urls.docs} size="lg">
              Self-host guide <ChevronIcon />
            </PlainButtonLink>
          </div>
        }
      />
    </>
  )
}
