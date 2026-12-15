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

| Component            | Status        | Detail                                                                                                                                                                                            |
| -------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Postgres 16          | **Runnable**  | Port `15432`; roles `clawql_worm_app` / `clawql_pending_app`                                                                                                                                      |
| NATS JetStream       | **Runnable**  | Client `15422`, monitor `18422` (same pattern as multi-gateway compose)                                                                                                                           |
| Vault `-dev`         | **Runnable**  | Port `18200`; seed writes Org A/B connection paths + policies                                                                                                                                     |
| Org seed artifacts   | **Stub**      | Ana (billing admin) + Max (member) on Org A; Bo on Org B — fingerprints in logs, secrets only in `orgs.secrets.json`                                                                              |
| Smoke matrix dirs    | **Runnable**  | `AUTH-09`, `SEC-07`, `HOME-01`, `AUD-03` evidence under `evidence/<ID>/`                                                                                                                          |
| Console (prod image) | **Optional**  | `workflow_dispatch` input `build_console` — `NODE_ENV=production`, `CLAWQL_CONSOLE_SURFACE=managed`, `CLAWQL_MANAGED_MULTI_TENANT=1`, `CLAWQL_CLIENT_IP_SOURCE=none`, **no** `CLAWQL_E2E_HARNESS` |
| Gateway image        | **Follow-up** | Compose profile `gateway`                                                                                                                                                                         |
| Supabase local       | **Follow-up** | Compose profile `supabase` (CLI-in-Docker) for full AUTH-*                                                                                                                                        |

### Harness rule

Under test, `CLAWQL_E2E_HARNESS` must be **unset**. The workflow fails if any `/api/e2e/*` returns non-404 when the console profile is up. Production Dockerfile already strips `src/app/api/e2e` before `next build`.

Do **not** use Acme fixture worlds as Pass-when for empty-org HOME checks.

## Required GitHub Actions secrets (humans only)

Store these on the GitHub **Environment** named `behavioral-staging` (with required
reviewers), **not** as bare repository secrets. Create a second Environment
`behavioral-staging-pr` with **no** secrets and no required reviewers for
`pull_request` infra smokes. Same-repo PRs that edit the workflow then cannot
materialize billing/provider secrets without environment approval.

Documented **names** — do not invent or commit values. Prefer throwaway provider
accounts with the smallest scopes for GitHub/Slack test tokens.

| Secret                   | Required for                   | Notes                                                                                               |
| ------------------------ | ------------------------------ | --------------------------------------------------------------------------------------------------- |
| `STRIPE_TEST_SECRET_KEY` | Billing / Stripe matrix rows   | **Test-mode only** (`sk_test_…`). Workflow **refuses** to start if the value looks like `sk_live_`. |
| `GITHUB_TEST_TOKEN`      | Optional VLT / connection rows | Later; seeded into Org A/B Vault paths when present                                                 |
| `SLACK_TEST_TOKEN`       | Optional                       | Later                                                                                               |
| `GOOGLE_TEST_*`          | Optional                       | Later (document concrete names when wiring Google rows)                                             |

Infra smoke (Postgres / NATS / Vault / org stubs) runs even when Stripe is unset. Billing assertions must skip or fail closed until `STRIPE_TEST_SECRET_KEY` is added by a human.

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
| `CLAWQL_CONSOLE_ORIGIN`       | Workflow console URL (e.g. `http://127.0.0.1:13040`) |
| `CLAWQL_CLIENT_IP_SOURCE`     | `none` (no Cloudflare in CI)                         |
| `CLAWQL_E2E_HARNESS`          | **absent**                                           |

## Adding matrix rows

1. Append an object to `apps/dashboard/e2e-cloud/compose/behavioral-staging/matrix/smoke-ids.json`.
2. Ensure the smoke / workflow step creates `evidence/<ID>/result.json` (and any screenshots under that directory).
3. Prefer product witnesses over harness arrange. Catalog Nightly IDs (`SEC-07`, `AUD-03`, …) stay catalog-owned until the console/gateway profiles exercise them for real.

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

- `workflow_dispatch` (optional `build_console`)
- `pull_request` path filter on staging compose / workflow / this doc
- Nightly schedule (infra skeleton)

## Related

- Cloud E2E compose (Keycloak + multi-gateway): `apps/dashboard/e2e-cloud/compose/`
- Anti-demo empty-org gate: `.github/workflows/console-anti-demo.yml`
- Production `/api/e2e/*` strip: `apps/dashboard/Dockerfile` + CI dashboard docker smoke
