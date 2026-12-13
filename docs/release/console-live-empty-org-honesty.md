# Managed console — fixtures removed / empty states (honesty)

**Scope:** W1 go-live slice that stops Acme/Northwind/4242 fixture bleed on managed console pages (`cursor/console-live-data-f7e8` / [#1702](https://github.com/danielsmithdevelopment/ClawQL/pull/1702)), launch-nav honesty (`cursor/console-wire-hide-empty-f7e8`, lock `cursor/console-leave-hidden-lock-f7e8` / [#1710](https://github.com/danielsmithdevelopment/ClawQL/pull/1710)), Usage Plan **Included** honesty ([#1712](https://github.com/danielsmithdevelopment/ClawQL/pull/1712)), anti-demo deep-link crawl ([#1715](https://github.com/danielsmithdevelopment/ClawQL/pull/1715)), and Memory read-only vault viewer (`cursor/memory-readonly-viewer-f7e8`).

## Launch lock (do not reopen)

**Sessions and Skills stay nav-hidden for launch** until org-scoped inventory backends exist. Do **not** re-show them in the managed sidebar, and do **not** restore Home / Review primary CTAs that deep-link into those empty pages as if they were ready. Direct URL routes (`/sessions`, `/skills`) remain for harness/debug only. Prefer hide over always-empty launch surfaces.

**Memory** is back in managed launch nav with a **read-only** list + search over org-scoped vault notes under `$CLAWQL_HOME/…/Memory/` (multi-tenant: `orgs/<orgId>/Memory/`). Upload / erase / entity-index BFFs remain deferred — empty Uploads tab and `DisabledAction` Upload are honest. No Acme/Northwind fixtures on `live`.

`MANAGED_NAV_HIDDEN_UNTIL_READY` in `apps/dashboard/src/lib/managed/nav.ts` (and e2e `SIDEBAR_ROUTES` / `ANTI_DEMO_DEEP_LINK_ROUTES`) must stay aligned with this lock — **`/memory` is not on the hidden list**.

## What shipped

- Production/`live` paths **remove demo fixtures** and show **empty states** for a new org on Home, Sessions, Memory (no notes yet), Skills, Team, Gateway, Automations, Settings, Usage/Billing, Review, and Connections.
- Real live backends today: keys, usage/spend summary, review, connections, billing Customer Portal, **Memory vault note list/search** (org-scoped `Memory/`).
- Usage **Payment** tab: when the live payload has no Stripe payment-method digits, billed/Stripe-linked orgs show **Managed in Stripe** with a Customer Portal link — never invented card last4, and never “No payment method on file” for paying customers just because Stripe PM data was not loaded.
- Usage **Plan** “Included” copy (`MANAGED_LAUNCH_INCLUDED_SURFACES`): launch-nav surfaces — Review, Memory, Audit, Connections, Team, Settings, Usage. Never claim Gateway, Skills, Automations, or Sessions (nav-hidden empty shells).
- **Sessions** and **Skills** load via `fetchManaged*` → `/api/managed/*` and show honest empty UI for a new org (no Acme fixtures on `live` / production). They are **nav-hidden for launch** (same list as Gateway/Automations); empty pages are not launch destinations.
- **Memory** loads via `fetchManagedMemory` → `/api/managed/memory` from org vault notes; empty org → empty explorer (not fixtures). In launch primary nav.
- **Settings** stays in managed launch nav (org name / console host empty shell; saved general fields round-trip via `Dashboard/settings.json` when present). Network (hosts / egress) and retention CTAs use `DisabledAction` with clear titles — no fake allowlist/retention store. General **Save changes** stays live. Sign-in SSO copy is **sales-assisted** (no self-serve console SSO wizard).
- **Team** invite CTA is `DisabledAction` “Coming soon”; live `POST /api/managed/team` returns **501** (fixture / e2e harness only). Empty roster copy must not claim email invites or identity-provider sync work in the console.
- **Gateway**, **Automations**, **Sessions**, and **Skills** are **hidden from managed launch nav** (and e2e sidebar catalog) until inventory backends exist. Direct URL routes remain for harness/debug; prefer hide over always-empty sidebar entries.
- **Home → Your gateway** still shows the public gateway base + static endpoint paths for copy (default `https://cloud.clawql.com`). That is not Acme fixture host bleed, and it is not the nav-hidden Gateway inventory page.
- **Anti-demo** (`ANTI_DEMO_DEEP_LINK_ROUTES`, derived from `MANAGED_NAV_HIDDEN_UNTIL_READY`): Playwright crawls nav-hidden routes for fixture-string leaks **without** putting those routes back in launch `SIDEBAR_ROUTES`. Memory is launch-nav (not deep-link-only).

## Still pending real backends

These surfaces still hard-code empty live Effects (`Effect.succeed(empty)`). Say **fixtures removed / empty states**, not “wired to a durable store”:

1. Automations (nav-hidden)
2. Gateway (nav-hidden; Home still shows public gateway base + static endpoint paths for copy)
3. Sessions (nav-hidden for launch — do not re-show until org-scoped backend exists)
4. Skills (nav-hidden for launch — do not re-show until org-scoped backend exists)
5. Settings Network hosts / egress + retention (stays in nav; General Save → `settings.json`; hosts/retention CTAs disabled until a fuller settings store)
6. Memory **uploads / erase / entity fields** (list+search notes are live; upload BFF and field index stay deferred)

Do not fake live session/skills registry backends in the W1 honesty pass.
