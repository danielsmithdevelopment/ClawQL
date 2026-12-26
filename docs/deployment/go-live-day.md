# Ontologiql Cloud go-live day

Ordered checklist for staging validation, production deploy, and rollback. **Do not run production steps until Daniel approves the staging digest.**

## Before DNS

1. Confirm staging matches production chart values (managed multi-tenant, origins, state database URL, passkey RP ID, NATS TLS).
2. Run `ontologiql state migrate --from-files --dry-run` against staging with a throwaway database; fix any hash mismatches.
3. Deploy the signed console image to staging by digest (see `.github/workflows/deploy-console.yml`).
4. On staging, run T22 Part 1 journey checks: sign-up, add a model key, pair a computer, one Agent Chat turn.

## Deploy (production)

1. Approve the `production` GitHub environment for the workflow run that passed staging.
2. Workflow deploys the **same image digest** tested on staging.
3. Run post-deploy smoke: sign-in, Agent Chat cloud-model turn, runner connection count in monitoring.
4. Point `ontologiql.com`, `cloud.ontologiql.com`, and `docs.ontologiql.com` per T41 DNS runbook.

## Rollback

1. Re-deploy the previous production image digest from the last green `deploy-console` run.
2. If a schema migration ran, confirm it was additive only; otherwise restore Postgres from last continuous backup before retrying.
3. Re-run sign-in and Agent Chat smoke on the rolled-back digest.

## Undo DNS

Keep TTL low until stable. Revert Cloudflare/origin records to the prior addresses documented in T41; expect propagation within one TTL window.
