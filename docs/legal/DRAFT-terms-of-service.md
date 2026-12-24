# DRAFT — Terms of Service (managed Ontologiql)

> **DRAFT — pending lawyer review.** Not legal advice. Not published as binding Terms. **Not approved.**  
> **Version:** draft-2026-12-23 · **Owner:** Pragmatic Vectors LLC (Human review required before GA).  
> **Contact:** pending Daniel (Part E 12). Current public pages still use hello@clawql.com.

## 1. Parties and scope

These draft Terms would govern access to **managed** Ontologiql offerings operated by **Pragmatic Vectors LLC** (“we”, “us”), including the marketing site, waitlist / signup flows, managed console, and managed gateway hosting (collectively, the “Managed Services”). The product name is **Ontologiql**. The software is built on ClawQL.

Public addresses after T41: `ontologiql.com`, `cloud.ontologiql.com`, `docs.ontologiql.com`. Until that rename ships, current sites still use clawql.com hosts.

**Self-hosted** software under the Apache License 2.0 is licensed by that license, not by these Terms. Self-hosted deployments are designed **not** to phone home product telemetry.

Stage 1 launch intent (features still landing on `main` stay labeled as launch work, not as already shipped): Agent Chat with the **customer's own model keys**; coding agents that run on a **computer the customer owns** (a runner), controlled from Ontologiql Cloud; memory and documents. Hosted servers do not run customer code.

**Not available at Stage 1:** Stage 2 local models, Headscale, custom MCP servers, tool groups, and Google; Stage 3 shared computers and Ontologiql Local.

## 2. Accounts and eligibility

- Managed accounts may use **Supabase Auth** when configured for human signup and login.
- Agents hold **capabilities / API keys**, not human session tokens. Do not share API keys.
- You must provide accurate registration and billing information.
- You are responsible for activity under your organization and keys.
- Pairing a computer: the customer's computer connects out to Ontologiql Cloud. Ontologiql Cloud does not connect in to it.

## 3. Plans, billing, and credits

Measured / configured product reality (not invented):

| Topic                   | Fact in repo                                                                                                                                              |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Settlement              | Managed plans use **Stripe** Checkout / subscriptions / Customer Portal (`clawql-payments`)                                                               |
| Execution metering      | Public pricing states **unlimited MCP executions** on hosted tiers — pricing is **hosting, storage, and plugin bundles**, not per-call execution metering |
| Credits                 | Optional **closed-loop platform credits** redeemable only for the managed services; **not** FDIC-insured bank deposits                                    |
| Managed restrictions    | `CLAWQL_MANAGED_HOSTING=1` forces off cross-tenant P2P and agent compensation on managed fleets                                                           |
| Self-host payment rails | Additional processors exist as **self-hosted opt-in** code paths — not default managed SaaS offerings                                                     |

Fees are as quoted at Checkout or in an Order Form. Taxes may apply. Failed payment may suspend Managed Services.

**No uptime percentage or service-credit schedule is incorporated by these draft Terms.** See [`DRAFT-service-level.md`](./DRAFT-service-level.md).

## 4. Acceptable use

You will not (and will not allow others to):

- Probe, abuse, or overload the Managed Services beyond fair use for your plan
- Circumvent authentication, billing, sandbox, or governance controls
- Use the Managed Services to violate law, third-party rights, or applicable regulated-data rules you are subject to
- Submit regulated data to free/trial logical-isolation tiers that do not accept regulated data
- Reverse engineer except where mandatory law allows

Pragmatic Vectors LLC may suspend access for security, abuse, non-payment, or legal risk.

## 5. Customer content and model providers

- **Customer Content** (vault notes, documents, tool-call payloads, credentials you store) remains yours.
- We process Customer Content only to provide the Managed Services.
- We do **not** use Customer Content to train or fine-tune models **unless** a future program obtains explicit opt-in (none exists today).
- When agents call third-party models with **your** API keys, those providers process prompts under **their** terms. We do not hold model-provider consumer-subscription credentials for you.
- Uploaded documents: an admin decides whether cloud AI models may read them. Until that choice allows a named provider, document text is not sent to an AI provider. In Cloud, uploaded files are still stored on Ontologiql's servers.
- Coding-agent work runs on the customer's computer when a runner is paired.

## 6. Intellectual property

- Pragmatic Vectors LLC retains rights in the Managed Services, branding, and documentation.
- Open-source components remain under their respective licenses (including Apache 2.0 for ClawQL packages as published).
- Feedback may be used to improve the product without obligation to you.

## 7. Confidentiality and security

Each party will protect the other’s confidential information with reasonable care. Security practices are described at `/security` and in `SECURITY.md`. **No method of transmission is perfectly secure**; absolute security is not warranted.

## 8. Disclaimers

**DRAFT placeholder — lawyer to finalize.**

TO THE MAXIMUM EXTENT PERMITTED BY LAW, THE MANAGED SERVICES ARE PROVIDED “AS IS” AND “AS AVAILABLE” WITHOUT WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE, OR NON-INFRINGEMENT. We do not warrant uninterrupted or error-free operation. Public `/status` probes are informational, not a warranty.

## 9. Limitation of liability

**DRAFT placeholder — lawyer to finalize caps, exclusions, and carve-outs.**

## 10. Indemnity

**DRAFT placeholder — lawyer to finalize Customer vs operator indemnity for Customer Content, unlawful use, and IP claims.**

## 11. Term and termination

- Either party may terminate as allowed by the Order Form / plan, or for material breach after notice (period **pending lawyer review**).
- Organization deletion: billing admins may start self-serve erasure in the console; support-assisted requests use the contact Daniel confirms. Acknowledgment turnaround copy on public pages is labeled **pending Human confirmation** and is **not** a contractual SLA until confirmed.
- Write-once audit / billing history may retain opaque references after erasure.

## 12. Export, government, and regulated use

You are responsible for export controls and for determining whether your use requires a BAA, DPA, or other addenda. We hold **no FedRAMP authorization** and **no SOC 2 Type II report** today.

## 13. Governing law

**Pending lawyer review** (entity domicile, venue, arbitration vs courts).

## 14. Changes

Draft only. Binding Terms, when published, would describe how material changes are noticed. Until a lawyer publishes approved text, treat this document as non-binding. **Not approved.**

## 15. Contact

Pragmatic Vectors LLC · Ontologiql · support contact pending Daniel · site address after T41: https://ontologiql.com/contact/
