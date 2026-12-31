import { ButtonLink } from '@/components/elements/button'
import { HeroSimpleCentered } from '@/components/sections/hero-simple-centered'
import { managedConsoleLoginUrl } from '@/lib/managed-console'
import { pageMetadata } from '@/lib/seo'
import { site } from '@/lib/site'

export const metadata = pageMetadata({
  title: 'You’re on the list',
  description:
    'Thanks for requesting early access to managed Ontologiql — or continue to the console after Checkout.',
  path: '/signup/thanks',
})

export default function Page() {
  const consoleLoginUrl = managedConsoleLoginUrl(undefined, '/?checkout=complete')
  return (
    <HeroSimpleCentered
      id="signup-thanks"
      headline="Thanks — next step is your console."
      subheadline={
        <p>
          If you just finished Stripe Checkout, sign in on the managed console with the account you created — your org
          provisions from the payment webhook. Waitlist requests are reviewed at hello@ontologiql.com; self-host anytime
          with <code className="text-sm">npx clawql-mcp</code>.
        </p>
      }
      cta={
        <div className="flex flex-wrap items-center justify-center gap-4">
          <ButtonLink href={consoleLoginUrl}>Sign in to console</ButtonLink>
          <ButtonLink href={site.urls.docs} color="light">
            Read the docs
          </ButtonLink>
          <ButtonLink href={site.urls.home} color="light">
            Back to home
          </ButtonLink>
        </div>
      }
    />
  )
}
