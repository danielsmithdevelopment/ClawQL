# On-demand behavioral matrix

This directory is the saved runner for the ClawQL Cloud behavioral test plan.
Pull-request CI stays on the infra smoke. The full matrix runs nightly on
`main`, on workflow dispatch with `run_matrix`, and from
`.github/workflows/behavioral-matrix-rc.yml` before a release candidate.
Those runs use the `behavioral-staging` environment and write the baseline
diff to the Actions job summary.

The plan is [`docs/release/cloud-behavioral-test-plan.md`](../../../../../../docs/release/cloud-behavioral-test-plan.md).

## Rebuild in a new checkout

From the repository root:

```bash
bash apps/dashboard/e2e-cloud/compose/behavioral-staging/matrix-run/boot-matrix.sh
bash apps/dashboard/e2e-cloud/compose/behavioral-staging/matrix-run/run-matrix.sh
```

`boot-matrix.sh` starts Postgres, NATS, and Vault, seeds them, starts the
identity-provider, Stripe, OAuth, provider, inference, and document-converter
mocks, then starts inference, the marketing site's static export on
`127.0.0.1:13001`, the production console on `localhost:13040`, and the gateway
on `127.0.0.1:18080`. It needs Docker, Node, npm, curl, openssl, and python3,
and nothing else on the host.

`seed-product.mjs` creates Org A (Ana and Max) and Org B (Bo) with an active
subscription, mints the sign-in tokens the scripts use, and writes the SEC-11
note. Keys, tokens, and runtime databases stay under
`.behavioral-staging-runtime/` and are not committed.

The console runs with `NODE_ENV=production`, so the product refuses
`STRIPE_API_BASE`. `stripe-mock-preload.cjs` stands in for the network and sends
requests for `api.stripe.com` to the mock. `stripe-prices.staging.json` opens
the throwaway `pro` and `team` plans, because the product price file has none.

`run-matrix.sh` calls `run-scripts.mjs`, which holds the script list in the
order used on December 16, 2026.

- Each row is saved when it is recorded.
- A script that stops does not stop the next one. Rows it did not reach become
  `blocked`, even if an earlier script scored them.
- A missing host tool blocks the rows that need it.
- A row with no assertion in the scripts is `blocked` with that reason. It is
  never a pass.
- `run-matrix.sh` exits 1 when a script stopped, a check could not run, or a row
  that passed in the baseline fails now.

Results land in `.behavioral-staging-evidence/_staging/run-results.json`, with
`script-status.json`, `problems.jsonl`, and one log per script next to it.
Override the evidence directory with `CLAWQL_BEHAVIORAL_EVIDENCE`. Before those
files are kept, `mask-results.mjs` masks tokens in every text file and removes
`*.secrets.json` and exported zips. `baseline-diff.md` compares the run with
`baseline/run-results.json`.

Run part of the list with
`node run-scripts.mjs remainder2.mjs remainder3.mjs`. The runner's own tests need
no stack: `node --test matrix-run.test.mjs`.

## Last saved baseline

`baseline/run-results.json` is the December 16, 2026 recount: 198 pass, 6 fail,
6 blocked, 1 deferred, of 211 rows. Cookie and token values in the notes are
masked. It was recorded by hand on a VM, and some of its passes had no script
or no assertion. That baseline predates VLT-21, VLT-22, and VLT-23, and it counted
VLT-05 before the Google Workspace MCP requirement.

## What is not in this pack

- Live Stripe credentials, a production cluster, and a human support inbox.
- Scripts for VLT-21, VLT-22, and VLT-23. Those rows are in the plan and still
  need witnesses.
- Scripts for the Agent Chat rows (ACR, ACK, ACC, ACG, ACS, ACB, ACT, ACD,
  ACW, ACI, ACX, ACM, ACH, ACO). Those Launch rows are walked on the
  production build and are not scored by this runner.
- Walkthrough videos and screenshots from the previous VM. The scripts can
  record new evidence on the next run.

Do not set `CLAWQL_E2E_HARNESS` while the matrix is running.

TEAM-14 removes Max from Org A and then invites him back, because later rows need
him as a member.

VLT-17 seals the throwaway Vault and then unseals it. `boot-matrix.sh` reads the
unseal key that Vault `-dev` prints at start. For another Vault, set
`VAULT_UNSEAL_KEY`. Without a key the row is blocked and Vault is not sealed.
