# DRAFT — Data Processing Agreement (managed Ontologiql)

> **DRAFT — pending lawyer review.** Not legal advice. Not published as a binding DPA. **Not approved.**  
> **Version:** draft-2026-12-23 · Pair with [`DRAFT-subprocessors.md`](./DRAFT-subprocessors.md) and the public privacy / data-handling pages.  
> **Company:** Pragmatic Vectors LLC. **Product:** Ontologiql, built on ClawQL.

## 1. Roles

| Role                           | Party                 | Applies when                                                                                |
| ------------------------------ | --------------------- | ------------------------------------------------------------------------------------------- |
| **Controller** (or equivalent) | Customer              | Customer determines purposes of Customer Personal Data in Managed Services                  |
| **Processor** (or equivalent)  | Pragmatic Vectors LLC | We process Customer Personal Data / Customer Content to provide Managed Ontologiql Services |
| **Independent controller**     | Pragmatic Vectors LLC | Marketing site waitlist, first-party analytics (with consent), and our own billing records  |

Self-hosted deployments: we are generally **not** a processor of Customer Content (no phone-home by design).

## 2. Subject matter and duration

- **Subject:** Provision of Managed Services (gateway, vault memory, documents, console, billing; Stage 1 also includes Agent Chat, customer model keys, and runners on the customer's computer as those features ship).
- **Duration:** For the term of the Managed Services subscription plus limited backup / legal retention windows (**exact backup window unknown — pending Daniel and lawyer**; product copy currently says “life of the account + limited backup window” without a measured day count).

## 3. Nature and purpose of processing

Operate hosted services: authenticate humans (Supabase when configured), bill via Stripe, store vault/documents under the tenant isolation model for the tier, emit WORM audit records, optional consented pageview analytics. Customer model keys are the customer's. Coding-agent execution on a paired computer stays on that computer; the cloud coordinates.

**Not purposes:** selling personal data; advertising; training models on Customer Content without explicit opt-in (no such program today).

Stage 2 Google data and Stage 3 Ontologiql Local / shared computers are out of this launch DPA until those stages ship.

## 4. Types of personal data and data subjects

As described on `/data-handling` and `/privacy-policy`, including:

- Account: name, email, company, billing email
- Auth identifiers via Supabase (when enabled)
- Payment metadata via Stripe (cards handled by Stripe)
- Vault credentials Customer stores; tool-call / document / memory content Customer or agents submit
- Audit trail metadata
- Waitlist fields via FormSubmit
- Optional analytics events (pseudonymous session id after consent)
- Runner pairing metadata for a customer's computer (no customer code execution on hosted servers)

Data subjects: Customer’s users, and individuals whose data appears in Customer Content.

## 5. Customer instructions

We process Customer Personal Data only on documented Customer instructions: (a) use of the Managed Services, (b) configuration in product, including the admin choice of where documents may go, (c) written instructions (deletion requests to the support contact Daniel confirms), and (d) this DPA when executed.

## 6. Confidentiality and security

We will ensure persons authorized to process Customer Personal Data are bound to confidentiality and will implement technical and organizational measures appropriate to the risk. Product controls (non-exhaustive, shipped/designed):

- Vault encryption / key injection at gateway
- Local hash-chained WORM **on by default**; remote Object Lock (or equivalent) **defaults on Cloud paid tiers and regulated profile when configured**; self-host remote Object Lock remains **opt-in**
- Org erasure job
- Document release policy (T24) and per-person visibility (T43) as those controls ship
- Private-item admin view is a product rule (count, size, owner, delete) and **not encryption**

Absolute security is not warranted.

## 7. Subprocessors

Customer authorizes engagement of subprocessors listed in [`DRAFT-subprocessors.md`](./DRAFT-subprocessors.md) **when those features are enabled**. We remain responsible for subprocessor performance as processor (**lawyer to confirm liability wording**).

**AWS** remains **planned / scaffolding** (not a confirmed GA residency claim). **Resend** is the documented managed **team invite** transactional email subprocessor **when live send is enabled** (dry-run remains the default until operators turn it off); other account/security notice email is still **not configured**. Production email provider: **pending Daniel**.

Model providers used with the **customer's own keys** are the customer's processors for that content path, not our subprocessors for that path.

## 8. International transfers

Managed hosting region(s) for GA are **not published**. **Pending Daniel** (Part E 13).

Repo-documented design (GTM / Pulumi — not a GA residency guarantee):

- Developer/Teams path: **Cloudflare** edge primitives (Workers, R2, KV, D1)
- IDP / shared tenancy path: **AWS** EKS scaffolding / playbook (planned)

EU residency is **not** a measured multi-region production fact in open repo evidence.

Transfer mechanisms (SCCs, UK IDTA, etc.): **pending lawyer review**.

## 9. Assistance with data subject rights

We will reasonably assist Customer with access, correction, deletion, portability, and restriction requests relating to Customer Personal Data in the Managed Services, via product controls and the support contact Daniel confirms.

Public copy currently mentions a **5 business day** acknowledgment target for support-assisted deletion — labeled **pending Human confirmation**; **not** a DPA SLA until confirmed and measured.

## 10. Deletion and return

On termination or Customer request:

1. Disable encryption key access (product narrative)
2. Schedule key destruction / delete storage
3. Record steps in audit
4. When T35 ships: deletion follows the single store list, including runner copies when the computer next connects

Where remote write-once Object Lock (or equivalent) is configured, audit entries may be retained for a retention window even after deletion requests; key destruction is intended to make retained ciphertext unreadable. **A lawyer must confirm adequacy vs applicable deletion rights before GA.** Retention day count: **unknown / not configured in product today**.

## 11. Audits and compliance evidence

We hold **no SOC 2 Type II report** and **no FedRAMP authorization** today. Audit rights, questionnaires, and penetration-test sharing: **pending lawyer review / enterprise Order Form**.

## 12. Breach notification

We will notify Customer without undue delay after becoming aware of a personal-data breach affecting Customer Personal Data. **Exact clock pending lawyer review**; do not invent a contractual hour count here.

## 13. BAA / PHI

Product narrative: PHI can be redacted before it reaches model providers without a BAA. A **Business Associate Agreement** is an Enterprise sales path (**pending lawyer template**), not an automatic outcome of using Managed Services. Do not claim HIPAA certification.

## 14. Precedence

When executed, this DPA would control over conflicting privacy marketing copy for processing of Customer Personal Data. Until executed, public privacy / data-handling pages describe current product behavior only. **Not approved.**
