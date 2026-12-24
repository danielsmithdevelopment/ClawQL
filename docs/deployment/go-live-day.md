# Go-live day — billing (live Stripe)

Agents must not run live mode. Only Daniel runs live Stripe setup.

## Before live

1. Confirm Stripe live account checks, bank details, and tax settings (Part E item 2).
2. Confirm product names: **Ontologiql**, company **Pragmatic Vectors LLC**, card statement `ONTOLOGIQL`.
3. Confirm `packages/clawql-payments/src/plans/stripe-prices.json` still matches `CLAWQL_PLANS`.
4. Run `npm run check:pricing-catalog`.
5. Preview catalog: `node scripts/ops/stripe-setup.mjs`.

## Live catalog (Daniel only)

```bash
export STRIPE_SECRET_KEY=sk_live_...
node scripts/ops/stripe-setup.mjs --apply --live
```

Type `LIVE` when asked. Copy printed price ids into production env (`STRIPE_PRO_PRICE_ID`, `STRIPE_TEAM_PRICE_ID`).

## Live confirmation for BILL-11

BILL-11 in the test plan still asks for a Stripe **live** dashboard check that every public price exists. The CI check only proves the pricing page matches the price file. Daniel confirms live Stripe prices after the live setup.

## After a failed payment

- `past_due`: warn; Stripe retries; console stays writable.
- `unpaid`: organization is read-only. Data is not deleted. Export stays available at `/org/export`.

## Do not

- Do not run `--live` from an agent.
- Do not add Ontologiql Local sales text until Daniel says how Local is sold.
- Do not meter customer model usage.
