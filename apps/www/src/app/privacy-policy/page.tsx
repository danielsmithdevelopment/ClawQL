import Link from 'next/link'

import { AnalyticsConsentControl } from '@/components/analytics/AnalyticsConsentControl'
import { DocumentCentered } from '@/components/sections/document-centered'
import { pageMetadata } from '@/lib/seo'
import { site } from '@/lib/site'

export const metadata = pageMetadata({
  title: 'Privacy Policy',
  description:
    'How Ontologiql collects, uses, and protects information on the marketing site, waitlist, and managed Cloud — and what self-hosted Ontologiql does not collect.',
  path: '/privacy-policy',
})

export default function Page() {
  return (
    <>
      <DocumentCentered id="document" headline="Privacy Policy" subheadline={<p>Last updated on December 13, 2026.</p>}>
        <p>
          Ontologiql (&quot;<strong>we</strong>,&quot; &quot;<strong>us</strong>,&quot; or &quot;<strong>our</strong>&quot;)
          respects your privacy. This policy describes how we collect, use, and protect information when you use the
          Ontologiql marketing site, docs site, waitlists, contact forms, or managed Cloud hosting (collectively, the &quot;
          <strong>Services</strong>&quot;).
        </p>

        <h2>Self-hosted Ontologiql (designed for no product telemetry)</h2>
        <p>
          When you run Ontologiql yourself (npm, Docker, Helm), the gateway is designed not to phone home. We do not
          intentionally collect usage telemetry, crash reports, or vault contents from self-hosted deployments.
          Operators control their own logs, WORM trails, and observability exporters.
        </p>

        <h2>Data categories</h2>
        <table>
          <thead>
            <tr>
              <th>Category</th>
              <th>Purpose</th>
              <th>Lawful basis (EEA/UK)</th>
              <th>Retention</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>Waitlist / contact (name, email, company)</td>
              <td>Respond to early-access and sales requests</td>
              <td>Consent / legitimate interest (respond to inquiries)</td>
              <td>Until you ask us to delete, or 24 months after last contact</td>
            </tr>
            <tr>
              <td>Marketing/docs pageviews (path, referrer, hostname, optional pseudonymous session ID)</td>
              <td>Understand which public pages are used</td>
              <td>Consent only (see control below)</td>
              <td>Aggregates retained up to 13 months; raw events shorter</td>
            </tr>
            <tr>
              <td>Managed Cloud account config (API tokens you supply, vault paths, billing email)</td>
              <td>Operate your hosted MCP gateway</td>
              <td>Contract</td>
              <td>For the life of the account + limited backup window</td>
            </tr>
            <tr>
              <td>Payment metadata via Stripe</td>
              <td>Bill managed plans</td>
              <td>Contract / legal obligation</td>
              <td>Per Stripe and tax requirements</td>
            </tr>
          </tbody>
        </table>

        <h2>Pageview analytics and consent</h2>
        <p>
          If analytics is enabled on the marketing or docs site, we only send pageviews after you allow them. Events
          include path, referrer, and hostname, plus a <strong>pseudonymous</strong> session ID stored in{' '}
          <code>localStorage</code> — never described as anonymous. No third-party marketing pixels ship with the site
          by default.
        </p>
        <AnalyticsConsentControl />

        <h2>Subprocessors</h2>
        <p className="text-sm text-mist-600 dark:text-mist-400">
          List is repo-derived — we only list vendors we ship or document. Enterprise DPA available on request.
        </p>
        <ul>
          <li>
            <strong>Cloudflare</strong> — site hosting / CDN for ontologiql.com and docs.ontologiql.com; hosted edge design
            (Workers, R2, KV, D1)
          </li>
          <li>
            <strong>Stripe</strong> — managed-plan payments
          </li>
          <li>
            <strong>Supabase</strong> — human Auth for managed signup/login when configured
          </li>
          <li>
            <strong>FormSubmit</strong> — waitlist / contact form delivery when configured
          </li>
          <li>
            <strong>PostHog</strong> — optional product analytics only when explicitly enabled for a managed surface;
            not used for self-hosted gateways; session ids are pseudonymous (never “anonymous”)
          </li>
          <li>
            <strong>AWS</strong> — IDP-tier / EKS scaffolding (planned); managed GA region not published
          </li>
          <li>
            <strong>Resend</strong> — managed team invite email when live send is enabled (invitee address + accept
            link; dry-run by default). Other account/security notices are not configured; no published delivery SLA.
            Credits money-request invite email remains an optional self-host adapter
          </li>
        </ul>

        <h2>Managed accounts and API data</h2>
        <p>
          When you use a managed Ontologiql account, API tokens and vault content you configure remain yours. We process
          this data only to provide the hosted MCP service. We do not sell your personal information or use your API
          credentials for purposes unrelated to operating your account.
        </p>

        <h2>Payments on managed hosting</h2>
        <p>
          Managed Ontologiql plans are billed through <strong>Stripe</strong> (and related payment processors). Ontologiql is
          not a bank and does not offer FDIC-insured balances. Optional prepaid credits on managed plans are{' '}
          <strong>closed-loop platform credits</strong> redeemable only for Ontologiql services.
        </p>

        <h2>Your rights (EEA/UK and similar)</h2>
        <p>
          Depending on your location, you may have rights to access, correct, delete, restrict, or port personal
          information, and to withdraw consent. On managed Cloud, any organization admin can export the
          organization&apos;s data from the console (Settings → Data &amp; privacy → Export org data) after a fresh
          sign-in, and any member can export their own data there (Export my data). An organization export is a zip of
          an approved list of data, not a copy of everything we store. It leaves out stored secrets, database files,
          agent workspaces, terminal sessions, and other members&apos; private notes, chat threads, and documents. It
          includes the console audit log view, which can still mention private items, including who acted on them and
          when. API key details cover each key&apos;s ID, name, prefix, role, scopes, and dates, and the related user,
          organization, and team IDs — never the key itself, its hash, or its salt. You can also contact{' '}
          <a href={site.urls.contactEmail}>hello@ontologiql.com</a> to exercise those rights.
        </p>

        <h2>Deletion requests</h2>
        <p>
          Managed Cloud billing admins can start organization erasure in the console (Settings → Advanced) after a fresh
          sign-in and a passkey assertion. That flow deletes only the active organization: every API key in the org, the
          org record and its Stripe customer, the org’s home folder (including memory.db), and org-scoped agent/network
          registry folders. It does not delete other orgs the admin belongs to, and it does not delete the admin’s login
          identity. Write-once audit and billing records may retain opaque job references and historical event metadata
          after erasure; they are not replayable product data. A completion certificate is issued only when every step
          finishes successfully.
        </p>
        <p>
          You can also email <a href={site.urls.contactEmail}>hello@ontologiql.com</a> with subject{' '}
          <strong>Account deletion request</strong> for support-assisted deletion. We acknowledge verified deletion
          requests and share next steps (full erasure timing depends on verification and system steps). A{' '}
          <strong>5 business days</strong> acknowledgment target remains{' '}
          <strong>pending Human confirmation</strong> — aspirational only, not measured, and not a contractual SLA.
        </p>

        <h2>Security</h2>
        <p>
          We implement reasonable administrative and technical safeguards. No method of transmission over the internet
          is completely secure; we cannot guarantee absolute security.
        </p>

        <h2>Contact</h2>
        <p>
          <strong>Ontologiql</strong>
          <br />
          Email: <a href={site.urls.contactEmail}>hello@ontologiql.com</a> ·{' '}
          <Link href={site.urls.contact}>Contact page</Link>
        </p>
      </DocumentCentered>
    </>
  )
}
