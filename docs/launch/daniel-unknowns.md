# Values for Daniel (T37)

**Status:** Draft. Do not publish. Agents must not guess these.

Part E items 12 and 13, plus related T37 fields.

| Item                          | Current repo evidence                                                                                                                                                                                       | Needed from Daniel                                               |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Support contact               | Public pages use `hello@clawql.com`. No Ontologiql support address is published.                                                                                                                            | Confirmed support contact for launch                             |
| Support response time         | Pricing copy lists “Email support (72 hr / 48 hr / 24 hr)”. [`docs/legal/DRAFT-service-level.md`](../legal/DRAFT-service-level.md) says no measured support clock exists.                                   | Confirmed response time, or confirm those hours stay unpublished |
| Managed data region           | [`apps/www/src/app/data-handling/page.tsx`](../../apps/www/src/app/data-handling/page.tsx) says GA region(s) are not published. A Pulumi example uses `us-east-1` as scaffolding, not a GA residency claim. | Production data region                                           |
| How long managed data is kept | Privacy copy says “life of the account + limited backup window” with no measured day count. Audit retention is “not published as an SLA”.                                                                   | Confirmed retention windows                                      |
| Production email provider     | Team-invite mail uses Resend when live send is enabled; dry-run is the default. Other account notices are not configured. Part E item 6 is still open.                                                      | Confirmed production email provider                              |
| Benchmarks walkthrough video  | `BENCHMARK_VIDEO_SRC` is `null`. The page still shows a placeholder from `BENCHMARK_VIDEO_META`.                                                                                                            | Supply a video, or confirm the section is removed after T41b     |
| Legal approval                | Four drafts in `docs/legal/` are pending lawyer review. `/legal/*` is unpublished.                                                                                                                          | Lawyer review, then turn the legal-page switch on                |
| Company name on invoices      | Launch list: Pragmatic Vectors LLC. The string is not in current legal drafts.                                                                                                                              | Confirm spelling for invoices and card statements (Part E 8c)    |

Until those answers exist, drafts say **unknown / not published / pending Daniel**. They do not invent a region, a day count, a support clock, or an uptime percentage.
