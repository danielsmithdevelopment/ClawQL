import { IdpLanding } from '@/components/sections/idp-landing'
import { pageMetadata } from '@/lib/seo'

export const metadata = pageMetadata({
  title: 'Intelligent Document Processing',
  description:
    'Ontologiql IDP — full document lifecycle from ingest to VDR. Hosted pricing is not announced yet. Self-hosting the open source code is free.',
  path: '/idp',
})

export default function Page() {
  return <IdpLanding />
}
