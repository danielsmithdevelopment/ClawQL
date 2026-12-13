import Link from 'next/link'

import { DocumentCentered } from '@/components/sections/document-centered'
import { LegalDraftBanner } from '@/components/sections/legal-draft-banner'
import { pageMetadata } from '@/lib/seo'
import { site } from '@/lib/site'

export const metadata = {
  ...pageMetadata({
    title: 'Terms of Service (DRAFT)',
    description:
      'DRAFT Terms of Service for managed ClawQL — pending lawyer review; not binding; not legal advice.',
    path: '/legal/terms',
  }),
  robots: { index: false, follow: false },
}

export default function Page() {
  return (
    <DocumentCentered
      id="document"
      headline="Terms of Service"
      subheadline={<p>DRAFT · draft-2026-12-13 · managed ClawQL only</p>}
    >
      <LegalDraftBanner docPath="DRAFT-terms-of-service.md" />

      <h2>Scope</h2>
      <p>
        These draft Terms would cover managed ClawQL (marketing site, waitlist/signup, managed console, managed MCP /
        IDP hosting). Self-hosted ClawQL remains under Apache 2.0 and is designed not to phone home product telemetry.
      </p>

      <h2>Accounts and billing</h2>
      <ul>
        <li>
          Human auth may use <strong>Supabase Auth</strong> when configured; agents use API keys/capabilities, not session
          JWTs.
        </li>
        <li>
          Managed plans settle via <strong>Stripe</strong>. Public pricing advertises unlimited MCP executions —
          ClawQL prices hosting, storage, and plugin bundles, not per-call execution metering.
        </li>
        <li>
          Optional closed-loop platform credits are redeemable only for ClawQL services — not bank deposits, not FDIC
          insured. Managed hosting forces off cross-tenant P2P and agent compensation.
        </li>
        <li>
          No numerical uptime % or service-credit table is incorporated here. See{' '}
          <Link href={site.urls.legalSla}>service level draft</Link>.
        </li>
      </ul>

      <h2>Customer content</h2>
      <p>
        Customer Content remains yours. We process it to run Managed Services. We do not train models on your content
        without explicit opt-in (no such program today). BYOK model providers process prompts under their own terms.
      </p>

      <h2>Termination and deletion</h2>
      <p>
        Billing admins can start org erasure in the console (fresh sign-in + passkey). Support-assisted requests:{' '}
        <a href={site.urls.contactEmail}>hello@clawql.com</a>. Public “5 business days” acknowledgment copy is{' '}
        <strong>pending Human confirmation</strong> — not a contractual SLA. Write-once audit/billing may retain opaque
        references after erasure.
      </p>

      <h2>Disclaimers (placeholder)</h2>
      <p>
        Managed Services would be provided AS IS / AS AVAILABLE to the extent permitted by law. <code>/status</code> is
        informational. Liability caps, indemnity, and governing law are <strong>not published</strong> in this draft. Full draft:{' '}
        <a href="https://github.com/danielsmithdevelopment/ClawQL/blob/main/docs/legal/DRAFT-terms-of-service.md">
          DRAFT-terms-of-service.md
        </a>
        .
      </p>
    </DocumentCentered>
  )
}
