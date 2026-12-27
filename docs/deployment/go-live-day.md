# Go-live day

Hosted gateway startup needs NATS. Set `NATS_URL` or `CLAWQL_NATS_URL` to a `tls://` or `wss://` address, and set NATS credentials with `CLAWQL_NATS_USER` and `CLAWQL_NATS_PASS`, or `CLAWQL_NATS_TOKEN`, or `CLAWQL_NATS_CREDS_FILE`. Do not set `CLAWQL_NATS_ALLOW_INSECURE` on a hosted deployment. That flag is only for the journey and staging compose stacks, which use a local `nats://` server with no login.

## Staging validation and deploy by digest (before DNS)

Do not run production steps until Daniel approves the staging digest.

1. Confirm staging matches production chart values (`manifests/charts/clawql-mcp/values-managed-production.yaml` plus staging overlay: managed multi-tenant, origins, state and pending database URL secrets, passkey RP ID, Vault address, NATS TLS with credentials, and no `CLAWQL_NATS_ALLOW_INSECURE`). See [`staging-environment.md`](./staging-environment.md).
2. Run `ontologiql state migrate --from-files --dry-run` against staging with a throwaway database and fix any count or hash mismatches.
3. Start `.github/workflows/deploy-console.yml` manually via `workflow_dispatch` (the workflow has no `push:` trigger):
   - Use `deploy_target=staging` to build **both** the console (`apps/dashboard/Dockerfile` -> `ghcr.io/danielsmithdevelopment/clawql-dashboard`) and gateway (`docker/Dockerfile` -> `ghcr.io/danielsmithdevelopment/clawql-mcp`) from the same commit, Trivy-scan and push both, sign both with Cosign keyless OIDC, and deploy both to `staging` in one Helm release by immutable `sha256:...` digests (`dashboard.image.digest` and `image.digest`).
   - Use `deploy_target=staging-and-production` (on `main`) when ready to hold the verified console and gateway digest pair at the protected `production` environment gate after staging passes.
4. Confirm the workflow's automatic post-deploy health checks pass on staging (`kubectl rollout status` on both console and gateway Deployments, live Deployment images match `ghcr.io/danielsmithdevelopment/clawql-dashboard@sha256:...` and `ghcr.io/danielsmithdevelopment/clawql-mcp@sha256:...`, console `GET /api/k8s/health` returns `200` with `syncAllowed: false`, console `GET /api/status` returns `200` with `console: true` and `ok: true`, console `GET /api/e2e/reset` returns `404`, and gateway `GET /healthz` returns `200` with `status: ok`). If any step fails on either workload, the workflow rolls back the Helm release automatically to the last deployed revision.
5. On staging, run the T22 Part 1 journey checks: sign-up, add a model key, pair a computer, and complete one Agent Chat turn.

## Production deploy (Daniel approval required)

1. Approve the protected `production` GitHub environment for the `deploy-console.yml` run whose staging digests passed T22 Part 1.
2. Confirm the workflow verifies both Cosign signatures and deploys the **same console and gateway `sha256:...` image digests** tested on staging, then passes rollout status and health checks (console `/api/k8s/health`, `/api/status`, `/api/e2e/reset` returning `404`, and gateway `/healthz`).
3. Run post-deploy smoke on production: sign-in, Agent Chat cloud-model turn, and runner connection count in monitoring.
4. Point `ontologiql.com`, `cloud.ontologiql.com`, and `docs.ontologiql.com` per the T41 DNS runbook.

## Rollback

1. If a rollout or post-deploy health check fails for either console or gateway during `.github/workflows/deploy-console.yml`, `scripts/deploy/deploy-console-helm.sh` automatically runs `helm rollback` to the previous deployed Helm revision and fails the job.
2. To roll back manually after a deploy has completed, start `.github/workflows/deploy-console.yml` via `workflow_dispatch` on `main` with `deploy_target=production-rollback`, `image_digest=sha256:<previous-console-digest>`, and `gateway_image_digest=sha256:<previous-gateway-digest>` from the last green `deploy-console` run, then approve the `production` environment.
3. Confirm any database schema change was additive only; if not, restore Postgres from the last continuous backup before retrying.
4. Re-run sign-in, `/api/k8s/health`, `/api/status`, gateway `/healthz`, and Agent Chat smoke on the rolled-back digests.

## Undo DNS

1. Keep DNS TTL low until production is stable.
2. Revert the Cloudflare and origin records for `ontologiql.com`, `cloud.ontologiql.com`, and `docs.ontologiql.com` to the prior addresses documented in the T41 DNS runbook.
3. Expect propagation within one TTL window and verify traffic resolves back to the previous target before closing the incident.

## Billing (live Stripe)

Agents must not run live mode. Only Daniel runs live Stripe setup.

T33 cannot finish until Daniel approves T48 prices. Until then the price file has no paid plans, checkout is off, and `scripts/ops/stripe-setup.mjs` creates nothing.

Hosted ClawQL deployments set `CLAWQL_HOSTED_BILLING=1`. A self-hosted console may set `CLAWQL_MANAGED_ORG_ID` without turning billing rules on.

The Stripe test-clock lifecycle runs only from the manual GitHub Actions job **Stripe test clock lifecycle**. That job reads `STRIPE_TEST_SECRET_KEY` from the `behavioral-staging` Environment, and only the key-check step and the test step receive it. Agents never see the key. After advancing the clock, the runner waits until the clock status is `ready` before cancelling the subscription, then sends the Stripe objects through the ClawQL webhook and checks the org's access. T33 step 5 stays not done until that job has run.

## Before live

1. Start with a fresh database before launch (no legacy unencrypted audit rows).
2. Confirm Stripe live account checks, bank details, and tax settings (Part E item 2).
3. Confirm product names: **Ontologiql**, company **Pragmatic Vectors LLC**, card statement `ONTOLOGIQL`.
4. After T48 approval, put the approved plans in `packages/clawql-payments/src/plans/stripe-prices.json`. Do not invent prices before that.
5. Preview catalog: `node scripts/ops/stripe-setup.mjs`.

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
