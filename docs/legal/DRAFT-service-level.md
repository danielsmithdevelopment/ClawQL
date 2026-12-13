# DRAFT — Service level wording (managed ClawQL)

> **DRAFT — pending counsel.** Not legal advice. **Not a published SLA.**  
> **Version:** draft-2026-12-13  
> **Hard rule:** No invented uptime percentages, service-credit tables, or measured support clocks unless evidenced in-repo.

## 1. Why this draft exists

Marketing comparison tables previously listed illustrative uptime figures (e.g. 99% / 99.5% / 99.9%). Those figures are **not backed by a published measurement program or contractual credit schedule in this repository**. This draft replaces invented uptime promises with wording aligned to **actual billing and product posture**.

## 2. Billing and metering reality (measured / documented)

| Topic               | Reality                                                                                                                               |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Money movement      | **Stripe** subscriptions / Checkout / invoices for managed plans                                                                      |
| Executions          | Hosted tiers advertise **unlimited MCP executions** — ClawQL does **not** price per-call execution metering on public managed pricing |
| What is priced      | Hosting model, storage, and plugin bundles (gateway / memory / IDP)                                                                   |
| Credits             | Optional **closed-loop** credits redeemable only for ClawQL services; not bank deposits; not FDIC insured                             |
| Credits enforcement | Managed hosting forces off cross-tenant P2P and agent compensation (`CLAWQL_MANAGED_HOSTING=1`)                                       |

**Service credits / refunds for downtime:** **None published.** Any credit mechanism is **TBD — counsel + finance**.

## 3. Availability — honest draft language

Until ClawQL publishes a measured availability program:

1. Managed Services are provided on an **as-available** early-access / GA basis as stated in the Order Form or plan.
2. ClawQL will use commercially reasonable efforts to keep Managed Services operable.
3. **No numerical Monthly Uptime Percentage** is committed in this draft.
4. The public **`/status`** page probes `gateway.clawql.app` for informational component health. It is **not** an SLA calculator and does not generate credits.
5. Planned maintenance, force majeure, Customer misconfiguration, third-party model/provider outages, Customer VPC/DNS failures, and abuse mitigations are **exclusions** once counsel formalizes an SLA (placeholder list only).

Enterprise “custom SLA” language on marketing pages means **negotiated in an Order Form**, not a default public uptime %.

## 4. Support response targets

Marketing feature lists mention email support windows (e.g. 72 hr / 48 hr / 24 hr). **No measured support SLA or ticket clock was found as a contractual artifact in-repo.** Treat those as **aspirational product copy** until Human ops confirms and counsel publishes.

Deletion-request acknowledgment (“5 business days”) on privacy / data-handling pages is explicitly labeled **pending Human confirmation** — aspirational, not measured, not a contractual SLA.

## 5. Document / IDP quotas

IDP tiers advertise document/month and storage caps in `apps/www` pricing. Those are **plan entitlements / fair-use ceilings**, not availability SLAs. Overage handling: follow Checkout / Stripe entitlements and console billing UI (**exact overage policy TBD if not shown in Checkout**).

## 6. Remedies (draft)

Until a credit schedule exists: sole remedy for dissatisfaction with availability is **termination for convenience per plan terms** or negotiation under an Enterprise Order Form. **Counsel to replace** with credit % tables only after measurement and finance approval.

## 7. Relationship to ToS / DPA

This draft does not create uptime warranties. If a future SLA is executed, it should be an exhibit to the Order Form and control over marketing pages.
