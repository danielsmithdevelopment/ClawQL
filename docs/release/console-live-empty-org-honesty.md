# Managed console — fixtures removed / empty states (honesty)

**Scope:** W1 go-live slice that stops Acme/Northwind/4242 fixture bleed on managed console pages (`cursor/console-live-data-f7e8` / [#1702](https://github.com/danielsmithdevelopment/ClawQL/pull/1702)), launch-nav honesty (`cursor/console-wire-hide-empty-f7e8`, lock `cursor/console-leave-hidden-lock-f7e8` / [#1710](https://github.com/danielsmithdevelopment/ClawQL/pull/1710)), Usage Plan **Included** honesty ([#1712](https://github.com/danielsmithdevelopment/ClawQL/pull/1712)), anti-demo deep-link crawl ([#1715](https://github.com/danielsmithdevelopment/ClawQL/pull/1715)), and Memory read-only vault viewer (`cursor/memory-readonly-viewer-f7e8`).

## Editing this document

This file's job is to say **no** to shipping empty or fixture-backed launch surfaces. Changes to this document require **human sign-off recorded in the pull request** (review approval or an explicit owner comment). Agents may propose edits; they must not treat their own PR description as that sign-off.

## Launch lock (do not reopen)

**Skills stay nav-hidden for launch** until an org-scoped inventory backend exists. Do **not** re-show Skills in the managed sidebar, and do **not** restore Home / Review primary CTAs that deep-link into that empty page as if it were ready. Direct URL `/skills` remains for harness/debug only. Prefer hide over an always-empty launch surface.

**Agent Chat** (`/agent-chat`) and **Sessions** (`/sessions`) are in launch nav. Both read the org session journal under `Dashboard/agent-sessions.json` (multi-tenant: `orgs/<orgId>/Dashboard/agent-sessions.json`). A new org shows an honest empty state. Agent Chat does not make up an answer when the chosen coding agent cannot start or cannot finish a turn — a send with no reachable agent records a blocked thread with the reason. See [`cloud-agent-chat.md`](../dashboard/cloud-agent-chat.md) and [`cloud-agent-chat-overnight-decisions.md`](./cloud-agent-chat-overnight-decisions.md).

**Memory** is back in managed launch nav with list + search over org-scoped vault notes under `$CLAWQL_HOME/…/Memory/` (multi-tenant: `orgs/<orgId>/Memory/`), plus console **Upload** (PDF/Markdown/text → `Memory/uploads/`) and **Erase** (crypto-shred + certificate). Entity-index / field explorer BFFs remain deferred. No Acme/Northwind fixtures on `live`.

`MANAGED_NAV_HIDDEN_UNTIL_READY` in `apps/dashboard/src/lib/managed/nav.ts` (and e2e `SIDEBAR_ROUTES` / `ANTI_DEMO_DEEP_LINK_ROUTES`) must stay aligned with this lock — **`/memory` is not on the hidden list**.

## What shipped

- Production/`live` paths **remove demo fixtures** and show **empty states** for a new org on Home, Sessions, Memory (no notes yet), Skills, Team, Gateway, Automations, Settings, Usage/Billing, Review, and Connections.
- Real live backends today: keys, usage/spend summary, review, connections, billing Customer Portal, **Memory vault note list/search + upload + erase** (org-scoped `Memory/`).
- Usage **Payment** tab: when the live payload has no Stripe payment-method digits, billed/Stripe-linked orgs show **Managed in Stripe** with a Customer Portal link — never invented card last4, and never “No payment method on file” for paying customers just because Stripe PM data was not loaded.
- Usage **Plan** “Included” copy (`MANAGED_LAUNCH_INCLUDED_SURFACES`): launch-nav surfaces — Agent Chat, Sessions, Review, Memory, Devices, Audit, Connections, Team, Settings, Usage. Never claim Gateway, Skills, or Automations (nav-hidden empty shells).
- **Sessions** loads the org session journal and shows an honest empty state for a new org (no Acme fixtures on `live` / production). It is in launch nav because that journal is the backend.
- **Skills** loads via `fetchManaged*` → `/api/managed/skills` and shows honest empty UI for a new org. It stays **nav-hidden for launch**; the empty page is not a launch destination.
- **Memory** loads via `fetchManagedMemory` → `/api/managed/memory` from org vault notes; empty org → empty explorer (not fixtures). In launch primary nav.
- **Settings** stays in managed launch nav (org name / console host empty shell; saved general fields round-trip via `Dashboard/settings.json` when present). Network (hosts / egress) and retention CTAs use `DisabledAction` with clear titles — no fake allowlist/retention store. General **Save changes** stays live. Sign-in SSO copy is **sales-assisted** (no self-serve console SSO wizard).
- **Team** invite CTA is live for billing admins (email invite → hashed token, accept at `/invite`). Empty roster copy must not claim identity-provider/SCIM sync; it may describe email invites and plan seat caps honestly.
- **Gateway**, **Automations**, and **Skills** are **hidden from managed launch nav** (and e2e sidebar catalog) until inventory backends exist. Direct URL routes remain for harness/debug; prefer hide over always-empty sidebar entries. Agent Chat and Sessions are launch nav.
- **Home → Your gateway** still shows the public gateway base + static endpoint paths for copy (default `https://cloud.clawql.com`). That is not Acme fixture host bleed, and it is not the nav-hidden Gateway inventory page.
- **Anti-demo** (`ANTI_DEMO_DEEP_LINK_ROUTES`, derived from `MANAGED_NAV_HIDDEN_UNTIL_READY`): Playwright crawls nav-hidden routes for fixture-string leaks **without** putting those routes back in launch `SIDEBAR_ROUTES`. Memory is launch-nav (not deep-link-only).

## Still pending real backends

These surfaces still hard-code empty live Effects (`Effect.succeed(empty)`). Say **fixtures removed / empty states**, not “wired to a durable store”:

1. Automations (nav-hidden)
2. Gateway (nav-hidden; Home still shows public gateway base + static endpoint paths for copy)
3. Skills (nav-hidden for launch — do not re-show until org-scoped backend exists)
4. Settings Network hosts / egress + retention (stays in nav; General Save → `settings.json`; hosts/retention CTAs disabled until a fuller settings store)
5. Memory **entity fields / field index** (list+search, upload, and erase are live; field explorer stays deferred)

Do not fake live session/skills registry backends in the W1 honesty pass.
