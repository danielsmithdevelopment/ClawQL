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
  - `GATEWAY_URL` (optional): reachable base URL for the gateway `/healthz` check. When omitted, `scripts/deploy/deploy-console-helm.sh` probes the gateway Service over `kubectl port-forward`.
  - `HELM_RELEASE` (optional, default `clawql`)
  - `KUBE_NAMESPACE` (optional, default `clawql`)
  - `DASHBOARD_DEPLOYMENT` / `DASHBOARD_SERVICE` and `GATEWAY_DEPLOYMENT` / `GATEWAY_SERVICE` (optional; discovered automatically by Helm release labels when omitted)
  - `ROLLOUT_TIMEOUT` (optional, default `5m`)

## Deploy flow

Start `.github/workflows/deploy-console.yml` manually with `workflow_dispatch`:

1. **Build, scan, push, and sign both images from the same commit (`build-console`, `build-gateway`, `build`):**
   - Builds **both** the console (`apps/dashboard/Dockerfile` -> `ghcr.io/danielsmithdevelopment/clawql-dashboard`) and the gateway (`docker/Dockerfile` `--target runtime` -> `ghcr.io/danielsmithdevelopment/clawql-mcp`) from the exact same commit into local multi-arch OCI layouts (`linux/amd64,linux/arm64`), scans both with Trivy (`HIGH,CRITICAL`), pushes the exact scanned bytes via `skopeo`, signs both immutable digests with Cosign v2 keyless OIDC (`--recursive`), and verifies both signatures.
   - If an operator supplies pre-built digests (`image_digest` and `gateway_image_digest`), both must be provided together so console and gateway stay aligned; both are passed strictly via `env:`, validated against `^sha256:[0-9a-f]{64}$`, and verified with `cosign verify` before any deploy step runs.
2. **Deploy console and gateway together to `staging` by digest (`staging` job):**
   - Runs `scripts/deploy/deploy-console-helm.sh` in one atomic Helm release with `dashboard.image.digest=sha256:...` and `image.digest=sha256:...` (rendering `ghcr.io/danielsmithdevelopment/clawql-dashboard@sha256:...` and `ghcr.io/danielsmithdevelopment/clawql-mcp@sha256:...`), waits for `kubectl rollout status` on both Deployments, verifies both live container image digests, and probes console `/api/k8s/health` (`200`, `syncAllowed: false`), `/api/status` (`200`, `console: true`, `ok: true`), `/api/e2e/reset` (`404`), and gateway `/healthz` (`200`, `status: ok`).
   - Any failed upgrade, rollout, digest check, or health check on either workload automatically triggers `helm rollback` to the previous deployed revision.
3. **Promote the exact same digest pair to `production` (`production` job):**
   - Runs only on `main` when `deploy_target=staging-and-production` (after `staging` succeeds and T22 Part 1 checks pass) or `deploy_target=production-rollback` (with explicit verified `image_digest` and `gateway_image_digest`), gated by manual approval on the protected `production` GitHub Environment.
   - Re-verifies both Cosign signatures and deploys the exact same console and gateway `sha256:...` digests with the same rollout checks, health checks, and automatic rollback.
