# DRAFT — Data Processing Agreement (managed ClawQL)

> **DRAFT — pending counsel.** Not legal advice. Not published as a binding DPA.  
> **Version:** draft-2026-12-14 · Pair with [`DRAFT-subprocessors.md`](./DRAFT-subprocessors.md) and the public privacy / data-handling pages.

## 1. Roles

| Role                           | Party    | Applies when                                                                                    |
| ------------------------------ | -------- | ----------------------------------------------------------------------------------------------- |
| **Controller** (or equivalent) | Customer | Customer determines purposes of Customer Personal Data in Managed Services                      |
| **Processor** (or equivalent)  | ClawQL   | ClawQL processes Customer Personal Data / Customer Content to provide Managed Services          |
| **Independent controller**     | ClawQL   | Marketing site waitlist, first-party analytics (with consent), and ClawQL’s own billing records |

Self-hosted deployments: ClawQL is generally **not** a processor of Customer Content (no phone-home by design).

## 2. Subject matter and duration

- **Subject:** Provision of Managed Services (MCP gateway, vault memory, optional IDP, console, billing).
- **Duration:** For the term of the Managed Services subscription plus limited backup / legal retention windows (**exact backup window TBD — counsel**; product copy currently says “life of the account + limited backup window” without a measured day count).

## 3. Nature and purpose of processing

Operate hosted MCP gateway and related managed features: authenticate humans (Supabase when configured), bill via Stripe, store vault/documents under tenant isolation model for the tier, emit WORM audit records, optional consented pageview analytics.

**Not purposes:** selling personal data; advertising; training models on Customer Content without explicit opt-in (no such program today).

## 4. Types of personal data and data subjects

As described on `/data-handling` and `/privacy-policy`, including:

- Account: name, email, company, billing email
- Auth identifiers via Supabase (when enabled)
- Payment metadata via Stripe (cards handled by Stripe)
- Vault credentials Customer stores; tool-call / document / memory content Customer or agents submit
- Audit trail metadata
- Waitlist fields via FormSubmit
- Optional analytics events (pseudonymous session id after consent)

Data subjects: Customer’s users, and individuals whose data appears in Customer Content.

## 5. Customer instructions

ClawQL processes Customer Personal Data only on documented Customer instructions: (a) use of the Managed Services, (b) configuration in product, (c) written instructions (e.g. deletion requests to hello@clawql.com), and (d) this DPA when executed.

## 6. Confidentiality and security

ClawQL will ensure persons authorized to process Customer Personal Data are bound to confidentiality and will implement technical and organizational measures appropriate to the risk. Product controls (non-exhaustive, shipped/designed):

- Vault encryption / key injection at gateway (product docs)
- Local hash-chained WORM **on by default**; remote Object Lock (or equivalent) **defaults on Cloud paid tiers and regulated profile when configured**; self-host remote Object Lock remains **opt-in**
- Paid-tier tenant key isolation narrative on `/security` and `/data-handling`
- Org erasure job: keys → org → Stripe → vault/home → Supabase (when configured)

Absolute security is not warranted.

## 7. Subprocessors

Customer authorizes engagement of subprocessors listed in [`DRAFT-subprocessors.md`](./DRAFT-subprocessors.md) **when those features are enabled**. ClawQL remains responsible for subprocessor performance as processor (**counsel to confirm liability wording**).

**AWS** remains **planned / scaffolding** (not a confirmed GA residency claim). **Resend** is the documented managed **team invite** transactional email subprocessor **when live send is enabled** (dry-run remains the default until operators turn it off); other account/security notice email is still **not configured** — see labels in the subprocessor draft.

## 8. International transfers

Managed hosting region(s) for GA are **not published**.

Repo-documented design (GTM / Pulumi — not a GA residency guarantee):

- Developer/Teams path: **Cloudflare** edge primitives (Workers, R2, KV, D1)
- IDP / shared tenancy path: **AWS** EKS scaffolding / playbook (planned)

EU residency is marketed as available on **Enterprise** — treat as **contractual / configuration commitment when sold**, not as a measured multi-region production fact in open repo evidence.

Transfer mechanisms (SCCs, UK IDTA, etc.): **TBD — counsel**.

## 9. Assistance with data subject rights

ClawQL will reasonably assist Customer with access, correction, deletion, portability, and restriction requests relating to Customer Personal Data in the Managed Services, via product controls and hello@clawql.com.

Public copy currently mentions a **5 business day** acknowledgment target for support-assisted deletion — labeled **pending Human confirmation** on product pages; **not** a DPA SLA until confirmed and measured.

## 10. Deletion and return

On termination or Customer request:

1. Disable encryption key access (product narrative)
2. Schedule key destruction / delete storage
3. Record steps in audit

Where remote write-once Object Lock (or equivalent) is configured, audit entries may be retained for a retention window even after deletion requests; key destruction is intended to make retained ciphertext unreadable. **Counsel must confirm adequacy vs applicable deletion rights before GA.** Retention day count: **unknown / not configured in product today**.

## 11. Audits and compliance evidence

ClawQL holds **no SOC 2 Type II report** and **no FedRAMP authorization** today. Audit rights, questionnaires, and penetration-test sharing: **TBD — counsel / enterprise Order Form**.

## 12. Breach notification

ClawQL will notify Customer without undue delay after becoming aware of a personal-data breach affecting Customer Personal Data. **Exact clock (e.g. 72 hours) TBD — counsel**; do not invent a contractual hour count here.

## 13. BAA / PHI

ClawQL can redact PHI before it reaches model providers without a BAA (product capability narrative). A **Business Associate Agreement** is an Enterprise sales path (**TBD — counsel template**), not an automatic outcome of using Managed Services.

## 14. Precedence

When executed, this DPA would control over conflicting privacy marketing copy for processing of Customer Personal Data. Until executed, public privacy / data-handling pages describe current product behavior only.
