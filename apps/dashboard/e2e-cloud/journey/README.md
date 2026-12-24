# Launch journey (T22)

Automated customer journey against the **production** console and gateway images.

## Rules

- `CLAWQL_E2E_HARNESS`, `CLAWQL_MANAGED_AUTH_MOCK` and `CLAWQL_DESKTOP_MANAGED_FIXTURE` must be unset.
- `/api/e2e/*` must return 404.
- Only the model provider, GitHub, Google and the push service are faked.
- The runner is a separate container with **no published ports**.
- A step is `pass` only when its assertions ran and succeeded. Unrun steps are `not_run`. This suite never records a pass for a step it did not execute.

## Run

```bash
bash apps/dashboard/e2e-cloud/journey/boot.sh
node apps/dashboard/e2e-cloud/journey/run.mjs
```

Sign-up needs a real identity provider and Stripe test mode:

- `NEXT_PUBLIC_SUPABASE_URL`
- `NEXT_PUBLIC_SUPABASE_ANON_KEY`
- `STRIPE_TEST_SECRET_KEY`

Without those, step 1 fails. Later steps stay `not_run`.

Results: `apps/dashboard/e2e-cloud/journey/results/stage-1.json`.

Manual checklist for Daniel: [`docs/release/launch-journey-manual.md`](../../../../docs/release/launch-journey-manual.md).
