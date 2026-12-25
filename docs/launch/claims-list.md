# Launch claims list

**Status:** Inventory of current public copy. Do not publish this file. Website pages stay unchanged until T41b. Unproven claims stay listed here and are removed in the later T37 page pass.

Scan date: 2026-12-23, `main` at `1e6c3716`.

Statuses:

- **proven** — a test or the implementing code backs the claim.
- **accurate-limit** — the page states a limit or a negative (for example no FedRAMP). Keep.
- **unproven-hold** — the claim has no matching test or measurement. Hold for the later page pass. Do not treat it as launch copy.
- **not-published** — the honest current wording is that the value is not published.

A statement of a limit or a negative stays **accurate-limit** or **not-published**. Keep those claims. Do not rewrite them into stronger claims, and do not remove them. `scripts/launch-claims-limits.test.mjs` fails if a later page pass removes or upgrades one of those statements.

A positive claim's Proof cell must name a test or the implementing code that actually supports that claim. The surface that states the claim is not proof of itself. A claims ledger, a legal draft, a release note, a checker script, a mirrored docs page, or a nearby marketing page is not proof. A test that does not assert the claim, including a test that asserts only part of the claim, is not proof. A data or source file that only stores related text is not proof unless it supports the full claim. When no such test or code exists, Status is **unproven-hold** and Proof is **not proven**.

Security claims C1–C21 live in [`docs/security/claims-ledger.md`](../security/claims-ledger.md). That ledger is an index, not proof.

## Surfaces covered

Every website `page.tsx`, the root README, and getting-started docs are listed. A page with no extra claim still appears so the checker can see it was inventoried.

| Surface                                                                   | Inventory note                     |
| ------------------------------------------------------------------------- | ---------------------------------- |
| `README.md`                                                               | Root product claims                |
| `apps/www/src/app/page.tsx`                                               | Home                               |
| `apps/www/src/app/about/page.tsx`                                         | About                              |
| `apps/www/src/app/agents/page.tsx`                                        | Agents                             |
| `apps/www/src/app/audit/page.tsx`                                         | Audit                              |
| `apps/www/src/app/auth/page.tsx`                                          | Auth                               |
| `apps/www/src/app/benchmarks/page.tsx`                                    | Benchmarks; video placeholder      |
| `apps/www/src/app/cloud/page.tsx`                                         | Cloud                              |
| `apps/www/src/app/contact/page.tsx`                                       | Contact; no dedicated support page |
| `apps/www/src/app/data-handling/page.tsx`                                 | Data handling                      |
| `apps/www/src/app/demo/cost-plus-drugs/page.tsx`                          | Demo                               |
| `apps/www/src/app/durability/page.tsx`                                    | Durability                         |
| `apps/www/src/app/enterprise/page.tsx`                                    | Enterprise                         |
| `apps/www/src/app/enterprise/gtm/page.tsx`                                | Enterprise GTM                     |
| `apps/www/src/app/governance/page.tsx`                                    | Governance                         |
| `apps/www/src/app/idp/page.tsx`                                           | IDP                                |
| `apps/www/src/app/idp/gtm/page.tsx`                                       | IDP GTM                            |
| `apps/www/src/app/industries/page.tsx`                                    | Industries index                   |
| `apps/www/src/app/industries/education/page.tsx`                          | Education                          |
| `apps/www/src/app/industries/government/page.tsx`                         | Government                         |
| `apps/www/src/app/industries/healthcare/page.tsx`                         | Healthcare                         |
| `apps/www/src/app/industries/insurance/page.tsx`                          | Insurance                          |
| `apps/www/src/app/industries/legal/page.tsx`                              | Legal industry                     |
| `apps/www/src/app/industries/lending/page.tsx`                            | Lending                            |
| `apps/www/src/app/industries/real-estate/page.tsx`                        | Real estate                        |
| `apps/www/src/app/industries/surveillance/page.tsx`                       | Surveillance                       |
| `apps/www/src/app/inference/page.tsx`                                     | Inference                          |
| `apps/www/src/app/inference/gtm/page.tsx`                                 | Inference GTM                      |
| `apps/www/src/app/integrations/page.tsx`                                  | Integrations                       |
| `apps/www/src/app/ontology/page.tsx`                                      | Ontology                           |
| `apps/www/src/app/pricing/page.tsx`                                       | Pricing and SLA wording            |
| `apps/www/src/app/privacy/page.tsx`                                       | Privacy alias                      |
| `apps/www/src/app/privacy-policy/page.tsx`                                | Privacy policy                     |
| `apps/www/src/app/security/page.tsx`                                      | Security                           |
| `apps/www/src/app/signup/page.tsx`                                        | Sign-up                            |
| `apps/www/src/app/signup/thanks/page.tsx`                                 | Sign-up thanks                     |
| `apps/www/src/app/status/page.tsx`                                        | Status probe                       |
| `apps/www/src/app/streams/page.tsx`                                       | Streams                            |
| `apps/www/src/app/404/page.tsx`                                           | Not found                          |
| `docs/getting-started/agent-setup-prompt.md`                              | Getting started                    |
| `docs/getting-started/agent-setup.md`                                     | Getting started                    |
| `docs/getting-started/clawql-init-walkthrough-spec.md`                    | Getting started                    |
| `docs/getting-started/clawql-release-mvp.md`                              | Getting started                    |
| `docs/getting-started/cloud-agent-e2e-r2-memory.md`                       | Getting started                    |
| `docs/getting-started/cloud.md`                                           | Getting started                    |
| `docs/getting-started/custom-sources.md`                                  | Getting started                    |
| `docs/getting-started/getting-started-for-teams.md`                       | Getting started                    |
| `docs/getting-started/immutable-releases.md`                              | Getting started                    |
| `docs/getting-started/inference.md`                                       | Getting started                    |
| `docs/getting-started/local-inference.md`                                 | Getting started                    |
| `docs/getting-started/local-provider-vault.md`                            | Getting started                    |
| `docs/getting-started/migrate-to-8.0.md`                                  | Getting started                    |
| `docs/getting-started/ontologiql-runner.md`                               | Getting started                    |
| `docs/getting-started/team-vault-sync.md`                                 | Getting started                    |
| `apps/docs-astro/src/content/docs/getting-started/cloud.mdx`              | Published getting started          |
| `apps/docs-astro/src/content/docs/getting-started/custom-sources.mdx`     | Published getting started          |
| `apps/docs-astro/src/content/docs/getting-started/for-teams.mdx`          | Published getting started          |
| `apps/docs-astro/src/content/docs/getting-started/immutable-releases.mdx` | Published getting started          |
| `apps/docs-astro/src/content/docs/getting-started/inference.mdx`          | Published getting started          |
| `apps/docs-astro/src/content/docs/getting-started/local-inference.mdx`    | Published getting started          |
| `apps/docs-astro/src/content/docs/getting-started/migrate-to-8.0.mdx`     | Published getting started          |
| `apps/docs-astro/src/content/docs/getting-started/ontologiql-runner.mdx`  | Published getting started          |

## Uptime

No public page, getting-started doc, README, legal draft, or launch draft publishes an uptime percentage. The pricing page stays **None published** or **Order Form only**.

| ID  | Surface                                | Claim                                                                  | Status         | Proof                                                      | Later                                                                                                    |
| --- | -------------------------------------- | ---------------------------------------------------------------------- | -------------- | ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| U1  | `apps/www/src/app/pricing/page.tsx`    | SLA is None published; availability terms, if any, are Order Form only | not-published  | `scripts/launch-claims-limits.test.mjs`                    | Keep. Publish no percentage                                                                              |
| U2  | `docs/legal/DRAFT-service-level.md`    | No numerical Monthly Uptime Percentage is committed                    | not-published  | `scripts/launch-claims-limits.test.mjs`                    | Keep in the draft. Do not publish until Daniel turns legal pages on                                      |
| U3  | `docs/legal/DRAFT-terms-of-service.md` | Terms incorporate no uptime percentage                                 | not-published  | `scripts/launch-claims-limits.test.mjs`                    | Keep                                                                                                     |
| U4  | `apps/www/src/app/status/page.tsx`     | Status page is a live probe, not an SLA calculator                     | accurate-limit | `apps/www/src/components/elements/status-probe-client.tsx` | Keep                                                                                                     |
| U5  | `apps/www/src/lib/pricing.ts`          | Email support (72 hr / 48 hr / 24 hr)                                  | unproven-hold  | not proven                                                 | Hold. No measured support clock. Daniel confirms response time (Part E 12) before any support page ships |

## README and home

| ID  | Surface                           | Claim                                                                        | Status         | Proof                                            | Later                                                                             |
| --- | --------------------------------- | ---------------------------------------------------------------------------- | -------------- | ------------------------------------------------ | --------------------------------------------------------------------------------- |
| R1  | `README.md`                       | Hash-chained WORM audit; local trail on by default                           | unproven-hold  | not proven                                       | Hold; cite C1                                                                     |
| R2  | `README.md`                       | Remote durable copies default on Cloud paid tiers and the regulated profile  | unproven-hold  | not proven                                       | Hold; cite C2 limits                                                              |
| R3  | `README.md`                       | Self-hosted ClawQL is designed to send no product telemetry                  | proven         | `scripts/security/no-telemetry-wire.e2e.test.ts` | Keep; cite C15 wording                                                            |
| R4  | `README.md`                       | Optional hardware attestation (clawql-tee)                                   | accurate-limit | `scripts/launch-claims-limits.test.mjs`          | Keep optional; C16 is untested on real hardware                                   |
| R5  | `README.md`                       | A person confirms scope before destructive or high-risk writes               | unproven-hold  | not proven                                       | Hold; cite C3                                                                     |
| R6  | `README.md`                       | Untrusted content stays labeled                                              | proven         | `scripts/security/taint-policy-wire.e2e.test.ts` | Keep; cite C18                                                                    |
| R7  | `README.md`                       | Agents cannot rewrite those rules                                            | proven         | `scripts/security/taint-policy-wire.e2e.test.ts` | Keep; cite C19                                                                    |
| R8  | `README.md`                       | audit is the agent's view over WORM; clear empties only that view            | unproven-hold  | not proven                                       | Hold                                                                              |
| R9  | `README.md`                       | Panguard fail-closed enforcement is opt-in                                   | unproven-hold  | not proven                                       | Hold                                                                              |
| R10 | `apps/www/src/app/page.tsx`       | WORM audit trail on every action                                             | unproven-hold  | not proven                                       | Hold with C1 limit: every action through the gateway                              |
| R11 | `apps/www/src/lib/site.ts`        | Optional hardware attestation; software-simulated today                      | accurate-limit | `scripts/launch-claims-limits.test.mjs`          | Keep                                                                              |
| R12 | `apps/www/src/app/about/page.tsx` | Regional Hubs, Dedicated Virtual Gateways, and Edge swarm as current product | unproven-hold  | not proven                                       | Hold for the later page pass. Cloud page still labels dedicated isolation planned |

## Data, privacy, Cloud, certifications

| ID  | Surface                                    | Claim                                                                                                 | Status         | Proof                                                       | Later                                                                                        |
| --- | ------------------------------------------ | ----------------------------------------------------------------------------------------------------- | -------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| D1  | `apps/www/src/app/data-handling/page.tsx`  | Self-host sends nothing by default; no phone-home usage reporter                                      | proven         | `scripts/security/no-telemetry-wire.e2e.test.ts`            | Keep                                                                                         |
| D2  | `apps/www/src/app/data-handling/page.tsx`  | Managed GA region(s) are not published                                                                | not-published  | `scripts/launch-claims-limits.test.mjs`                     | Keep. Fill only after Daniel confirms the production region                                  |
| D3  | `apps/www/src/app/data-handling/page.tsx`  | Audit retention window is not published as an SLA                                                     | not-published  | `scripts/launch-claims-limits.test.mjs`                     | Keep. Fill only after Daniel confirms retention                                              |
| D4  | `apps/www/src/app/data-handling/page.tsx`  | Cards are handled by Stripe, never stored by us                                                       | unproven-hold  | not proven                                                  | Hold                                                                                         |
| D5  | `apps/www/src/app/data-handling/page.tsx`  | We do not train models on customer content                                                            | accurate-limit | `scripts/launch-claims-limits.test.mjs`                     | Keep unless a future opt-in program exists                                                   |
| D6  | `apps/www/src/app/data-handling/page.tsx`  | Credentials encrypted in the vault; never shown to the agent                                          | unproven-hold  | not proven                                                  | Hold; cite C17                                                                               |
| D7  | `apps/www/src/app/data-handling/page.tsx`  | Paid tiers store data under the tenant key                                                            | unproven-hold  | not proven                                                  | Hold; no single repo-wide proof for every paid path. Match T29/T30 evidence before restating |
| D8  | `apps/www/src/app/data-handling/page.tsx`  | Resend sends managed team invite email when live delivery is enabled; dry-run by default              | proven         | `packages/clawql-payments/src/credits/team-invite-email.ts` | Keep; production email provider still pending Daniel                                         |
| D9  | `apps/www/src/app/data-handling/page.tsx`  | 5 business days acknowledgment target is pending Human confirmation                                   | unproven-hold  | not proven                                                  | Hold; do not turn into an SLA                                                                |
| D10 | `apps/www/src/app/privacy-policy/page.tsx` | Self-hosted product is designed for no product telemetry                                              | proven         | `scripts/security/no-telemetry-wire.e2e.test.ts`            | Keep                                                                                         |
| D11 | `apps/www/src/app/privacy-policy/page.tsx` | Waitlist retention until delete or 24 months after last contact                                       | unproven-hold  | not proven                                                  | Hold until Daniel confirms retention. No retention job measurement in this pass              |
| D12 | `apps/www/src/app/privacy-policy/page.tsx` | Pageview aggregates retained up to 13 months                                                          | unproven-hold  | not proven                                                  | Hold until Daniel confirms retention                                                         |
| D13 | `apps/www/src/app/privacy-policy/page.tsx` | No third-party marketing pixels by default; analytics only after consent; ids are pseudonymous        | unproven-hold  | not proven                                                  | Hold; later quality pass checks trackers against this page                                   |
| D14 | `apps/www/src/app/cloud/page.tsx`          | Dedicated / BYOC / hardware TEE isolation is planned; no FedRAMP; no production multi-tenant GA claim | accurate-limit | `scripts/launch-claims-limits.test.mjs`                     | Keep                                                                                         |
| D15 | `apps/www/src/app/cloud/page.tsx`          | Bring your own model keys                                                                             | unproven-hold  | not proven                                                  | Hold; launch still uses customer keys                                                        |
| D16 | `apps/www/src/app/enterprise/page.tsx`     | No FedRAMP authorization today; no SOC 2 Type II report today                                         | accurate-limit | `scripts/launch-claims-limits.test.mjs`                     | Keep; cite C21                                                                               |
| D17 | `apps/www/src/app/governance/page.tsx`     | No FedRAMP or SOC 2 Type II report today                                                              | accurate-limit | `scripts/launch-claims-limits.test.mjs`                     | Keep                                                                                         |
| D18 | `apps/www/src/app/security/page.tsx`       | Defense-in-depth controls as listed on the security landing                                           | unproven-hold  | not proven                                                  | Hold; later page pass re-checks each security sentence                                       |
| D19 | `apps/www/src/app/inference/page.tsx`      | No FedRAMP authorization                                                                              | accurate-limit | `scripts/launch-claims-limits.test.mjs`                     | Keep; cite C21                                                                               |

## Pricing, support, benchmarks, industries

| ID  | Surface                                             | Claim                                                                                       | Status         | Proof                                                               | Later                                                                   |
| --- | --------------------------------------------------- | ------------------------------------------------------------------------------------------- | -------------- | ------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| P1  | `apps/www/src/app/pricing/page.tsx`                 | Hosted tiers include unlimited MCP executions                                               | unproven-hold  | not proven                                                          | Hold as a pricing rule, not an availability SLA                         |
| P2  | `apps/www/src/app/contact/page.tsx`                 | Contact is email-first at hello@clawql.com                                                  | unproven-hold  | not proven                                                          | Hold. Support page waits for Daniel's contact and T41b                  |
| P3  | `apps/www/src/app/benchmarks/page.tsx`              | Benchmarks page exists; walkthrough video is a placeholder                                  | accurate-limit | `scripts/launch-claims-limits.test.mjs`                             | Keep. After T41b, remove the placeholder unless Daniel supplies a video |
| P4  | `apps/www/src/lib/gateway-benchmarks.ts`            | BENCHMARK_VIDEO_SRC is null                                                                 | unproven-hold  | not proven                                                          | Hold unpublished                                                        |
| P5  | `apps/www/src/app/durability/page.tsx`              | Crash durability figures cite lab boards                                                    | unproven-hold  | not proven                                                          | Hold. Later pass: quarantined boards stay off current claims            |
| P6  | `apps/www/src/app/industries/healthcare/page.tsx`   | PHI never enters vault notes without Stirling redaction                                     | unproven-hold  | not proven                                                          | Hold                                                                    |
| P7  | `apps/www/src/app/industries/surveillance/page.tsx` | Footage independently authenticated under FRE 901; chain of custody survives court scrutiny | unproven-hold  | not proven                                                          | Hold                                                                    |
| P8  | `apps/www/src/app/industries/government/page.tsx`   | Arweave permanence today anchors release artifacts; program-outcome roots are planned       | accurate-limit | `scripts/launch-claims-limits.test.mjs`                             | Keep; cite C20                                                          |
| P9  | `apps/www/src/app/industries/insurance/page.tsx`    | 32-module security curriculum for SOC 2 evidence collection                                 | accurate-limit | `scripts/launch-claims-limits.test.mjs`                             | Keep only as evidence collection, not a SOC 2 report                    |
| P10 | `apps/www/src/app/agents/page.tsx`                  | Unsigned images never run; GPU confidential computing never exposes weights                 | unproven-hold  | not proven                                                          | Hold the GPU sentence; keep C11 with its limits                         |
| P11 | `apps/www/src/app/signup/page.tsx`                  | Sign-up is early access / waitlist unless self-serve checkout is configured                 | unproven-hold  | not proven                                                          | Hold until T34                                                          |
| P12 | `apps/www/src/app/audit/page.tsx`                   | Audit narrative page                                                                        | unproven-hold  | not proven                                                          | Hold; later pass maps sentences to C1                                   |
| P13 | `apps/www/src/app/auth/page.tsx`                    | Auth narrative page                                                                         | unproven-hold  | not proven                                                          | Hold; later pass maps sentences to C6/C13                               |
| P14 | `apps/www/src/app/idp/page.tsx`                     | IDP (intelligent document processing) landing                                               | unproven-hold  | not proven                                                          | Hold IDP meaning                                                        |
| P15 | `apps/www/src/app/demo/cost-plus-drugs/page.tsx`    | Demo is labeled mock                                                                        | accurate-limit | `apps/www/src/components/sections/cost-plus-drugs-demo-landing.tsx` | Keep mock labels                                                        |

## Getting-started docs

| ID  | Surface                                                      | Claim                                                                        | Status         | Proof                                                             | Later                                                  |
| --- | ------------------------------------------------------------ | ---------------------------------------------------------------------------- | -------------- | ----------------------------------------------------------------- | ------------------------------------------------------ |
| G1  | `docs/getting-started/cloud.md`                              | Cloud path uses cloud.clawql.com; page does not claim every hostname is live | accurate-limit | `scripts/launch-claims-limits.test.mjs`                           | Keep. After T41, addresses become ontologiql.com hosts |
| G2  | `docs/getting-started/cloud.md`                              | ClawQL is not an identity provider; agents use API keys                      | unproven-hold  | not proven                                                        | Hold; spell identity provider                          |
| G3  | `apps/docs-astro/src/content/docs/getting-started/cloud.mdx` | Same Cloud getting-started claims as the docs source                         | unproven-hold  | not proven                                                        | Hold; keep in sync with docs/ sources                  |
| G4  | `docs/getting-started/custom-sources.md`                     | sources_approve is not an MCP tool; the proposing agent cannot approve       | unproven-hold  | not proven                                                        | Hold                                                   |
| G5  | `docs/getting-started/migrate-to-8.0.md`                     | Catalog empty by default in 8.0                                              | proven         | `packages/clawql-api/src/config/providers-composition.test.ts`    | Keep                                                   |
| G6  | `docs/getting-started/local-inference.md`                    | Hosted console never invents a GPU model                                     | proven         | `apps/dashboard/src/lib/managed/live/local-inference-hardware.ts` | Keep                                                   |

## Launch features (not claimed as available)

These Stage 1, 2, and 3 capabilities are **not** described as available on the current website. Drafts in this folder keep that rule.

| ID  | Surface                            | Claim                                                                                                     | Status        | Proof                                   | Later                                                |
| --- | ---------------------------------- | --------------------------------------------------------------------------------------------------------- | ------------- | --------------------------------------- | ---------------------------------------------------- |
| L1  | `docs/launch/stage-pages-draft.md` | Agent Chat, runner, phone, documents, visibility, and data policy are launch work still landing           | not-published | `scripts/launch-claims-limits.test.mjs` | Keep. Publish pages only after the features and T41b |
| L2  | `docs/launch/stage-pages-draft.md` | Stage 2 local models, Headscale, Tailscale, custom MCP servers, tool groups, and Google are not available | not-published | `scripts/launch-claims-limits.test.mjs` | Keep. Add pages when Stage 2 ships                   |
| L3  | `docs/launch/stage-pages-draft.md` | Stage 3 sharing a computer and Ontologiql Local are not available                                         | not-published | `scripts/launch-claims-limits.test.mjs` | Keep. Add pages when Stage 3 ships                   |
