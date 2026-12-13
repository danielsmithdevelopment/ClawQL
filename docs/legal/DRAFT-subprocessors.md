# DRAFT — Subprocessor list

> **DRAFT — pending counsel.** Not legal advice. Not a published binding subprocessor schedule.  
> **Version:** draft-2026-12-13  
> **Rule:** Only vendors that appear as **shipped code paths or documented managed dependencies** in this repository. Do not invent vendors.

Sources: `apps/www` (waitlist, privacy, analytics), `packages/clawql-supabase`, `packages/clawql-payments`, `packages/clawql-analytics`, `infra/pulumi`, `infra/cloudflare`, `docs/payments/*`, `docs/gtm/clawql-gtm-playbook.md`.

## A. Active / configured for ClawQL-operated surfaces (when the feature is enabled)

| Vendor         | Role                                                                                                  | Evidence                                                                       | Personal / Customer data categories (typical)                                                      |
| -------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| **Stripe**     | Managed plan payments, Checkout, Customer Portal, webhooks                                            | `clawql-payments`, www self-serve checkout                                     | Billing email, payment metadata; **card PAN never stored by ClawQL**                               |
| **Supabase**   | Human Auth for managed signup / login when env is set                                                 | `clawql-supabase`, `NEXT_PUBLIC_SUPABASE_*`                                    | Account email / auth identifiers; session JWTs on account host                                     |
| **Cloudflare** | Marketing/docs hosting & CDN; GTM Phase-1 edge stack (Workers, R2, KV, D1) for Developer/Teams design | privacy-policy copy; `infra/pulumi` `edge` profile; `infra/cloudflare/gateway` | Site traffic metadata; tenant vault/object data when edge storage is used                          |
| **FormSubmit** | Waitlist / newsletter form relay to hello@clawql.com                                                  | `apps/www/src/lib/waitlist.ts`                                                 | Name, email, company, message fields you submit                                                    |
| **PostHog**    | Optional product / docs pageview analytics **only when explicitly enabled**                           | `clawql-analytics`, privacy-policy                                             | Pseudonymous session id (after consent), path, referrer, hostname — **not** described as anonymous |

## B. Documented optional adapters — not default managed GA subprocessors

| Vendor / mechanism                                                  | Role                                                                                       | Status label                                                                                                                                   |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| **Resend**                                                          | Optional credits **invite email** provider (`CLAWQL_CREDITS_INVITE_EMAIL_PROVIDER=resend`) | Self-hosted / opt-in adapter; dry-run by default. **Managed transactional email provider for account/security notices: not configured pre-GA** |
| **Generic email webhook**                                           | Alternate invite-email delivery                                                            | Same — operator-configured; not a named ClawQL managed vendor                                                                                  |
| **PayPal, Adyen, Ramp, Moonpay/Transak, Cloudflare Wallets (prep)** | Self-hosted payments / payout / offramp rails in `clawql-payments`                         | **Not** listed as managed SaaS default processors; require operator enablement                                                                 |

## C. Planned / scaffolding — do not treat as confirmed production subprocessors yet

| Vendor                        | Role in repo                                                                                                          | Honest label                                                                                                                                     |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Amazon Web Services (AWS)** | Pulumi `eks` / IDP k3s scaffolding; GTM playbook describes IDP tiers on EKS + Karpenter after Cloudflare-first launch | **Planned / infra scaffolding.** Managed customer region(s) for GA **not published**. Do not claim AWS is the live managed data residency today. |

## D. Explicitly not listed

- Model providers you BYOK (OpenAI, Anthropic, OpenRouter, etc.) — **Customer’s** processors under Customer’s keys/contracts, not ClawQL subprocessors for that content path.
- Customer-connected tools (GitHub, Slack, Notion, …) when Customer enables providers — Customer’s integrations.
- Self-hosted observability backends Customer points at (Loki, OTEL collectors, etc.).

## Change process (draft)

Counsel should define notice period for material subprocessor additions. Until then, this list is a **repo-derived inventory for review**, not a contractual schedule.
