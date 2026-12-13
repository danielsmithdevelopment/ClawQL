import Link from 'next/link'

import { DocumentCentered } from '@/components/sections/document-centered'
import { LegalDraftBanner } from '@/components/sections/legal-draft-banner'
import { pageMetadata } from '@/lib/seo'
import { site } from '@/lib/site'

export const metadata = {
  ...pageMetadata({
    title: 'DPA & subprocessors (DRAFT)',
    description:
      'DRAFT Data Processing Agreement and repo-derived subprocessor list — pending lawyer review; not binding.',
    path: '/legal/dpa',
  }),
  robots: { index: false, follow: false },
}

export default function Page() {
  return (
    <DocumentCentered
      id="document"
      headline="Data Processing Agreement"
      subheadline={<p>DRAFT · draft-2026-12-13 · managed Customer Content</p>}
    >
      <LegalDraftBanner docPath="DRAFT-dpa.md" />

      <h2>Roles</h2>
      <p>
        Customer is controller of Customer Personal Data in Managed Services; ClawQL is processor for that content.
        ClawQL is an independent controller for marketing waitlist, consented first-party analytics, and ClawQL billing
        records. Self-hosted: ClawQL is generally not a processor (no phone-home by design).
      </p>

      <h2>Subprocessors (repo-derived — do not invent)</h2>
      <div className="overflow-x-auto">
        <table>
          <thead>
            <tr>
              <th>Vendor</th>
              <th>Purpose</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>Stripe</td>
              <td>Managed plan payments</td>
              <td>Shipped (`clawql-payments`)</td>
            </tr>
            <tr>
              <td>Supabase</td>
              <td>Human Auth for managed signup/login when configured</td>
              <td>Shipped (`clawql-supabase`)</td>
            </tr>
            <tr>
              <td>Cloudflare</td>
              <td>Site CDN/hosting; edge Workers + R2/KV/D1 for Dev/Teams design</td>
              <td>Documented / infra in-repo</td>
            </tr>
            <tr>
              <td>FormSubmit</td>
              <td>Waitlist form relay to hello@clawql.com</td>
              <td>Configured on www waitlist</td>
            </tr>
            <tr>
              <td>PostHog</td>
              <td>Optional pageview analytics when explicitly enabled</td>
              <td>Opt-in only</td>
            </tr>
            <tr>
              <td>AWS</td>
              <td>EKS / IDP scaffolding per GTM + Pulumi</td>
              <td>
                <strong>Planned / scaffolding</strong> — GA region not published
              </td>
            </tr>
            <tr>
              <td>Transactional email</td>
              <td>Account / security notices</td>
              <td>
                <strong>Not configured</strong> for managed account/security notices (Resend exists only as an optional self-host invite-email adapter)
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <p>
        Full inventory and exclusions (BYOK models, customer tools):{' '}
        <a href="https://github.com/danielsmithdevelopment/ClawQL/blob/main/docs/legal/DRAFT-subprocessors.md">
          DRAFT-subprocessors.md
        </a>
        .
      </p>

      <h2>Transfers, retention, breach</h2>
      <ul>
        <li>Managed GA region(s): <strong>not published</strong>.</li>
        <li>Audit retention day count: <strong>not published</strong> — retention windows will be confirmed before they become contractual.</li>
        <li>Breach notification clock: <strong>not published</strong> — no public commitment until lawyer-approved Terms say otherwise.</li>
        <li>
          No SOC 2 Type II report and no FedRAMP authorization today. BAA is an Enterprise path — template{' '}
          <strong>available on request</strong>.
        </li>
      </ul>
      <p>
        Practical product narrative: <Link href={site.urls.dataHandling}>/data-handling</Link>. Full DPA draft:{' '}
        <a href="https://github.com/danielsmithdevelopment/ClawQL/blob/main/docs/legal/DRAFT-dpa.md">DRAFT-dpa.md</a>.
      </p>
    </DocumentCentered>
  )
}
