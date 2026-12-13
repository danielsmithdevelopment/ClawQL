# Managed console — fixtures removed / empty states (honesty)

**Scope:** W1 go-live slice that stops Acme/Northwind/4242 fixture bleed on managed console pages (`cursor/console-live-data-f7e8` / [#1702](https://github.com/danielsmithdevelopment/ClawQL/pull/1702)), launch-nav honesty (`cursor/console-wire-hide-empty-f7e8`, lock `cursor/console-leave-hidden-lock-f7e8` / [#1710](https://github.com/danielsmithdevelopment/ClawQL/pull/1710)), Usage Plan **Included** honesty ([#1712](https://github.com/danielsmithdevelopment/ClawQL/pull/1712)), and anti-demo deep-link crawl ([#1715](https://github.com/danielsmithdevelopment/ClawQL/pull/1715)).

## Launch lock (do not reopen)

**Sessions, Skills, and Memory stay nav-hidden for launch** until org-scoped inventory backends exist. Do **not** re-show them in the managed sidebar, and do **not** restore Home / Review primary CTAs that deep-link into those empty pages as if they were ready. Direct URL routes (`/sessions`, `/skills`, `/memory`) remain for harness/debug only. Prefer hide over always-empty launch surfaces.

`MANAGED_NAV_HIDDEN_UNTIL_READY` in `apps/dashboard/src/lib/managed/nav.ts` (and e2e `SIDEBAR_ROUTES`) must stay aligned with this lock.

## What shipped

- Production/`live` paths **remove demo fixtures** and show **empty states** for a new org on Home, Sessions, Memory, Skills, Team, Gateway, Automations, Settings, Usage/Billing, Review, and Connections.
- Real live backends today: keys, usage/spend summary, review, connections, billing Customer Portal.
- Usage **Payment** tab: when the live payload has no Stripe payment-method digits, billed/Stripe-linked orgs show **Managed in Stripe** with a Customer Portal link — never invented card last4, and never “No payment method on file” for paying customers just because Stripe PM data was not loaded.
- Usage **Plan** “Included” copy (`MANAGED_LAUNCH_INCLUDED_SURFACES`): only launch-nav surfaces — Review, Audit, Connections, Team, Settings, Usage. Never claim Gateway, Memory, Skills, Automations, or Sessions (nav-hidden empty shells).
- **Sessions, Memory, Skills** load via `fetchManaged*` → `/api/managed/*` and show honest empty UI for a new org (no Acme fixtures on `live` / production). They are **nav-hidden for launch** (same list as Gateway/Automations); empty pages are not launch destinations.
- **Settings** stays in managed launch nav (org name / console host empty shell; saved general fields round-trip via `Dashboard/settings.json` when present). Network (hosts / egress) and retention CTAs use `DisabledAction` with clear titles — no fake allowlist/retention store. General **Save changes** stays live.
- **Gateway**, **Automations**, **Sessions**, **Memory**, and **Skills** are **hidden from managed launch nav** (and e2e sidebar catalog) until inventory backends exist. Direct URL routes remain for harness/debug; prefer hide over always-empty sidebar entries.
- **Home → Your gateway** still shows the public gateway base + static endpoint paths for copy (default `https://cloud.clawql.com`). That is not Acme fixture host bleed, and it is not the nav-hidden Gateway inventory page.
- **Anti-demo** (`ANTI_DEMO_DEEP_LINK_ROUTES`): Playwright crawls `/sessions`, `/skills`, `/memory`, `/gateway`, `/automations` for fixture-string leaks **without** putting those routes back in launch `SIDEBAR_ROUTES`.

## Still pending real backends

These surfaces still hard-code empty live Effects (`Effect.succeed(empty)`). Say **fixtures removed / empty states**, not “wired to a durable store”:

1. Automations (nav-hidden)
2. Gateway (nav-hidden; Home still shows public gateway base + static endpoint paths for copy)
3. Memory (nav-hidden for launch — do not re-show until org-scoped backend exists)
4. Sessions (nav-hidden for launch — do not re-show until org-scoped backend exists)
5. Skills (nav-hidden for launch — do not re-show until org-scoped backend exists)
6. Settings Network hosts / egress + retention (stays in nav; General Save → `settings.json`; hosts/retention CTAs disabled until a fuller settings store)

Do not fake live session/memory/skills registry backends in the W1 honesty pass.
