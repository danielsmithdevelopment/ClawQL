# Legal drafts (lawyer review)

**Status:** DRAFT — pending lawyer review. **Not approved.** **Not legal advice.** Not published as binding Terms, DPA, or SLA.

These Markdown files are for Human / lawyer review before any production publication. They are **not** published as public www routes (`/legal/*` stays unpublished until final text is approved). T37 builds the public pages behind a switch that stays **off**. Do not mark these drafts approved.

Launch name in these drafts: **Ontologiql**. Company: **Pragmatic Vectors LLC**. The codebase remains ClawQL until after launch.

| Draft                           | Path                                                       | Purpose                                                |
| ------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------ |
| Terms of Service                | [`DRAFT-terms-of-service.md`](./DRAFT-terms-of-service.md) | Managed Cloud + site use                               |
| Data Processing Agreement       | [`DRAFT-dpa.md`](./DRAFT-dpa.md)                           | Processor terms for managed Customer Content           |
| Subprocessors                   | [`DRAFT-subprocessors.md`](./DRAFT-subprocessors.md)       | Vendors derived from shipped / documented deps only    |
| Service level (billing-aligned) | [`DRAFT-service-level.md`](./DRAFT-service-level.md)       | No invented uptime %; tied to Stripe / credits reality |

## Ground rules for edits

- Claims must come from **measured or shipped** evidence in this repo (code, env flags, operator docs).
- Do **not** invent vendors, regions, retention windows, uptime percentages, or support turnaround guarantees.
- Label unknowns as **unknown / not configured / pending lawyer or Human confirmation**.
- Self-hosted software (Apache 2.0) is out of scope for managed ToS/DPA/SLA except where noted (no phone-home by design).
- Stage 2 (Google and related) and Stage 3 (shared computers, Ontologiql Local) are **not** launch subprocessors or launch services.

## Related published product pages (also not a substitute for lawyer review)

- [`/privacy-policy`](https://clawql.com/privacy-policy/) — `apps/www/src/app/privacy-policy/page.tsx` (address changes in T41)
- [`/data-handling`](https://clawql.com/data-handling/) — practical narrative
- [`docs/payments/hosted-vs-self-hosted-compliance.md`](../payments/hosted-vs-self-hosted-compliance.md) — credits framing (not legal advice)
- [`docs/launch/`](../launch/README.md) — unpublished T37 claims list and drafts
