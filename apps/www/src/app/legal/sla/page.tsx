import Link from 'next/link'

import { DocumentCentered } from '@/components/sections/document-centered'
import { LegalDraftBanner } from '@/components/sections/legal-draft-banner'
import { pageMetadata } from '@/lib/seo'
import { site } from '@/lib/site'

export const metadata = {
  ...pageMetadata({
    title: 'Service level (DRAFT)',
    description:
      'DRAFT service-level wording aligned to Stripe / credits billing. Enterprise SLA available on request.',
    path: '/legal/sla',
  }),
  robots: { index: false, follow: false },
}

export default function Page() {
  return (
    <DocumentCentered
      id="document"
      headline="Service level wording"
      subheadline={<p>DRAFT · draft-2026-12-13 · Enterprise SLA available on request</p>}
    >
      <LegalDraftBanner docPath="DRAFT-service-level.md" />

      <h2>Billing-aligned reality</h2>
      <ul>
        <li>
          Managed plans bill through <strong>Stripe</strong>.
        </li>
        <li>
          Public hosted pricing advertises <strong>unlimited MCP executions</strong> — ClawQL prices hosting, storage,
          and plugin bundles, not per-call execution metering.
        </li>
        <li>
          Optional closed-loop credits redeem only for ClawQL services (not bank deposits).
        </li>
        <li>
          <strong>No published service-credit / refund schedule for downtime.</strong>
        </li>
      </ul>

      <h2>Availability</h2>
      <p>
        Until a measured availability program and lawyer-approved exhibit exist, Managed Services are{' '}
        <strong>as-available</strong>. ClawQL will use commercially reasonable efforts to keep them operable.{' '}
        <strong>No Monthly Uptime Percentage is committed in this draft.</strong> The public{' '}
        <Link href={site.urls.status}>/status</Link> probe is informational only.
      </p>
      <p>
        Enterprise “custom SLA” means a negotiated Order Form — not a default public uptime number. Marketing tables
        that once listed 99% / 99.5% / 99.9% figures are not contractual evidence.
      </p>

      <h2>Support clocks</h2>
      <p>
        Email support windows shown on pricing feature lists, and the “5 business days” deletion-acknowledgment phrase,
        are <strong>aspirational / pending Human confirmation</strong> until measured and published. They are not SLAs
        in this draft.
      </p>

      <h2>Remedies (placeholder)</h2>
      <p>
        Until credits exist: dissatisfaction with availability is addressed by plan termination rights or Enterprise
        negotiation. Full draft:{' '}
        <a href="https://github.com/danielsmithdevelopment/ClawQL/blob/main/docs/legal/DRAFT-service-level.md">
          DRAFT-service-level.md
        </a>
        . Related: <Link href={site.urls.legalTerms}>Terms draft</Link>.
      </p>
    </DocumentCentered>
  )
}