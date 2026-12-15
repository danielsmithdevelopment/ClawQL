# Behavioral staging compose

Disposable **prod-shaped** stack for ClawQL Cloud behavioral Launch tests in GitHub Actions.

Agents and developer VMs never receive live keys — optional Stripe/provider
tokens stay in GHA repo secrets (dispatch/schedule only). Infra smoke uses
throwaway defaults below (no GitHub Environment required).

## What boots today (default)

| Service  | Port(s)           | Notes                                       |
| -------- | ----------------- | ------------------------------------------- |
| Postgres | `15432`           | user `clawql_owner` / password `clawql_owner_pw`; least-privilege app roles |
| NATS     | `15422` / `18422` | JetStream (`-js`) + monitor                 |
| Vault    | `18200`           | `-dev` root token `behavioral-staging-root` |

## Profiles (follow-up)

| Profile    | Purpose                                                   |
| ---------- | --------------------------------------------------------- |
| `console`  | Production dashboard image — **no** `CLAWQL_E2E_HARNESS`  |
| `gateway`  | Production MCP/gateway image                              |
| `supabase` | Local Supabase (CLI-in-Docker) for AUTH-* IdP round-trips |

## Vault paths (required)

KV v2 mount `secret`:

| Path                                    | Purpose                      |
| --------------------------------------- | ---------------------------- |
| `clawql/staging/orgs/org-a/connections` | Org A connection secrets     |
| `clawql/staging/orgs/org-b/connections` | Org B connection secrets     |
| `clawql/providers`                      | Shared provider placeholders |

Policies: `clawql-staging-org-a-read`, `clawql-staging-org-b-read` (see `vault/policies/`).

## Local smoke

Requires Docker Compose:

```bash
bash apps/dashboard/e2e-cloud/compose/behavioral-staging/scripts/smoke.sh
```

Optional Stripe test key (never `sk_live_`):

```bash
export STRIPE_TEST_SECRET_KEY=sk_test_…   # human-held; do not commit
bash apps/dashboard/e2e-cloud/compose/behavioral-staging/scripts/smoke.sh
```

## Docs

Full architecture + GHA secret names: [`docs/release/behavioral-staging-ci.md`](../../../../../docs/release/behavioral-staging-ci.md).
