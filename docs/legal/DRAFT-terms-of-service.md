# DRAFT — Terms of Service (managed ClawQL)

> **DRAFT — pending counsel.** Not legal advice. Not published as binding Terms.  
> **Version:** draft-2026-12-13 · **Owner:** ClawQL (Human review required before GA).  
> **Contact:** hello@clawql.com

## 1. Parties and scope

These draft Terms would govern access to **managed** ClawQL offerings operated by ClawQL (“we”, “us”), including the marketing site at clawql.com, waitlist / signup flows, managed console (cloud.clawql.com when enabled), and managed MCP gateway / IDP hosting (collectively, the “Managed Services”).

**Self-hosted** ClawQL software under the Apache License 2.0 is licensed by that license, not by these Terms. Self-hosted deployments are designed **not** to phone home product telemetry to ClawQL (see privacy policy and data-handling pages).

## 2. Accounts and eligibility

- Managed accounts may use **Supabase Auth** when configured (`clawql-supabase` / `NEXT_PUBLIC_SUPABASE_*`) for human signup and login.
- Agents hold **capabilities / API keys**, not human session tokens. Do not share API keys.
- You must provide accurate registration and billing information.
- You are responsible for activity under your organization and keys.

## 3. Plans, billing, and credits

Measured / configured product reality (not invented):

| Topic                   | Fact in repo                                                                                                                                                 |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Settlement              | Managed plans use **Stripe** Checkout / subscriptions / Customer Portal (`clawql-payments`)                                                                  |
| Execution metering      | Public pricing states **unlimited MCP executions** on hosted tiers — ClawQL prices **hosting, storage, and plugin bundles**, not per-call execution metering |
| Credits                 | Optional **closed-loop platform credits** redeemable only for ClawQL services; **not** FDIC-insured bank deposits                                            |
| Managed restrictions    | `CLAWQL_MANAGED_HOSTING=1` forces off cross-tenant Venmo-like P2P and agent compensation on managed fleets                                                   |
| Self-host payment rails | Additional processors (e.g. PayPal, Adyen, Ramp, offramps) exist as **self-hosted opt-in** code paths — not default managed SaaS offerings                   |

Fees are as quoted at Checkout or in an Order Form. Taxes may apply. Failed payment may suspend Managed Services.

**No uptime percentage or service-credit schedule is incorporated by these draft Terms.** See [`DRAFT-service-level.md`](./DRAFT-service-level.md).

## 4. Acceptable use

You will not (and will not allow others to):

- Probe, abuse, or overload the Managed Services beyond fair use for your plan
- Circumvent authentication, billing, sandbox, or governance controls
- Use the Managed Services to violate law, third-party rights, or applicable regulated-data rules you are subject to
- Submit regulated data to free/trial logical-isolation tiers that do not accept regulated data (see `/cloud` and `/data-handling`)
- Reverse engineer except where mandatory law allows

ClawQL may suspend access for security, abuse, non-payment, or legal risk.

## 5. Customer content and model providers

- **Customer Content** (vault notes, documents, tool-call payloads, credentials you store) remains yours.
- ClawQL processes Customer Content only to provide the Managed Services.
- We do **not** use Customer Content to train or fine-tune models **unless** a future program obtains explicit opt-in (none exists today — see data-handling).
- When agents call third-party models with **your** API keys, those providers process prompts under **their** terms. ClawQL does not hold model-provider consumer-subscription credentials for you.

## 6. Intellectual property

- ClawQL retains rights in the Managed Services, branding, and documentation.
- Open-source components remain under their respective licenses (including Apache 2.0 for ClawQL packages as published).
- Feedback may be used to improve the product without obligation to you.

## 7. Confidentiality and security

Each party will protect the other’s confidential information with reasonable care. Security practices are described at `/security` and in `SECURITY.md`. **No method of transmission is perfectly secure**; absolute security is not warranted.

## 8. Disclaimers

**DRAFT placeholder — counsel to finalize.**

TO THE MAXIMUM EXTENT PERMITTED BY LAW, THE MANAGED SERVICES ARE PROVIDED “AS IS” AND “AS AVAILABLE” WITHOUT WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE, OR NON-INFRINGEMENT. ClawQL does not warrant uninterrupted or error-free operation. Public `/status` probes are informational, not a warranty.

## 9. Limitation of liability

**DRAFT placeholder — counsel to finalize caps, exclusions, and carve-outs.**

## 10. Indemnity

**DRAFT placeholder — counsel to finalize Customer vs ClawQL indemnity for Customer Content, unlawful use, and IP claims.**

## 11. Term and termination

- Either party may terminate as allowed by the Order Form / plan, or for material breach after notice (period **TBD — counsel**).
- Organization deletion: billing admins may start self-serve erasure in the console (fresh sign-in + passkey); support-assisted requests via hello@clawql.com. Acknowledgment turnaround copy on public pages is labeled **pending Human confirmation** and is **not** a contractual SLA until confirmed.
- Write-once audit / billing history may retain opaque references after erasure (see privacy policy / data-handling).

## 12. Export, government, and regulated use

You are responsible for export controls and for determining whether your use requires a BAA, DPA, or other addenda. ClawQL holds **no FedRAMP authorization** and **no SOC 2 Type II report** today (enterprise marketing pages state this).

## 13. Governing law

**TBD — counsel** (entity domicile, venue, arbitration vs courts).

## 14. Changes

Draft only. Binding Terms, when published, would describe how material changes are noticed. Until counsel publishes, treat this document as non-binding.

## 15. Contact

ClawQL · hello@clawql.com · https://clawql.com/contact/
