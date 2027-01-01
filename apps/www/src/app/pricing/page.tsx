import { ButtonLink } from '@/components/elements/button'
import { Section } from '@/components/elements/section'
import { hostedPricingCopy, selfHostedFree } from '@/lib/pricing'
import { pageMetadata } from '@/lib/seo'
import { site } from '@/lib/site'

export const metadata = pageMetadata({
  title: 'Pricing',
  description:
    'ClawQL: self-hosting the open source code is free. Hosted pricing is not announced yet. Request access.',
  path: '/pricing',
})

export default function Page() {
  return (
    <>
      <Section id="self-hosted" eyebrow="Open source" headline="Self-hosting the open source code is free">
        <div className="flex flex-col gap-6 rounded-xl bg-mist-950/2.5 p-6 sm:flex-row sm:items-center sm:justify-between dark:bg-white/5">
          <div className="max-w-2xl">
            <p className="text-sm/7 text-mist-700 dark:text-mist-400">{selfHostedFree.subheadline}</p>
            <ul className="mt-4 space-y-1 text-sm/7 text-mist-600 dark:text-mist-400">
              {selfHostedFree.features.map((feature) => (
                <li key={feature}>· {feature}</li>
              ))}
            </ul>
            <p className="mt-4 text-xs/5 text-mist-600 dark:text-mist-400">{site.releaseNote}</p>
          </div>
          <ButtonLink href={`${site.urls.docs}/readme/getting-started`} size="lg" className="shrink-0">
            Quick start
          </ButtonLink>
        </div>
      </Section>

      <Section id="hosted" eyebrow="Hosted" headline={hostedPricingCopy.headline}>
        <div className="max-w-2xl">
          <p className="text-sm/7 text-mist-700 dark:text-mist-400">{hostedPricingCopy.body}</p>
          <p className="mt-4 text-sm/7 text-mist-700 dark:text-mist-400">
            SLA: None published. Availability terms, if any, are Order Form only.
          </p>
          <div className="mt-6">
            <ButtonLink href={hostedPricingCopy.requestAccessHref} size="lg">
              {hostedPricingCopy.requestAccessLabel}
            </ButtonLink>
          </div>
        </div>
      </Section>
    </>
  )
}
