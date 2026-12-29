# Behavioral staging CI (disposable Launch environment)

Throwaway **prod-shaped** stack per GitHub Actions run for ClawQL Cloud behavioral Launch tests. Agents and developer VMs do **not** receive live keys.

`cloud.clawql.com` remains for the final ChatGPT / identity-provider / DNS / load pass only.

## Architecture

```text
┌──────────────────────── GHA job (ephemeral) ────────────────────────┐
│  Postgres (WORM + pending)  NATS JetStream  Vault -dev              │
│  [optional] production console image  [optional] gateway / Supabase │
│  seed orgs → evidence/AUTH-09|HOME-01|SEC-07|AUD-03/                │
└─────────────────────────────────────────────────────────────────────┘
```

Compose root:

`apps/dashboard/e2e-cloud/compose/behavioral-staging/`

Workflow:

`.github/workflows/behavioral-staging.yml`

### What boots today

| Component            | Status        | Detail                                                                                                                                                                                                                       |
| -------------------- | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Postgres 16          | **Runnable**  | Port `15432`; roles `clawql_worm_app` / `clawql_pending_app`                                                                                                                                                                 |
| NATS JetStream       | **Runnable**  | Client `15422`, monitor `18422` (same pattern as multi-gateway compose)                                                                                                                                                      |
| Vault `-dev`         | **Runnable**  | Port `18200`; seed writes Org A/B connection paths + policies                                                                                                                                                                |
| Org seed artifacts   | **Stub**      | Ana (billing admin) + Max (member) on Org A; Bo on Org B — fingerprints in logs, secrets only in `orgs.secrets.json`                                                                                                         |
| Smoke matrix dirs    | **Runnable**  | `AUTH-09`, `SEC-07`, `HOME-01`, `AUD-03` evidence under `evidence/<ID>/`                                                                                                                                                     |
| Console (prod image) | **Optional**  | `workflow_dispatch` input `build_console` — `NODE_ENV=production`, `CLAWQL_CONSOLE_SURFACE=managed`, `CLAWQL_MANAGED_MULTI_TENANT=1`, `CLAWQL_HOSTED_BILLING=1`, `CLAWQL_CLIENT_IP_SOURCE=none`, **no** `CLAWQL_E2E_HARNESS` |
| Gateway image        | **Follow-up** | Compose profile `gateway`                                                                                                                                                                                                    |
| Supabase local       | **Follow-up** | Compose profile `supabase` (CLI-in-Docker) for full AUTH-*                                                                                                                                                                   |

### Harness rule

Under test, `CLAWQL_E2E_HARNESS` must be **unset**. The workflow fails if any `/api/e2e/*` returns non-404 when the console profile is up. Production Dockerfile already strips `src/app/api/e2e` before `next build`.

Do **not** use Acme fixture worlds as Pass-when for empty-org HOME checks.

## Throwaway defaults (`pull_request` — no Environment)

PR infra smoke uses committed test-only credentials and does **not** attach a
GitHub Environment, so PRs are not blocked on reviewer approval:

| Service   | Credential                        | Value                              |
| --------- | --------------------------------- | ---------------------------------- |
| Postgres  | user / password                   | `clawql_owner` / `clawql_owner_pw` |
| Vault     | `-dev` root token                 | `behavioral-staging-root`          |
| Providers | GitHub / Slack when secrets unset | `PLACEHOLDER_*` in Vault           |

## Environment secrets (`workflow_dispatch` / `schedule` only)

Real test secrets live **only** in the GitHub Environment `behavioral-staging`
with a **required reviewer**. That Environment is attached to the job for
`workflow_dispatch` and `schedule` — not for `pull_request`.

Do **not** configure these as repository secrets. Repository secrets are
readable by any same-repo branch workflow; an Environment with a required
reviewer is the real gate even if a branch rewrites the workflow YAML.

Prefer throwaway provider accounts with the smallest scopes. Do not invent or
commit values.

| Secret                   | Required for                   | Notes                                                                                               |
| ------------------------ | ------------------------------ | --------------------------------------------------------------------------------------------------- |
| `STRIPE_TEST_SECRET_KEY` | Billing / Stripe matrix rows   | **Test-mode only** (`sk_test_…`). Workflow **refuses** to start if the value looks like `sk_live_`. |
| `GITHUB_TEST_TOKEN`      | Optional VLT / connection rows | Seeded into Org A/B Vault paths when present                                                        |
| `SLACK_TEST_TOKEN`       | Optional                       | Later                                                                                               |
| `GOOGLE_TEST_*`          | Optional                       | Later (document concrete names when wiring Google rows)                                             |

Infra smoke (Postgres / NATS / Vault / org stubs) runs on PRs even when the
Environment has no secrets yet. Billing assertions must skip or fail closed
until `STRIPE_TEST_SECRET_KEY` is added to the Environment by a human.

Never print secret values in logs. Seed scripts emit fingerprints / redacted previews only.
`*.secrets.json` under the evidence dir is stripped before artifact upload.

## Vault paths

KV v2 mount `secret`:

| Path                                    | Purpose                                                 |
| --------------------------------------- | ------------------------------------------------------- |
| `clawql/staging/orgs/org-a/connections` | Org A connection secrets (Ana/Max tenant)               |
| `clawql/staging/orgs/org-b/connections` | Org B connection secrets (Bo)                           |
| `clawql/providers`                      | Shared provider placeholders (same shape as production) |

Policies (seeded in `-dev`):

- `clawql-staging-org-a-read`
- `clawql-staging-org-b-read`

## Console / gateway env (when profiles are enabled)

| Variable                      | Value                                                |
| ----------------------------- | ---------------------------------------------------- |
| `NODE_ENV`                    | `production`                                         |
| `CLAWQL_CONSOLE_SURFACE`      | `managed`                                            |
| `CLAWQL_MANAGED_MULTI_TENANT` | `1`                                                  |
| `CLAWQL_HOSTED_BILLING`       | `1`                                                  |
| `CLAWQL_CONSOLE_ORIGIN`       | Workflow console URL (e.g. `http://127.0.0.1:13040`) |
| `CLAWQL_CLIENT_IP_SOURCE`     | `none` (no Cloudflare in CI)                         |
| `CLAWQL_E2E_HARNESS`          | **absent**                                           |

## Adding matrix rows

1. Append an object to `apps/dashboard/e2e-cloud/compose/behavioral-staging/matrix/smoke-ids.json`.
2. Ensure the smoke / workflow step creates `evidence/<ID>/result.json` (and any screenshots under that directory).
3. Prefer product witnesses over harness arrange. Catalog Nightly IDs (`SEC-07`, `AUD-03`, …) stay catalog-owned until the console/gateway profiles exercise them for real.

## Full matrix schedule

The 200+ row behavioral matrix is not a pull-request merge gate. Pull requests
still run the infra smoke only.

The full matrix runs:

- Nightly on `main`, through Environment `behavioral-staging`.
- `workflow_dispatch` with `run_matrix`.
- Before a release candidate: dispatch `.github/workflows/behavioral-matrix-rc.yml`.

Each full-matrix job masks token-shaped values in the evidence, then writes the
pass/fail diff against `matrix-run/baseline/run-results.json` to the Actions job
summary and uploads the masked results.

A script that stops does not stop the later ones. The job still fails when a
script stopped, a tool was missing, or a row that passed in the baseline fails
now. Rows the scripts cannot check are `blocked`, never `pass`.

The same nightly schedule runs the console specs under
`apps/dashboard/e2e-cloud/specs/nightly/` in the job **Nightly console specs**.
They use the e2e harness on a dev server, need no Environment, and do not run on
pull requests.

When a nightly run on `main` fails, `.github/workflows/nightly-failure-issue.yml`
opens one issue assigned to the repository owner. While that issue is open, later
failures replace its text and send no new notification. Close it once a night
passes.

A deliberate local rerun uses the same scripts:

Plan: [`cloud-behavioral-test-plan.md`](cloud-behavioral-test-plan.md)

```bash
bash apps/dashboard/e2e-cloud/compose/behavioral-staging/matrix-run/boot-matrix.sh
bash apps/dashboard/e2e-cloud/compose/behavioral-staging/matrix-run/run-matrix.sh
```

See `apps/dashboard/e2e-cloud/compose/behavioral-staging/matrix-run/README.md`.
VLT-21, VLT-22, and VLT-23 are in the plan and do not have runner scripts yet.

## Local run (Docker available)

```bash
# Infra + Vault seed + org stubs + evidence dirs
bash apps/dashboard/e2e-cloud/compose/behavioral-staging/scripts/smoke.sh

# Optional: Stripe test key from your own test account (never commit)
export STRIPE_TEST_SECRET_KEY=sk_test_…
bash apps/dashboard/e2e-cloud/compose/behavioral-staging/scripts/smoke.sh
```

Optional full console (heavy — mirrors GHA `build_console`):

```bash
docker build -f apps/dashboard/Dockerfile -t clawql-dashboard:behavioral-staging .
export CLAWQL_STAGING_CONSOLE_IMAGE=clawql-dashboard:behavioral-staging
export CLAWQL_CONSOLE_ORIGIN=http://127.0.0.1:13040
docker compose -f apps/dashboard/e2e-cloud/compose/behavioral-staging/docker-compose.yml \
  --profile console up -d
CLAWQL_CONSOLE_ORIGIN=http://127.0.0.1:13040 \
  bash apps/dashboard/e2e-cloud/compose/behavioral-staging/scripts/assert-e2e-404.sh
```

## Triggers

- `workflow_dispatch` (optional `build_console`, optional `run_matrix`)
- `workflow_call` from the release-candidate matrix workflow
- `pull_request` path filter on staging compose / workflow / this doc / the behavioral plan
- Nightly schedule on `main`: infra smoke, the nightly console specs, and the full matrix through `behavioral-staging`

## Related

- Cloud E2E compose (Keycloak + multi-gateway): `apps/dashboard/e2e-cloud/compose/`
- Anti-demo empty-org gate: `.github/workflows/console-anti-demo.yml`
- Production `/api/e2e/*` strip: `apps/dashboard/Dockerfile` + CI dashboard docker smoke
