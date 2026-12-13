import Link from 'next/link'

import { DocumentCentered } from '@/components/sections/document-centered'
import { LegalDraftBanner } from '@/components/sections/legal-draft-banner'
import { pageMetadata } from '@/lib/seo'
import { site } from '@/lib/site'

export const metadata = {
  ...pageMetadata({
    title: 'Legal drafts (counsel review)',
    description:
      'DRAFT Terms, DPA, subprocessors, and service-level wording for Human/lawyer review — not binding, not legal advice.',
    path: '/legal',
  }),
  robots: { index: false, follow: false },
}

export default function Page() {
  return (
    <DocumentCentered
      id="document"
      headline="Legal drafts"
      subheadline={<p>Counsel-review pack. Not published as binding policies.</p>}
    >
      <LegalDraftBanner />
      <ul>
        <li>
          <Link href={site.urls.legalTerms}>Terms of Service (DRAFT)</Link>
        </li>
        <li>
          <Link href={site.urls.legalDpa}>Data Processing Agreement + subprocessors (DRAFT)</Link>
        </li>
        <li>
          <Link href={site.urls.legalSla}>Service level wording (DRAFT)</Link>
        </li>
        <li>
          <Link href={site.urls.privacy}>Privacy Policy</Link> (product page)
        </li>
        <li>
          <Link href={site.urls.dataHandling}>Data handling</Link> (practical narrative)
        </li>
      </ul>
      <p>
        Markdown sources live in the repo under{' '}
        <a href="https://github.com/danielsmithdevelopment/ClawQL/tree/main/docs/legal">docs/legal/</a>.
      </p>
    </DocumentCentered>
  )
}
