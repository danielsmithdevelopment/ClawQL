# Launch journey (T22)

Automated customer journey against the **production** console and gateway images.

Part 1 is not claimed as passing. Unrun steps stay `not_run`. Failed steps stay `fail`.

## Rules

- `CLAWQL_E2E_HARNESS`, `CLAWQL_MANAGED_AUTH_MOCK` and `CLAWQL_DESKTOP_MANAGED_FIXTURE` must be unset.
- `/api/e2e/*` must return 404.
- Only the model provider, GitHub, Google and the push service are faked.
- The runner is a separate container with **no published ports**. Pairing uses `https://console-tls` because T09 refuses `http://` cloud addresses.
- Until T48 is approved, sign-up uses the **internal** plan. If the product has no internal plan, step 1 fails closed. The journey does not invent a customer-facing free plan.
- A step is `pass` only when its assertions ran and succeeded. This suite never records a pass for a step it did not execute.

## CI

- Pull requests run only the guards and the boot check.
- Run the full journey by hand until Stage 1 is merged.
- After Stage 1 is merged, the full journey runs nightly (`schedule`) and on `workflow_dispatch`.

## Steps not written yet

These Part 1 steps are listed here because they are not written yet. They stay failing on purpose:

- step 13 — private document isolation (needs member B and T43)
- step 14 — audit-log failure injection (T45)
- step 16 — member removal
- step 17 — disk and database search after org delete
- step 20 — replay with two consoles and two gateways (T31)
- step 21 — deploy during the journey

## Run

```bash
bash apps/dashboard/e2e-cloud/journey/boot.sh
node apps/dashboard/e2e-cloud/journey/run.mjs
```

Boot check only:

```bash
CLAWQL_JOURNEY_BOOT_ONLY=1 node apps/dashboard/e2e-cloud/journey/run.mjs
```

Sign-up needs a real identity provider. The internal plan does not exist on current `main`; step 1 then fails closed and later steps stay `not_run`.

- `NEXT_PUBLIC_SUPABASE_URL`
- `NEXT_PUBLIC_SUPABASE_ANON_KEY`

Results: `apps/dashboard/e2e-cloud/journey/results/stage-1.json`.

Manual checklist for Daniel: [`docs/release/launch-journey-manual.md`](../../../../docs/release/launch-journey-manual.md). Leave every Result blank until that step has actually been run.
