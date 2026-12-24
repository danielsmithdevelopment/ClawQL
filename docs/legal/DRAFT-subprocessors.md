# DRAFT — Subprocessor list (Ontologiql)

> **DRAFT — pending lawyer review.** Not legal advice. Not a published binding subprocessor schedule. **Not approved.**  
> **Version:** draft-2026-12-23  
> **Company:** Pragmatic Vectors LLC. **Product:** Ontologiql.  
> **Rule:** Only vendors that appear as **shipped code paths or documented managed dependencies** in this repository. Do not invent vendors.

Sources: `apps/www` (waitlist, privacy, analytics), `packages/clawql-supabase`, `packages/clawql-payments`, `packages/clawql-analytics`, `infra/pulumi`, `infra/cloudflare`, `docs/payments/*`, `docs/gtm/clawql-gtm-playbook.md`.

## A. Active / configured for operated surfaces (when the feature is enabled)

| Vendor         | Role                                                                                                                 | Evidence                                                                       | Personal / Customer data categories (typical)                                                      |
| -------------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| **Stripe**     | Managed plan payments, Checkout, Customer Portal, webhooks                                                           | `clawql-payments`, www self-serve checkout                                     | Billing email, payment metadata; **card PAN never stored by Ontologiql**                           |
| **Supabase**   | Human Auth for managed signup / login when env is set                                                                | `clawql-supabase`, `NEXT_PUBLIC_SUPABASE_*`                                    | Account email / auth identifiers; session JWTs on account host                                     |
| **Cloudflare** | Marketing/docs hosting & CDN; GTM Phase-1 edge stack (Workers, R2, KV, D1) for Developer/Teams design                | privacy-policy copy; `infra/pulumi` `edge` profile; `infra/cloudflare/gateway` | Site traffic metadata; tenant vault/object data when edge storage is used                          |
| **FormSubmit** | Waitlist / newsletter form relay to the current public contact address                                               | `apps/www/src/lib/waitlist.ts`                                                 | Name, email, company, message fields you submit                                                    |
| **PostHog**    | Optional product / docs pageview analytics **only when explicitly enabled**                                          | `clawql-analytics`, privacy-policy                                             | Pseudonymous session id (after consent), path, referrer, hostname — **not** described as anonymous |
| **Resend**     | Managed **team invite** transactional email when live send is enabled (`CLAWQL_TEAM_INVITE_EMAIL=1` and dry-run off) | `clawql-payments` `team-invite-email.ts`; console `POST /api/managed/team`     | Invitee email, org name, invite accept URL (token in link; token hash only at rest)                |

Production email provider for launch: **pending Daniel** (Part E 6 and 13). Do not add a vendor that is not in this repo.

## B. Documented optional adapters — not default managed GA subprocessors

| Vendor / mechanism                                                  | Role                                                                                       | Status label                                                                                                                    |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| **Resend** (credits money-request invites)                          | Optional credits **invite email** provider (`CLAWQL_CREDITS_INVITE_EMAIL_PROVIDER=resend`) | Self-hosted / opt-in adapter; dry-run by default. Distinct from managed team-invite row in §A when that feature is live-enabled |
| **Generic email webhook**                                           | Alternate invite-email delivery                                                            | Same — operator-configured; not a named managed vendor                                                                          |
| **PayPal, Adyen, Ramp, Moonpay/Transak, Cloudflare Wallets (prep)** | Self-hosted payments / payout / offramp rails in `clawql-payments`                         | **Not** listed as managed SaaS default processors; require operator enablement                                                  |

## C. Planned / scaffolding — do not treat as confirmed production subprocessors yet

| Vendor                        | Role in repo                                                                                                          | Honest label                                                                                                                                     |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Amazon Web Services (AWS)** | Pulumi `eks` / IDP k3s scaffolding; GTM playbook describes IDP tiers on EKS + Karpenter after Cloudflare-first launch | **Planned / infra scaffolding.** Managed customer region(s) for GA **not published**. Do not claim AWS is the live managed data residency today. |

## D. Explicitly not listed

- Model providers the customer uses with **their own keys** (OpenAI, Anthropic, OpenRouter, etc.) — **Customer’s** processors under Customer’s keys/contracts, not Ontologiql subprocessors for that content path.
- Customer-connected tools (GitHub, Slack, Notion, …) when Customer enables providers — Customer’s integrations.
- Self-hosted observability backends Customer points at (Loki, OTEL collectors, etc.).
- A paired runner computer — the customer's machine, not our subprocessor.
- **Google** — Stage 2. Not a Stage 1 launch subprocessor.
- Tailscale / Headscale — Stage 2 coordination options, not Stage 1 subprocessors.
- Shared computers and Ontologiql Local — Stage 3. Local installs are designed not to call Ontologiql servers.

## Change process (draft)

A lawyer should define notice period for material subprocessor additions. Until then, this list is a **repo-derived inventory for review**, not a contractual schedule. **Not approved.**
