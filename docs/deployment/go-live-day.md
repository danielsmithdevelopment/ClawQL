# Go-live day

Hosted gateway startup needs NATS. Set `NATS_URL` or `CLAWQL_NATS_URL` to a `tls://` or `wss://` address, and set NATS credentials with `CLAWQL_NATS_USER` and `CLAWQL_NATS_PASS`, or `CLAWQL_NATS_TOKEN`, or `CLAWQL_NATS_CREDS_FILE`. Do not set `CLAWQL_NATS_ALLOW_INSECURE` on a hosted deployment. That flag is only for the journey and staging compose stacks, which use a local `nats://` server with no login.

## Billing (live Stripe)

Agents must not run live mode. Only Daniel runs live Stripe setup.

T33 cannot finish until Daniel approves T48 prices. Until then the price file has no paid plans, checkout is off, and `scripts/ops/stripe-setup.mjs` creates nothing.

Hosted ClawQL deployments set `CLAWQL_HOSTED_BILLING=1`. A self-hosted console may set `CLAWQL_MANAGED_ORG_ID` without turning billing rules on.

The Stripe test-clock lifecycle runs only from the manual GitHub Actions job **Stripe test clock lifecycle**. That job reads `STRIPE_TEST_SECRET_KEY` from the `behavioral-staging` Environment, and only the key-check step and the test step receive it. Agents never see the key. After advancing the clock, the runner waits until the clock status is `ready` before cancelling the subscription, then sends the Stripe objects through the ClawQL webhook and checks the org's access. T33 step 5 stays not done until that job has run.

## Before live

1. Confirm Stripe live account checks, bank details, and tax settings (Part E item 2).
2. Confirm product names: **Ontologiql**, company **Pragmatic Vectors LLC**, card statement `ONTOLOGIQL`.
3. After T48 approval, put the approved plans in `packages/clawql-payments/src/plans/stripe-prices.json`. Do not invent prices before that.
4. Preview catalog: `node scripts/ops/stripe-setup.mjs`.

## Live catalog (Daniel only)

```bash
export STRIPE_SECRET_KEY=sk_live_...
node scripts/ops/stripe-setup.mjs --apply --live
```

Type `LIVE` when asked. Copy printed price ids into the price file or production env. Live setup waits for T48.

## After cancel or failed payment

- `past_due`: warn; Stripe retries; console stays writable.
- When retries end, Stripe must cancel the subscription (Dashboard → Settings → Billing → Subscriptions and emails → Manage failed payments → cancel the subscription). The same 90 days start.
- Then the organization is read-only for 90 days. Export stays available. Reminder emails go on day 1, day 60 and day 83.
- Paying again restores everything.
- Deletion uses T35's list. Do not turn deletion on until T35 is merged. If the day 83 reminder could not be sent, do not delete; alert Daniel.

## Do not

- Do not run `--live` from an agent.
- Do not add Ontologiql Local sales text until Daniel says how Local is sold.
- Do not meter customer model usage.
- Do not claim T33 is done before T48 is approved.
