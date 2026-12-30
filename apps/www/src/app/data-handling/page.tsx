import Link from 'next/link'

import { DocumentCentered } from '@/components/sections/document-centered'
import { pageMetadata } from '@/lib/seo'
import { site } from '@/lib/site'

const GH = 'https://github.com/danielsmithdevelopment/ClawQL'
const SECURITY_MD = `${GH}/blob/main/SECURITY.md`
const SECURE_DEFAULTS = `${GH}/blob/main/docs/security/secure-defaults.md`

export const metadata = pageMetadata({
  title: 'How we handle your data',
  description:
    'What ClawQL sees, where it lives, how long we keep it, and how it is deleted — in plain language. Not a substitute for the privacy policy.',
  path: '/data-handling',
})

export default function Page() {
  return (
    <DocumentCentered
      id="document"
      headline="How we handle your data"
      subheadline={
        <p>
          What ClawQL sees, where it lives, how long we keep it, and how it&apos;s deleted, in plain language. The{' '}
          <Link href={site.urls.privacy}>privacy policy</Link> is the legal version; this page is the practical one.
        </p>
      }
    >
      <p className="text-sm text-mist-600 dark:text-mist-400">
        Not legal advice. Related: <Link href={site.urls.privacy}>/privacy-policy</Link>
        {' · '}
        <Link href={site.urls.security}>/security</Link>
        {' · '}
        <Link href={site.urls.governance}>/governance</Link>
        {' · '}
        <Link href={site.urls.cloud}>/cloud</Link>
        {' · '}
        <Link href={SECURE_DEFAULTS}>secure defaults</Link>
      </p>

      <h2>If you self-host</h2>
      <p>
        ClawQL running on your own infrastructure sends us nothing by default. There is no phone-home usage reporter.
        Default installs do not transmit the content of tool calls, documents, memory, or credentials to ClawQL. Any
        observability you enable points where you configure it. See the{' '}
        <Link href={site.urls.privacy}>privacy policy</Link> self-host section.
      </p>
      <p>
        Local hash-chained WORM is <strong>on by default</strong> (sqlite under <code>$CLAWQL_HOME/worm</code>). You own
        the trail. Remote durable copies (for example S3 Object Lock) are opt-in when you self-host.
      </p>

      <h2>If you use managed hosting</h2>
      <div className="overflow-x-auto">
        <table>
          <thead>
            <tr>
              <th>Data</th>
              <th>What it is</th>
              <th>Where it lives</th>
              <th>How long</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>
                <strong>Account</strong>
              </td>
              <td>Name, email, company, billing details (cards are handled by Stripe, never stored by us)</td>
              <td>
                GA region(s) not published. Marketing/docs on Cloudflare. Managed hosted design uses Cloudflare edge
                (Workers/R2/KV/D1). AWS EKS is IDP-tier scaffolding/planned — not confirmed as customer production
                residency today. EU residency for hosted deployments is planned, not configured in open evidence.
              </td>
              <td>Life of the account, plus what law requires</td>
            </tr>
            <tr>
              <td>
                <strong>Credentials</strong>
              </td>
              <td>API keys and tokens you add to the vault</td>
              <td>Encrypted in the vault; injected at the gateway</td>
              <td>Until you remove them or close the account</td>
            </tr>
            <tr>
              <td>
                <strong>Tool-call content</strong>
              </td>
              <td>Requests and responses passing through the gateway</td>
              <td>Processed in transit; redacted and projected before reaching agents</td>
              <td>Not stored beyond the audit record and caching you configure</td>
            </tr>
            <tr>
              <td>
                <strong>Memory and documents</strong>
              </td>
              <td>What you or your agents ingest, and documents processed on hosted plans</td>
              <td>
                Storage kept separate for your organization by access checks (logical isolation). It is not under an
                encryption key of your own today
              </td>
              <td>Until you delete them</td>
            </tr>
            <tr>
              <td>
                <strong>Audit trail</strong>
              </td>
              <td>A record of every decision, approval, and action</td>
              <td>
                Local hash-chained WORM on by default; remote durable copies default on Cloud paid tiers and the
                regulated profile when configured
              </td>
              <td>
                Retention window is not published as an SLA. Deleting your organization destroys the key for the names
                and details in kept entries. See Deletion.
              </td>
            </tr>
            <tr>
              <td>
                <strong>Telemetry</strong>
              </td>
              <td>Operational metrics and logs about your workloads</td>
              <td>Your tenant&apos;s storage on paid tiers; logical isolation on early-access tiers</td>
              <td>Tier-dependent; retention windows are published with each tier</td>
            </tr>
          </tbody>
        </table>
      </div>

      <h2>What we will never do</h2>
      <ul>
        <li>
          <strong>Train models on your data.</strong> We don&apos;t use your content, prompts, documents, or memory to
          train or fine-tune any model, ours or anyone else&apos;s. Any future program that uses data for training would
          require your explicit opt-in, and no such program exists today.
        </li>
        <li>
          <strong>Sell your data</strong> or use it for advertising.
        </li>
        <li>
          <strong>Hold your model-provider subscription credentials.</strong> Managed ClawQL uses API keys you bring.
        </li>
      </ul>

      <h2>Model providers</h2>
      <p>
        When an agent calls a model through ClawQL using your own API key, that provider processes the request under its
        own terms. If your requests include protected health information, each provider that receives it needs its own
        business associate agreement with you; ClawQL can redact protected health information before it reaches any
        provider without one. Hosted ClawQL uses the model keys you bring. Model calls that stay inside your own
        boundary are planned for hosted use.
      </p>

      <h2>Isolation</h2>
      <p>
        Early-access hosting uses shared infrastructure with logical isolation and does not accept regulated data.
        Access checks keep each organization&apos;s data separate. Your data is not stored under an encryption key of
        your own today. The names and details in audit entries are encrypted with a separate key for each organization.
        See <Link href={site.urls.security}>/security</Link> and <Link href={site.urls.cloud}>/cloud</Link>.
      </p>

      <h2>Deletion</h2>
      <p>
        When you delete your organization, we delete its storage and destroy the key that encrypts the names and details
        in its audit entries. Each step is recorded.
      </p>
      <p>
        Audit trails are designed to be write-once where remote Object Lock (or equivalent) is configured, which can
        mean entries are retained for a set period even after you ask for deletion. Destroying the key makes the names
        and details in those entries unreadable. The record that an action took place, and the integrity of the audit
        chain, are kept. This approach will be reviewed against applicable deletion rights before it becomes a
        contractual commitment.
      </p>

      <h2>Where your data lives</h2>
      <p>
        Managed GA region(s) are <strong>not published</strong>. Repo-documented design: Cloudflare for the public sites
        and hosted edge path (Workers + R2/KV/D1); AWS EKS scaffolding for IDP/shared tenancy (GTM/Pulumi) — planned,
        not a confirmed customer residency claim today. EU residency for hosted deployments is planned, not configured
        in open evidence. Self-hosting and bring-your-own-cloud keep data in infrastructure you control. ClawQL holds no
        FedRAMP authorization today.
      </p>

      <h2>Service providers</h2>
      <p className="text-sm text-mist-600 dark:text-mist-400">
        Derived from shipped deps / documented managed surfaces only. We do not invent vendors. Enterprise DPA available
        on request.
      </p>
      <div className="overflow-x-auto">
        <table>
          <thead>
            <tr>
              <th>Provider</th>
              <th>Purpose</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>Stripe</td>
              <td>Payments for managed plans</td>
            </tr>
            <tr>
              <td>Supabase</td>
              <td>Human Auth for managed signup/login when configured (`clawql-supabase`)</td>
            </tr>
            <tr>
              <td>Cloudflare</td>
              <td>Site hosting/CDN; edge Workers + R2/KV/D1 for hosted managed design</td>
            </tr>
            <tr>
              <td>AWS</td>
              <td>
                IDP-tier / EKS scaffolding (Pulumi + GTM) — <strong>planned</strong>; GA region not published
              </td>
            </tr>
            <tr>
              <td>FormSubmit</td>
              <td>Waitlist and newsletter form submissions to hello@clawql.com</td>
            </tr>
            <tr>
              <td>PostHog (optional)</td>
              <td>
                Product/docs pageviews only when analytics is explicitly enabled — pseudonymous session id after
                consent; not a third-party ad cookie; not “anonymous”
              </td>
            </tr>
            <tr>
              <td>Transactional email</td>
              <td>
                <strong>Resend</strong> sends managed <strong>team invite</strong> email when live delivery is enabled
                (dry-run by default; invitee email + accept link). Account/security notices beyond team invites remain{' '}
                <strong>not configured</strong> (no published delivery SLA). Credits money-request invite email stays an
                optional self-host adapter.
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <h2>Questions and requests</h2>
      <p>
        Email <a href={site.urls.contactEmail}>hello@clawql.com</a> to access, correct, export, or delete your data.
        Security reports: same address with a clear security subject (see <Link href={SECURITY_MD}>SECURITY.md</Link>).
      </p>

      <h2>How export works</h2>
      <p>
        <strong>Self-serve (managed console):</strong> Any organization admin can use Settings → Data &amp; privacy →
        Export org data. Any member can use Export my data on the same page to export their own private items and the
        shared items they can read. Starting and downloading an export both require a sign-in within the last 5 minutes.
        The organization export is a zip of an approved list of data, including notes, chat threads, documents,
        settings, connection and API key details, and the console audit log view. It leaves out stored secrets, database
        files, agent workspaces, terminal sessions, and other members&apos; private notes, chat threads, and documents.
        Chat threads can still contain output from commands an agent ran, and the audit log view can still mention
        private items, including who acted on them and when. API key details cover each key&apos;s ID, name, prefix,
        role, scopes, and dates, and the related user, organization, and team IDs — never the key itself, its hash, or
        its salt. A damaged settings, connection, or API key file, and a chat thread that cannot be decrypted, are left
        out and listed in the export report. Path resolution uses the same org-id sanitization and containment checks as
        deletion. Support-assisted export remains available by emailing{' '}
        <a href={site.urls.contactEmail}>hello@clawql.com</a>.
      </p>

      <h2>How deletion works</h2>
      <p>
        <strong>Self-serve (managed console):</strong> Billing admins use Settings → Advanced → Delete organization. The
        server requires a recent sign-in and a verified passkey assertion (client-side “PIN verified” flags are not
        trusted). Erasure runs as a resumable job for that org only: all org API keys → org record → that org’s Stripe
        customer → wipe of the org home folder (including memory.db) and org-scoped agent/network registries. Other
        memberships and the admin’s login stay. Write-once audit and billing history may keep opaque job references
        after erasure. Audit shows <em>Deletion requested</em> until the job completes; a certificate is issued only on
        success.
      </p>
      <p>
        <strong>Support-assisted:</strong> Email <a href={site.urls.contactEmail}>hello@clawql.com</a> with subject
        “Account deletion request.” We acknowledge verified requests and share next steps. A{' '}
        <strong>5 business days</strong> acknowledgment target remains <strong>pending Human confirmation</strong> —
        aspirational only, not measured, and not a contractual SLA. Self-hosted deployments delete data on your
        infrastructure — ClawQL does not hold a copy by default.
      </p>
    </DocumentCentered>
  )
}
