# Staging environment (T30b)

Staging must mirror production topology with **separate** Postgres, Vault, Supabase sign-in, and Stripe test mode. Never copy production customer data into staging.

## Required configuration

- `CLAWQL_CONSOLE_SURFACE=managed`, `CLAWQL_MANAGED_MULTI_TENANT=1`, `CLAWQL_HOSTED_BILLING=1`
- Dedicated `CLAWQL_STATE_DATABASE_URL`, `CLAWQL_STATE_SYSTEM_DATABASE_URL`, and `CLAWQL_PENDING_DATABASE_URL` (all via `secretKeyRef`, never plaintext values)
- `CLAWQL_CONSOLE_ORIGIN` and `CLAWQL_PASSKEY_RP_ID` for the staging host
- Shared persistent `CLAWQL_HOME` volume (`dashboard.home.existingClaim`) mountable by both console and gateway pods with matching UID/GID `1000`
- NATS over TLS (`tls://` or `wss://`) with credentials via `secretKeyRef` (never set `CLAWQL_NATS_ALLOW_INSECURE`)
- Stripe test keys and webhook endpoint pointed at staging

## GitHub Environments (`staging` and `production`)

`.github/workflows/deploy-console.yml` is triggered **only** by manual `workflow_dispatch` (there is no `push:` trigger) so pushes to `main` never auto-create unprotected environments. Before running it, configure the `staging` and protected `production` (required reviewer: Daniel) GitHub Environments with:

- **Secrets:**
  - `KUBECONFIG_B64` (required): base64-encoded kubeconfig scoped to the target cluster/namespace.
  - `HELM_VALUES_YAML` or `HELM_VALUES_B64` (required for initial install; optional on subsequent upgrades if reusing existing release values): environment-specific Helm overlay applied on top of `manifests/charts/clawql-mcp/values-managed-production.yaml`.
- **Variables:**
  - `CONSOLE_URL` (recommended): public base URL of the console (for example `https://staging.ontologiql.com` or `https://cloud.ontologiql.com`). When omitted, `scripts/deploy/deploy-console-helm.sh` probes the dashboard Service over `kubectl port-forward`.
  - `HELM_RELEASE` (optional, default `clawql`)
  - `KUBE_NAMESPACE` (optional, default `clawql`)
  - `DASHBOARD_DEPLOYMENT` / `DASHBOARD_SERVICE` (optional; discovered automatically by Helm release labels when omitted)
  - `ROLLOUT_TIMEOUT` (optional, default `5m`)

## Deploy flow

Start `.github/workflows/deploy-console.yml` manually with `workflow_dispatch`:

1. **Build, scan, push, and sign once (`build` job):**
   - Builds `apps/dashboard/Dockerfile` into a local multi-arch OCI layout (`linux/amd64,linux/arm64`), scans it with Trivy (`HIGH,CRITICAL`), pushes the exact scanned bytes to `ghcr.io/danielsmithdevelopment/clawql-dashboard` via `skopeo`, signs the immutable digest with Cosign v2 keyless OIDC (`--recursive`), and verifies the signature.
   - If an operator supplies `image_digest`, it is passed strictly via `env:`, validated against `^sha256:[0-9a-f]{64}$`, and verified with `cosign verify` before any deploy step runs.
2. **Deploy to `staging` by digest (`staging` job):**
   - Runs `scripts/deploy/deploy-console-helm.sh` with `dashboard.image.digest=sha256:...` (rendering `ghcr.io/danielsmithdevelopment/clawql-dashboard@sha256:...`), waits for `kubectl rollout status`, verifies the live Deployment image digest, and probes `/api/k8s/health` (`200`, `syncAllowed: false`), `/api/status` (`200`, `console: true`, `ok: true`), and `/api/e2e/reset` (`404`).
   - Any failed upgrade, rollout, digest check, or health check automatically triggers `helm rollback` to the previous deployed revision.
3. **Promote the same digest to `production` (`production` job):**
   - Runs only on `main` when `deploy_target=staging-and-production` (after `staging` succeeds and T22 Part 1 checks pass) or `deploy_target=production-rollback` (with an explicit verified `image_digest`), gated by manual approval on the protected `production` GitHub Environment.
   - Re-verifies the Cosign signature and deploys the exact same `sha256:...` digest with the same rollout checks, health checks, and automatic rollback.
