# Legal drafts (counsel review)

**Status:** DRAFT — pending counsel. **Not legal advice.** Not published as binding Terms, DPA, or SLA.

These Markdown files are for Human / lawyer review before any production publication. They are **not** published as public www routes (`/legal/*` stays unpublished until final text is approved).

| Draft                           | Path                                                       | Purpose                                                |
| ------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------ |
| Terms of Service                | [`DRAFT-terms-of-service.md`](./DRAFT-terms-of-service.md) | Managed Cloud + site use                               |
| Data Processing Agreement       | [`DRAFT-dpa.md`](./DRAFT-dpa.md)                           | Processor terms for managed Customer Content           |
| Subprocessors                   | [`DRAFT-subprocessors.md`](./DRAFT-subprocessors.md)       | Vendors derived from shipped / documented deps only    |
| Service level (billing-aligned) | [`DRAFT-service-level.md`](./DRAFT-service-level.md)       | No invented uptime %; tied to Stripe / credits reality |

## Ground rules for edits

- Claims must come from **measured or shipped** evidence in this repo (code, env flags, operator docs).
- Do **not** invent vendors, regions, retention windows, uptime percentages, or support turnaround guarantees.
- Label unknowns as **unknown / not configured / pending counsel or Human confirmation**.
- Self-hosted ClawQL (Apache 2.0) is out of scope for managed ToS/DPA/SLA except where noted (no phone-home by design).

## Related published product pages (also not a substitute for counsel)

- [`/privacy-policy`](https://clawql.com/privacy-policy/) — `apps/www/src/app/privacy-policy/page.tsx`
- [`/data-handling`](https://clawql.com/data-handling/) — practical narrative
- [`docs/payments/hosted-vs-self-hosted-compliance.md`](../payments/hosted-vs-self-hosted-compliance.md) — credits framing (not legal advice)
