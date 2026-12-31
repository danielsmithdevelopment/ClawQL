import { ButtonLink } from '@/components/elements/button'
import { HeroSimpleCentered } from '@/components/sections/hero-simple-centered'
import { pageMetadata } from '@/lib/seo'
import { site } from '@/lib/site'

export const metadata = pageMetadata({
  title: 'You’re on the list',
  description: 'Thanks for requesting early access to managed ClawQL.',
  path: '/signup/thanks',
})

export default function Page() {
  return (
    <HeroSimpleCentered
      id="signup-thanks"
      headline="Thanks — you’re on the early access waitlist."
      subheadline={
        <p>
          We review requests at hello@clawql.com. This is a waitlist: hosted sign-up is not open yet, and no account has
          been created. The docs explain how to self-host ClawQL in the meantime.
        </p>
      }
      cta={
        <div className="flex flex-wrap items-center justify-center gap-4">
          <ButtonLink href={site.urls.docs}>Read the docs</ButtonLink>
          <ButtonLink href={site.urls.home} color="light">
            Back to home
          </ButtonLink>
        </div>
      }
    />
  )
}
