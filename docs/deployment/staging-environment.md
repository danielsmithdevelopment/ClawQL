# Staging environment (T30b)

Staging mirrors production architecture using `manifests/charts/clawql-mcp/values-managed-staging.yaml` with **isolated** staging dependencies: separate Postgres, separate Vault, separate Supabase staging project, dedicated NATS over TLS with credentials, dedicated RWX PVCs, and Stripe test mode. **Never copy production customer data into staging.**

## Required configuration

Base chart values: `manifests/charts/clawql-mcp/values-managed-staging.yaml` (validated with `helm lint` and `kubeconform` via `make helm-lint` and `bash scripts/kubernetes/test-helm-dashboard-templates.sh`).

- `CLAWQL_CONSOLE_SURFACE=managed`, `CLAWQL_MANAGED_MULTI_TENANT=1`, `CLAWQL_HOSTED_BILLING=1`, `dashboard.allowSync=false`
- Dedicated staging `CLAWQL_STATE_DATABASE_URL`, `CLAWQL_STATE_SYSTEM_DATABASE_URL`, and `CLAWQL_PENDING_DATABASE_URL` (all via `secretKeyRef`, never plaintext values)
- `CLAWQL_CONSOLE_ORIGIN=https://staging.ontologiql.com` and `CLAWQL_PASSKEY_RP_ID=staging.ontologiql.com`
- Dedicated staging Supabase project (`dashboard.managed.supabaseUrl` + `supabaseAnonKeyExistingSecret`)
- Dedicated staging `CLAWQL_RATE_LIMIT_HMAC_SECRET` via `dashboard.managed.rateLimitHmacSecretExistingSecret` (`secretKeyRef`, >=32-character dedicated secret set on the console and the gateway, and used only for keyed HMAC rate-limit bucket keys — never reuse connection or JWT secrets, and never share with production)
- Dedicated staging Vault instance (`dashboard.managed.vaultAddr` + `gatewayVault.kubernetesAuth.role: clawql-gateway-staging`)
- Staging project's `CLAWQL_SUPABASE_SERVICE_ROLE_KEY` via `dashboard.managed.supabaseServiceRoleKeyExistingSecret` (`secretKeyRef`, console only). Required before the next deploy. See [Supabase service role key](#supabase-service-role-key)
- Dedicated staging `CLAWQL_CONNECTION_SECRETS_KEY` via `dashboard.managed.connectionSecretsKeyExistingSecret` (`secretKeyRef`). Required before the next deploy. See [Connection secrets key](#connection-secrets-key)
- Dedicated staging `CLAWQL_MCP_OAUTH_SIGNING_SECRET` via `dashboard.managed.mcpOAuthSigningSecretExistingSecret` (`secretKeyRef`). Required before the next deploy. See [Coding-agent signing secret](#coding-agent-signing-secret)
- Dedicated staging `CLAWQL_LOCAL_INFERENCE_PAIRING_SECRET` via `dashboard.managed.localInferencePairingSecretExistingSecret` (`secretKeyRef`, console only). Required before the next deploy. See [Phone pairing secret](#phone-pairing-secret)
- Optional hosted settings for email, alerts, passkey notices, Slack and Microsoft sign-in, Agent Chat webhooks, and the locked audit copy. Leave a Secret name empty to leave that feature off. See [Optional hosted settings](#optional-hosted-settings)
- The gateway uses the same approvals database as the console, from `dashboard.managed.pendingDatabaseUrlExistingSecret`. No new Secret is needed. See [Approvals database on the gateway](#approvals-database-on-the-gateway)
- Shared persistent staging `CLAWQL_HOME` volume (`dashboard.home.existingClaim`) and out-of-band erasure tombstones RWX volume (`dashboard.managed.erasureTombstonesExistingClaim`) mountable by both console and gateway pods with matching UID/GID `1000`
- NATS over TLS (`tls://` or `wss://`) with credentials via `secretKeyRef` (never plain `nats://` and never `CLAWQL_NATS_ALLOW_INSECURE=1`)
- Stripe **test mode** keys (`sk_test_...`) and staging webhook secret injected via Vault/Secrets only (never live keys)

## Connection secrets key

`CLAWQL_CONNECTION_SECRETS_KEY` encrypts every saved connection, such as customers' model keys. The chart gives the same key to the console and the gateway from one Secret.

- **Both staging and production need this Secret before their next deploy.** Helm refuses to render without `dashboard.managed.connectionSecretsKeyExistingSecret.name`.
- **If the environment already has saved connections, reuse its current key.** A new key makes every saved connection unreadable, and customers would have to enter them again.
- **Create a new key only for an environment with no saved connections.** Use a different key for staging and production, and keep a backup.
- **Format:** 64 hex characters, or base64 of exactly 32 bytes. Any other value is refused when a connection is saved or read.

To create the Secret with a new key, without printing the key:

```bash
openssl rand -hex 32 | tr -d '\n' | kubectl -n clawql create secret generic clawql-connection-secrets-key \
  --from-file=connectionSecretsKey=/dev/stdin
```

Then set it in the environment's Helm values:

```yaml
dashboard:
  managed:
    connectionSecretsKeyExistingSecret:
      name: clawql-connection-secrets-key
      key: connectionSecretsKey
```

If the key was set before through `dashboard.extraEnv`, `extraEnv` or `extraEnvAppend`, remove it there. Helm refuses to render with both.

## Supabase service role key

The console uses `CLAWQL_SUPABASE_SERVICE_ROLE_KEY` to link invited people and buyers to their company, and to change or clear roles at the sign-in service. Copy it from the Supabase project's API settings.

- **Both staging and production need this Secret before their next deploy.** Helm refuses to render without `dashboard.managed.supabaseServiceRoleKeyExistingSecret.name`, and the console refuses to start without the key.
- **This key can read and change every account.** Only the console gets it. Helm refuses it in any `extraEnv`, and the console refuses to start if the same value is also set as a public setting, such as the anon key.
- **Put it in its own Secret.** Helm refuses a Secret that other pods load through `envFromSecret`, `envFromSecrets` or the backup credentials.

To create the Secret, paste the key when the command waits, then press Enter and Ctrl-D:

```bash
tr -d '\n' | kubectl -n clawql create secret generic clawql-supabase-service-role \
  --from-file=supabaseServiceRoleKey=/dev/stdin
```

Then set it in the environment's Helm values:

```yaml
dashboard:
  managed:
    supabaseServiceRoleKeyExistingSecret:
      name: clawql-supabase-service-role
      key: supabaseServiceRoleKey
```

## Coding-agent signing secret

When a coding agent runs on a paired computer, the console gives it a short-lived token signed with `CLAWQL_MCP_OAUTH_SIGNING_SECRET`. The gateway checks that token before it runs an Ontologiql tool. The chart gives the same secret to the console and the gateway from one Secret. The console mints the token when it sends a turn to the computer. The token lasts 15 minutes by default.

- **Both staging and production need this Secret before their next deploy.** Helm refuses to render without `dashboard.managed.mcpOAuthSigningSecretExistingSecret.name`.
- **Without the secret on the console**, the turn still runs, without Ontologiql tools. The chat's activity log gets the entry "Ontologiql tools not attached" with the reason.
- **If the two pods have different secrets, or only the console has one**, the activity log still says "Ontologiql tools attached", because the console does not check with the gateway. The gateway then refuses the agent's token with `401`.
- **Changing the secret:** use a different secret for each environment. Kubernetes does not reload a changed Secret into running pods, so restart both the console and the gateway after changing it. Until both pods have restarted, the gateway refuses the tokens the console mints. Once the gateway has the new secret, it refuses every token signed with the old one. This affects turns that are running and turns sent but not yet picked up by the computer. Changing the secret does not stop those turns, but their Ontologiql tool calls fail. Turns sent after both pods restart get a valid token. Paired computers stay connected and customers' API keys keep working.
- Anyone who has this secret can make a token for any company, so treat it like the other hosted keys: a Kubernetes Secret, never a values file.

To create the Secret, without printing the secret:

```bash
openssl rand -hex 32 | tr -d '\n' | kubectl -n clawql create secret generic clawql-mcp-signing-secret \
  --from-file=mcpOAuthSigningSecret=/dev/stdin
```

Then set it in the environment's Helm values:

```yaml
dashboard:
  managed:
    mcpOAuthSigningSecretExistingSecret:
      name: clawql-mcp-signing-secret
      key: mcpOAuthSigningSecret
```

If the secret was set before through `dashboard.extraEnv`, `extraEnv` or `extraEnvAppend`, remove it there. Helm refuses to render with both.

### What the signing secret turns on

- **MCP endpoint:** in hosted multi-tenant mode (`CLAWQL_MANAGED_MULTI_TENANT=1`) the gateway accepts turn tokens only on the Streamable HTTP MCP endpoint (`/mcp` and `/mcp/discover`). Other gateway routes, such as `/credits`, `/health` and gRPC, refuse them.
- **Child threads:** the console's `POST /api/managed/agent-chat/env` accepts the same token to list, start, prompt and wait on child threads of that turn. The gateway's `agent_chat_*` tools call this route only when `CLAWQL_AGENT_CHAT_CONSOLE_URL` or `CLAWQL_MANAGED_CONSOLE_URL` is set on the gateway. In managed mode the chart sets `CLAWQL_AGENT_CHAT_CONSOLE_URL` from `dashboard.managed.consoleOrigin`.
- **MCP OAuth server stays off.** On a self-hosted gateway this secret also starts the built-in MCP OAuth server. In hosted multi-tenant mode it does not, so the OAuth discovery routes and `/oauth/*` stay `404`. Leave it off: the EMA admin routes it serves accept any issued key whose scope is `ema:admin` or `*`, or whose role is `admin`. It starts only with `CLAWQL_MCP_OAUTH_ENABLED=1`, `CLAWQL_MCP_OAUTH=1`, or an RS256 key in `CLAWQL_MCP_OAUTH_SIGNING_PRIVATE_KEY_PEM` or `CLAWQL_MCP_OAUTH_SIGNING_PRIVATE_KEY_PEM_PATH`. If it is on, changing the secret also ends the OAuth access tokens signed with it.
- **Other features do not borrow it.** In hosted multi-tenant mode, pairing a phone for local models needs `CLAWQL_LOCAL_INFERENCE_PAIRING_SECRET`, and the ID-JAG issuer does not sign with this secret while the OAuth server is off.

## Phone pairing secret

Pairing a phone for local models signs the pairing code with `CLAWQL_LOCAL_INFERENCE_PAIRING_SECRET`. In hosted mode it does not fall back to `CLAWQL_MCP_OAUTH_SIGNING_SECRET`. Only the console gets this secret.

- **Both staging and production need this Secret before their next deploy.** Helm refuses to render without `dashboard.managed.localInferencePairingSecretExistingSecret.name`.
- **Without it**, showing a pairing QR fails with an error that names this setting.
- Use a different secret for staging and production. At least 16 characters. Anyone who has it can forge a pairing code.

To create the Secret, without printing the secret:

```bash
openssl rand -hex 32 | tr -d '\n' | kubectl -n clawql create secret generic clawql-phone-pairing-secret \
  --from-file=localInferencePairingSecret=/dev/stdin
```

Then set it in the environment's Helm values:

```yaml
dashboard:
  managed:
    localInferencePairingSecretExistingSecret:
      name: clawql-phone-pairing-secret
      key: localInferencePairingSecret
```

## Optional hosted settings

These may be empty. Helm still renders. The install notes say in plain words what will not work. Every credential comes from a Secret (`existingSecret` name and key). Do not put the value in a values file or in `extraEnv`.

| Setting                                                                                                                                                                             | What it is                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Who creates it                                                  | What breaks without it                                                                                                                                                                                                                                              |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dashboard.managed.emailResendApiKeyExistingSecret` and `emailDryRun`                                                                                                               | Resend API key (`CLAWQL_EMAIL_RESEND_API_KEY`) and the dry-run flag (`CLAWQL_EMAIL_DRY_RUN`). Sending needs the key and `emailDryRun=0`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | The operator, from the Resend account for that environment.     | No email is sent. Team invites show a link to share instead. Recovery notices that go by email are not sent.                                                                                                                                                        |
| `dashboard.managed.oncallWebhookUrlExistingSecret`                                                                                                                                  | On-call webhook (`CLAWQL_ONCALL_WEBHOOK_URL`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | The operator, from the paging service.                          | Server errors are logged, and nobody is alerted.                                                                                                                                                                                                                    |
| `dashboard.managed.billingAlertEmailExistingSecret`                                                                                                                                 | Address for billing retention alerts (`CLAWQL_BILLING_ALERT_EMAIL`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | The operator.                                                   | The address is unset, so those alerts only go to the console log. The sender also stays in dry-run, and uses the credits invite Resend key, until `CLAWQL_CREDITS_INVITE_EMAIL_DRY_RUN=0` and that credits key are set. The chart does not set those credits names. |
| `dashboard.managed.supportRecoveryTokenExistingSecret`                                                                                                                              | Support token for a lost passkey (`CLAWQL_SUPPORT_RECOVERY_TOKEN`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | The operator.                                                   | Support cannot help a customer who lost their passkey.                                                                                                                                                                                                              |
| `dashboard.managed.passkeyRecoveryNotifyUrlExistingSecret`                                                                                                                          | Recovery notice URL (`CLAWQL_PASSKEY_RECOVERY_NOTIFY_URL`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | The operator.                                                   | Recovery notices are not sent.                                                                                                                                                                                                                                      |
| `dashboard.managed.passkeyEnrollNotifyUrlExistingSecret`                                                                                                                            | New-passkey notice URL (`CLAWQL_PASSKEY_ENROLL_NOTIFY_URL`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | The operator.                                                   | New passkeys are recorded, and nobody is notified.                                                                                                                                                                                                                  |
| `dashboard.managed.oauthGoogleClientIdExistingSecret` and `oauthGoogleClientSecretExistingSecret`                                                                                   | Google app client id and secret. Console and gateway get the same Secrets. New Google connects stay unavailable in hosted mode.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | The operator, from the Google app for that environment.         | New Google connects stay unavailable. An expired Google connection cannot be refreshed until the client is set.                                                                                                                                                     |
| `dashboard.managed.oauthSlackClientIdExistingSecret` and `oauthSlackClientSecretExistingSecret`                                                                                     | Slack app client id and secret. Console and gateway get the same Secrets.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | The operator, from the Slack app for that environment.          | Customers cannot connect Slack by signing in. An expired Slack connection cannot be refreshed until the client is set.                                                                                                                                              |
| `dashboard.managed.oauthMicrosoftClientIdExistingSecret` and `oauthMicrosoftClientSecretExistingSecret`                                                                             | Microsoft app client id and secret. Console and gateway get the same Secrets.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | The operator, from the Microsoft app for that environment.      | Customers cannot connect Microsoft by signing in. An expired Microsoft connection cannot be refreshed until the client is set.                                                                                                                                      |
| `dashboard.managed.agentChatGithubWebhookSecretExistingSecret`                                                                                                                      | Agent Chat GitHub webhook secret. Console only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | The operator, matching the GitHub webhook.                      | Every Agent Chat GitHub webhook is refused, so chats do not follow up on pull request events.                                                                                                                                                                       |
| `dashboard.managed.wormRemote`, `wormS3Bucket`, `wormS3Region`, `wormS3Endpoint`, `wormS3ObjectLockDays`, `wormS3ForcePathStyle`, `wormS3VerifyObjectLock`, and the two key Secrets | Locked audit copy. Bucket is `CLAWQL_WORM_S3_BUCKET`. Region is `CLAWQL_WORM_S3_REGION`. Endpoint is `CLAWQL_WORM_S3_ENDPOINT`. Lock days are `CLAWQL_WORM_S3_OBJECT_LOCK_DAYS` (365). Path style is `CLAWQL_WORM_S3_FORCE_PATH_STYLE` for MinIO. Verification is `CLAWQL_WORM_S3_VERIFY_OBJECT_LOCK`. Keys are `CLAWQL_WORM_S3_ACCESS_KEY_ID` and `CLAWQL_WORM_S3_SECRET_ACCESS_KEY`. Console and gateway both get them. `wormRemote=s3` sets Object Lock to `compliance` unless `wormS3ObjectLock` says otherwise, and turns verification on unless `wormS3VerifyObjectLock` is false. Helm refuses to render when the remote is s3 and both the region and the endpoint are empty. | The operator, from the Object Lock bucket for that environment. | The second copy of the audit log stays in memory and is lost when the pod restarts.                                                                                                                                                                                 |

New Google connects stay unavailable in hosted mode until T20, even when the Google client id and secret are set. T20 then uses each company's own Google app. The shared client is still needed on the gateway so an expired Google connection can be refreshed. The console and the gateway get the same Google, Slack and Microsoft client Secrets. An expired connection cannot be refreshed until that client is set.

In compliance mode nobody can delete audit entries early, not even the account owner. Cloudflare R2 does not support this lock, so an R2 bucket needs `wormS3ObjectLock` set to `"0"` and the bucket's own lock. Amazon S3 needs `wormS3Region`. MinIO needs `wormS3Endpoint` and usually `wormS3ForcePathStyle`.

Stripe settings stay unset. They wait for pricing (T48).

In managed mode the chart also sets `CLAWQL_CONSOLE_SURFACE=managed` on the gateway. With that set, the gateway refuses to start when NATS is down, instead of dropping events.

## Approvals database on the gateway

An approval requested through the gateway is kept in the approvals database, and the console's review list reads the same database. In managed mode the gateway now gets `CLAWQL_PENDING_DATABASE_URL` and `CLAWQL_PENDING_STORE=postgres` from `dashboard.managed.pendingDatabaseUrlExistingSecret`, the Secret the console already uses. The console also gets `CLAWQL_PENDING_STORE=postgres`.

- **No new Secret is needed.** The approvals database Secret must already exist, because the console refuses to render without it.
- Leave the top-level `pendingDatabaseUrlExistingSecret` empty, or set it to the same Secret name and key as the console's. Helm refuses to render if they differ, if `pendingDatabaseUrl` is set in plain text, or if `CLAWQL_PENDING_DATABASE_URL` is set in `extraEnv` or `extraEnvAppend`.
- Before this change, a hosted gateway kept these requests in a file of its own, and they never appeared for review.

## GitHub Environments (`staging` and `production`)

`.github/workflows/deploy-console.yml` is triggered **only** by manual `workflow_dispatch` (there is no `push:` trigger) so pushes to `main` never auto-create unprotected environments. Before running it, configure the `staging` and protected `production` (required reviewer: Daniel) GitHub Environments with:

- **Secrets:**
  - `KUBECONFIG_B64` (required): base64-encoded kubeconfig scoped to the target cluster/namespace.
  - `HELM_VALUES_YAML` or `HELM_VALUES_B64` (required for initial install; optional on subsequent upgrades if reusing existing release values): environment-specific Helm overlay applied on top of `manifests/charts/clawql-mcp/values-managed-staging.yaml` (for `staging`) or `manifests/charts/clawql-mcp/values-managed-production.yaml` (for `production`).
  - `NEXT_PUBLIC_SUPABASE_URL` / `NEXT_PUBLIC_SUPABASE_ANON_KEY` (staging, optional for `t22_journey_mode=full`).
- **Variables:**
  - `CONSOLE_URL` (recommended): public base URL of the console (for example `https://staging.ontologiql.com` or `https://cloud.ontologiql.com`). When omitted, `scripts/deploy/deploy-console-helm.sh` and `scripts/deploy/staging-smoke-gate.sh` probe the dashboard Service over `kubectl port-forward`.
  - `GATEWAY_URL` (optional): reachable base URL for the gateway `/healthz` and `/mcp` checks. When omitted, scripts probe the gateway Service over `kubectl port-forward`.
  - `HELM_RELEASE` (optional, default `clawql`)
  - `KUBE_NAMESPACE` (optional, default `clawql`)
  - `DASHBOARD_DEPLOYMENT` / `DASHBOARD_SERVICE` and `GATEWAY_DEPLOYMENT` / `GATEWAY_SERVICE` (optional; discovered automatically by Helm release labels when omitted)
  - `ROLLOUT_TIMEOUT` (optional, default `5m`)
  - `CHECK_LEGACY_HOST` (optional, default `0`; set `1` when verifying `cloud.clawql.com` 308/410 behavior)

## Deploy flow

Start `.github/workflows/deploy-console.yml` manually with `workflow_dispatch`:

1. **Build, scan, push, and sign once from the same commit (`build-console`, `build-gateway`, `build-backup`, `build`):**
   - Builds the console (`apps/dashboard/Dockerfile` -> `ghcr.io/danielsmithdevelopment/clawql-dashboard`), gateway (`docker/Dockerfile` `--target runtime` -> `ghcr.io/danielsmithdevelopment/clawql-mcp`), and backup (`docker/Dockerfile.backup` -> `ghcr.io/danielsmithdevelopment/clawql-backup`) from the exact same commit into local multi-arch OCI layouts (`linux/amd64,linux/arm64`), scans each with Trivy (`HIGH,CRITICAL`), pushes the exact scanned bytes via `skopeo`, signs each immutable digest with Cosign v2 keyless OIDC (`--recursive`), verifies signatures, and asserts matching `org.opencontainers.image.revision` labels via `scripts/deploy/verify-image-revisions.sh`.
   - If an operator supplies pre-built digests (`image_digest` and `gateway_image_digest`), both must be provided together so console and gateway stay aligned; both are passed strictly via `env:`, validated against `^sha256:[0-9a-f]{64}$`, and verified with `cosign verify` and `verify-image-revisions.sh` before any deploy step runs. Add `backup_image_digest` from the same release when backups are enabled in the Helm values; `deploy-console-helm.sh` stops before deploying without it.
2. **Deploy console and gateway together to `staging` by digest (`staging` job):**
   - Runs `scripts/deploy/deploy-console-helm.sh` with `values-managed-staging.yaml` in one atomic Helm release with `dashboard.image.digest=sha256:...` and `image.digest=sha256:...`, waits for `kubectl rollout status` on both Deployments, verifies both live container image digests, and probes console `/api/healthz` (`200`), `/api/k8s/health` and `/api/runtime/dashboard` (`404`), `/api/k8s/secret-env` (`403`), `/api/status` (`200`, `console: true`, `ok: true`), `/api/e2e/{control,reset,scenario,audit}` (`404`), and gateway `/healthz` (`200`, `status: ok`).
   - Any failed upgrade, rollout, digest check, or health/`404` check on either workload automatically triggers `helm rollback` to the previous deployed revision.
3. **Run live staging smoke & T22 Part 1 gate (`staging-gate` job):**
   - Runs `scripts/deploy/staging-smoke-gate.sh` against the live staging cluster (verifies exact live digests, zero forbidden harness/mock/insecure-NATS env vars, health endpoints, `/api/e2e/*` `404`, unauthenticated `POST /api/managed/agent-chat` refusal, and gateway `/healthz` + `/mcp`).
   - Runs T22 Part 1 journey guards (`node --test apps/dashboard/e2e-cloud/journey/lib/*.test.mjs`) and executes the T22 Part 1 boot or full journey (`t22_journey_mode`: `boot` default, `full`, or `smoke-only`) directly against the exact verified immutable digests, uploading results as a workflow artifact.
4. **Promote the exact same digest pair to `production` (`production` job):**
   - Runs only on `main` when `deploy_target=staging-and-production` (after both `staging` and `staging-gate` succeed) or `deploy_target=production-rollback` (with explicit verified `image_digest` and `gateway_image_digest`), gated by manual approval from Daniel on the protected `production` GitHub Environment.
   - Re-verifies Cosign signatures and revisions and deploys the exact same `sha256:...` digests with `values-managed-production.yaml`, rollout checks, post-deploy health/`404` checks, and automatic `helm rollback` on failure.

## Test the chart on a throwaway cluster

`scripts/kubernetes/test-managed-kind.sh` installs the chart on a local [kind](https://kind.sigs.k8s.io/) cluster with `values-managed-production.yaml` and the overlay `ci/values-managed-kind.yaml`. It builds the console and gateway images from your checkout, signs in through the console with a real Supabase Auth server, saves a model key, and requires one finished Agent Chat reply from a fake model provider. It also checks the live security settings and the console's network policy, that `/api/e2e/*` returns `404`, and that the console does not become ready when a required hosted setting is missing.

```bash
bash scripts/kubernetes/test-managed-kind.sh
```

It needs Docker, Helm, Node, `jq` and `openssl` on Linux (amd64). All secrets are generated for the run. The cluster is deleted at the end, also after a failure. Logs and results go to `/tmp/clawql-managed-kind-artifacts`. Pull requests run only the cheap guard tests. The full kind run happens by hand, on a pull request labelled `full-run`, and once a night on `main` when `main` has changed (`.github/workflows/managed-kind.yml`).

It does not cover document processing, image signatures, more than one replica, or a real ingress. It never touches staging or production.

Related runbooks: [`go-live-day.md`](./go-live-day.md) · [`ontologiql-dns-and-cloudflare.md`](./ontologiql-dns-and-cloudflare.md)
