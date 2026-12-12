# Managed console — fixtures removed / empty states (honesty)

**Scope:** W1 go-live slice that stops Acme/Northwind/4242 fixture bleed on managed console pages (`cursor/console-live-data-f7e8` / [#1702](https://github.com/danielsmithdevelopment/ClawQL/pull/1702)).

## What shipped

- Production/`live` paths **remove demo fixtures** and show **empty states** for a new org on Home, Sessions, Memory, Skills, Team, Gateway, Automations, Settings, Usage/Billing, Review, and Connections.
- Real live backends today: keys, usage/spend summary, review, connections, billing Customer Portal.
- Usage **Payment** tab: when the live payload has no Stripe payment-method digits, billed/Stripe-linked orgs show **Managed in Stripe** with a Customer Portal link — never invented card last4, and never “No payment method on file” for paying customers just because Stripe PM data was not loaded.

## Still pending real backends

These six surfaces still hard-code empty live Effects (`Effect.succeed(empty)`). Say **fixtures removed / empty states**, not “wired to live data”:

1. Automations
2. Gateway
3. Memory
4. Sessions
5. Settings
6. Skills

Do not fake live session/memory backends in the W1 honesty pass.
