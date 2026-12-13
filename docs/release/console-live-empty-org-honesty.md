# Managed console — fixtures removed / empty states (honesty)

**Scope:** W1 go-live slice that stops Acme/Northwind/4242 fixture bleed on managed console pages (`cursor/console-live-data-f7e8` / [#1702](https://github.com/danielsmithdevelopment/ClawQL/pull/1702)), plus launch-nav honesty (`cursor/console-wire-hide-empty-f7e8`).

## What shipped

- Production/`live` paths **remove demo fixtures** and show **empty states** for a new org on Home, Sessions, Memory, Skills, Team, Gateway, Automations, Settings, Usage/Billing, Review, and Connections.
- Real live backends today: keys, usage/spend summary, review, connections, billing Customer Portal.
- Usage **Payment** tab: when the live payload has no Stripe payment-method digits, billed/Stripe-linked orgs show **Managed in Stripe** with a Customer Portal link — never invented card last4, and never “No payment method on file” for paying customers just because Stripe PM data was not loaded.
- Usage **Plan** “Included” copy (`MANAGED_LAUNCH_INCLUDED_SURFACES`): only launch-nav surfaces — Review, Audit, Connections, Team, Settings, Usage. Never claim Gateway, Memory, Skills, Automations, or Sessions (nav-hidden empty shells).
- **Sessions, Memory, Skills** load via `fetchManaged*` → `/api/managed/*` and show honest empty UI for a new org (no Acme fixtures on `live` / production). Direct URL routes remain; they are **nav-hidden** like Gateway/Automations until durable backends exist.
- **Settings** stays in managed launch nav (org name / console host empty shell; saved general fields round-trip via `Dashboard/settings.json` when present).
- **Gateway**, **Automations**, **Sessions**, **Memory**, and **Skills** are **hidden from managed launch nav** (and e2e sidebar catalog) until inventory backends exist. Direct URL routes remain for harness/debug; prefer hide over always-empty sidebar entries.

## Still pending real backends

These surfaces still hard-code empty live Effects (`Effect.succeed(empty)`). Say **fixtures removed / empty states**, not “wired to a durable store”:

1. Automations (nav-hidden)
2. Gateway (nav-hidden; Home still shows public gateway base + static endpoint paths for copy)
3. Memory (nav-hidden)
4. Sessions (nav-hidden)
5. Skills (nav-hidden)
6. Settings (stays in nav; org name/console host from session/env or saved `settings.json`; hosts/retention empty until a fuller settings store)

Do not fake live session/memory/skills registry backends in the W1 honesty pass.
