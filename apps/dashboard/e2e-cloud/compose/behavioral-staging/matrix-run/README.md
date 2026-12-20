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

`boot-matrix.sh` starts Postgres, NATS, and Vault, seeds them, starts the IdP
and provider mocks, then starts inference, the production console on
`127.0.0.1:13040`, and the gateway on `127.0.0.1:18080`. It generates a local
connection-secrets key under `.behavioral-staging-runtime/`. That key, JWTs,
and runtime databases are not committed.

`run-matrix.sh` runs the saved scripts in the order used on December 16, 2026:

1. `run-matrix.mjs`
2. `continue-matrix.mjs`
3. `expand-runnable.mjs`
4. `fourth-pass.mjs`
5. `remainder-matrix.mjs` through `remainder6.mjs`
6. `ops09-load.mjs` and `passkey-probe.mjs`
7. Witness scripts under `witnesses/`

Results land in `.behavioral-staging-evidence/_staging/run-results.json`.
Override the evidence directory with `CLAWQL_BEHAVIORAL_EVIDENCE`.
Before those files are kept, `run-matrix.sh` masks `cookies=`, `Bearer …`,
and JWT-shaped `eyJ…` values, then writes `baseline-diff.md` against
`baseline/run-results.json`.

## Last saved baseline

`baseline/run-results.json` is the December 16, 2026 recount: 198 pass, 6 fail,
6 blocked, 1 deferred, of 211 rows. Cookie and token values in the notes are
masked. That baseline predates VLT-21, VLT-22, and VLT-23, and it counted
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

TEAM-14 removes Max from Org A and leaves that membership in `left`. A later
row that needs Max as a member fails with 401 until Max is invited and accepts
again. Restore Max after TEAM-14, or run member rows before that removal.

VLT-17 seals the throwaway Vault and then unseals it. Set `VAULT_UNSEAL_KEY`
from that Vault's unseal key before `run-matrix.sh`. The key is not stored in
the repo. Vault `-dev` starts unsealed; capture the key only if this stack
was initialized with one.
