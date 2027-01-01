# Go-live day

Single-page, ordered launch checklist for **Ontologiql** (`ontologiql.com`, `cloud.ontologiql.com`, `docs.ontologiql.com`). Execute every step in order. Do not skip staging or deploy to production without Daniel's approval.

## Non-negotiable guardrails

- **NATS:** Hosted gateway startup needs NATS over TLS. Set `NATS_URL` or `CLAWQL_NATS_URL` to a `tls://` or `wss://` address, and set NATS credentials with `CLAWQL_NATS_USER` and `CLAWQL_NATS_PASS`, or `CLAWQL_NATS_TOKEN`, or `CLAWQL_NATS_CREDS_FILE`. Do **not** set `CLAWQL_NATS_ALLOW_INSECURE` on a hosted deployment. That flag is only for the local journey and compose stacks, which use a local `nats://` server with no login.
- **Rate-limit HMAC secret:** Both staging and production require, on the console and the gateway, a dedicated >=32-character `CLAWQL_RATE_LIMIT_HMAC_SECRET` injected via `dashboard.managed.rateLimitHmacSecretExistingSecret` (`secretKeyRef`, never plaintext and never reused from `CLAWQL_CONNECTION_SECRETS_KEY`, `CLAWQL_SESSION_SECRET`, or `CLAWQL_SUPABASE_JWT_SECRET`). Helm refuses to render, and the console and gateway refuse to boot, if it is missing.
- **Zero customer data in staging:** Staging uses its own Postgres, Vault, Supabase staging project, NATS TLS credentials, RWX PVCs, and Stripe test mode (`manifests/charts/clawql-mcp/values-managed-staging.yaml`). Never copy production customer data into staging.
- **Supabase service role key:** Both staging and production need the `CLAWQL_SUPABASE_SERVICE_ROLE_KEY` Secret before their next deploy, set with `dashboard.managed.supabaseServiceRoleKeyExistingSecret`. Without it, invited people and buyers are never linked to their company. Helm refuses to render, and the console refuses to start, if it is missing. It can read and change every account, so only the console gets it. See [Supabase service role key](./staging-environment.md#supabase-service-role-key).
- **Connection secrets key:** Both staging and production need the `CLAWQL_CONNECTION_SECRETS_KEY` Secret before their next deploy, set with `dashboard.managed.connectionSecretsKeyExistingSecret`. Helm refuses to render without it. **An environment that already has saved connections must reuse its current key.** A new key makes saved connections, such as model keys, unreadable. The key must be 64 hex characters, or base64 of exactly 32 bytes. See [Connection secrets key](./staging-environment.md#connection-secrets-key).
- **Coding-agent signing secret:** Both staging and production need the `CLAWQL_MCP_OAUTH_SIGNING_SECRET` Secret before their next deploy, set with `dashboard.managed.mcpOAuthSigningSecretExistingSecret`. Helm refuses to render without it. The console and the gateway both get it. It signs the token a coding agent on a paired computer uses for Ontologiql tools. In hosted multi-tenant mode it does not start the MCP OAuth server. See [Coding-agent signing secret](./staging-environment.md#coding-agent-signing-secret).
- **Phone pairing secret:** Both staging and production need the `CLAWQL_LOCAL_INFERENCE_PAIRING_SECRET` Secret before their next deploy, set with `dashboard.managed.localInferencePairingSecretExistingSecret`. Helm refuses to render without it. Only the console gets it. In hosted mode phone pairing does not fall back to the signing secret. See [Phone pairing secret](./staging-environment.md#phone-pairing-secret).
- **Optional hosted settings:** Email, on-call, billing alerts, passkey notices, Slack and Microsoft sign-in, the Agent Chat GitHub webhook, and the locked audit copy may be left empty. Helm still renders, and the install notes say what will not work. See [Optional hosted settings](./staging-environment.md#optional-hosted-settings).
- **Approvals database on the gateway:** The gateway now uses the console's approvals database Secret, `dashboard.managed.pendingDatabaseUrlExistingSecret`. No new Secret is needed. Leave the top-level `pendingDatabaseUrlExistingSecret` empty or set it to the same Secret. See [Approvals database on the gateway](./staging-environment.md#approvals-database-on-the-gateway).
- **Production approval:** Only Daniel approves the protected `production` GitHub Environment and runs live Stripe setup (`--live`).
- **Additive database changes:** Schema migrations must be additive only so rolling back to the previous immutable image digest works without restoring the database.

---

## Step 0 — Pre-flight checks

Confirm local chart validation passes for both staging and production profiles before cutting a release:

```bash
make helm-lint
bash scripts/kubernetes/test-helm-dashboard-templates.sh
bash scripts/kubernetes/test-helm-backup-templates.sh
actionlint .github/workflows/deploy-console.yml
```

**Expected healthy output:**

```text
helm-lint OK
...
Summary: 26 resources found in 1 file - Valid: 26, Invalid: 0, Errors: 0, Skipped: 0
OK: staging managed dashboard and gateway settings match production architecture with isolated resources
...
helm-dashboard-template-tests OK
helm-backup-template-tests OK
```

Confirm both GitHub Environments (`staging` and protected `production` with Daniel as required reviewer) have `KUBECONFIG_B64`, `HELM_VALUES_YAML` (or `HELM_VALUES_B64`), `CONSOLE_URL`, and `GATEWAY_URL` configured per [`staging-environment.md`](./staging-environment.md).

---

## Step 1 — Database migration dry-run on staging

Run the state migration dry-run against a throwaway staging database and resolve any count or hash mismatches before deploying:

```bash
ontologiql state migrate --from-files --dry-run
```

**Expected healthy output:** Zero count mismatches, zero hash mismatches, exit status `0`.

**Undo:** Dry-run makes no writes. If a mismatch is reported, fix the data or migration script before moving to Step 2.

---

## Step 2 — Build once, sign, deploy to staging by digest, and run T22 Part 1 gate

Start `.github/workflows/deploy-console.yml` manually via `workflow_dispatch` on `main` (there is no `push:` trigger):

```bash
# Option A: staging only (recommended first pass)
gh workflow run deploy-console.yml --ref main \
  -f deploy_target=staging \
  -f t22_journey_mode=boot

# Option B: staging + hold at Daniel's manual approval gate for production
gh workflow run deploy-console.yml --ref main \
  -f deploy_target=staging-and-production \
  -f t22_journey_mode=boot
```

Watch the run and record the verified console, gateway, and backup `sha256:...` digests printed in the **Verified release digests** job summary:

```bash
RUN_ID="$(gh run list --workflow=deploy-console.yml --limit 1 --json databaseId --jq '.[0].databaseId')"
gh run watch "${RUN_ID}" --exit-status
```

**What this run executes automatically:**

1. `build-console`, `build-gateway`, `build-backup`: builds multi-arch OCI layouts from the same commit, scans with Trivy (`HIGH,CRITICAL`), pushes scanned bytes via `skopeo`, signs with Cosign v2 keyless OIDC (`--recursive`), and verifies signatures.
2. `build`: runs `scripts/deploy/verify-image-revisions.sh` to confirm all digests carry the exact same `org.opencontainers.image.revision`.
3. `staging`: re-verifies Cosign signatures and revisions, runs `scripts/deploy/deploy-console-helm.sh` with `values-managed-staging.yaml` + staging overlay by immutable `sha256:...` digests, verifies `kubectl rollout status` and live container digests, and probes console `/api/healthz`, `/api/status`, `/api/e2e/{control,reset,scenario,audit}` (`404`), and gateway `/healthz`. Any failure automatically runs `helm rollback` to the previous deployed revision.
4. `staging-gate`: runs `scripts/deploy/staging-smoke-gate.sh` (live Deployment digest & forbidden-env checks, `/api/e2e/*` `404`, unauthenticated `POST /api/managed/agent-chat` `401`/`403`, gateway `/healthz` and `/mcp`) plus T22 Part 1 journey guards and digest boot/journey checks on the exact verified digests.

Verify staging edge TLS and health from outside the cluster:

```bash
bash scripts/deploy/verify-ontologiql-edge.sh --staging-only
```

**Expected healthy output:**

```text
OK: TLS staging.ontologiql.com valid (<N> days remaining; ...)
OK: console https://staging.ontologiql.com healthy (/api/healthz ok, diagnostics closed, /api/status ok, /api/e2e/* 404)
verify-ontologiql-edge (staging) OK
```

On staging, complete the manual T22 Part 1 sanity checks: sign-up, add a model key, pair a computer, and complete one Agent Chat turn. Record the verified digests for rollback reference:

```bash
export RELEASE_CONSOLE_DIGEST="sha256:<from-verified-release-digests-summary>"
export RELEASE_GATEWAY_DIGEST="sha256:<from-verified-release-digests-summary>"
export RELEASE_BACKUP_DIGEST="sha256:<from-verified-release-digests-summary>"
```

**Undo staging:** Re-run `deploy-console.yml` with `deploy_target=staging`, `image_digest=<previous-staging-console-digest>`, `gateway_image_digest=<previous-staging-gateway-digest>`, and `backup_image_digest=<previous-staging-backup-digest>`, or let automatic rollback revert a failed rollout.

---

## Step 3 — Production deploy by exact same digest (Daniel approval required)

Do **not** build new images for production. Promote the exact console, gateway, and backup `sha256:...` digests verified on staging. All three must come from the same run. If backups are enabled in the Helm values and `backup_image_digest` is missing, the workflow stops before it deploys to that environment.

1. If Step 2 used `deploy_target=staging-and-production`, Daniel approves the pending `production` environment deployment in GitHub Actions for `${RUN_ID}`.
2. If Step 2 used `deploy_target=staging`, start a promotion run on `main` reusing the verified digests:

```bash
gh workflow run deploy-console.yml --ref main \
  -f deploy_target=staging-and-production \
  -f t22_journey_mode=boot \
  -f image_digest="${RELEASE_CONSOLE_DIGEST}" \
  -f gateway_image_digest="${RELEASE_GATEWAY_DIGEST}" \
  -f backup_image_digest="${RELEASE_BACKUP_DIGEST}"
```

Then Daniel approves the protected `production` GitHub Environment gate.

**Expected healthy output (in `production` job logs & step summary):**

```text
Verified console Deployment <release>-dashboard image: ghcr.io/danielsmithdevelopment/clawql-dashboard@sha256:...
Verified gateway Deployment clawql-mcp-http image: ghcr.io/danielsmithdevelopment/clawql-mcp@sha256:...
OK: production deploy verified (console=ghcr.io/danielsmithdevelopment/clawql-dashboard@sha256:..., gateway=ghcr.io/danielsmithdevelopment/clawql-mcp@sha256:...)
```

Post-deploy checks on production:

- Sign-in on `https://cloud.ontologiql.com`
- Complete one Agent Chat cloud-model turn (verify tokens stream smoothly without buffering)
- Check connected runner count, error rate, and audit chain status in monitoring

**Undo production:** See **Step 6 — Rollback** below. If any rollout, digest check, `/api/healthz`, `/api/status`, `/api/e2e/*` `404`, or gateway `/healthz` check fails during the workflow, `scripts/deploy/deploy-console-helm.sh` automatically rolls back the Helm release to the previous deployed revision and fails the job.

---

## Step 4 — DNS, TLS certificates, and Cloudflare streaming cutover

Full reference: [`ontologiql-dns-and-cloudflare.md`](./ontologiql-dns-and-cloudflare.md).

**Keep `--skip-redirects` on every command in this step.** Without it, the script also redirects `clawql.com` and `docs.clawql.com` to the new addresses. That must wait for **Step 7**.

This step still points `cloud.clawql.com` at the new console, even with `--skip-redirects`. From then on, its pages redirect to `cloud.ontologiql.com`, and its `/api/*` and `/mcp` addresses answer `410 Gone`.

1. Run a read-only dry-run first and inspect every planned DNS, TLS, and streaming change:

```bash
export CLOUDFLARE_API_TOKEN="<zone-dns-settings-rulesets-token>"
export ONTOLOGIQL_CLOUD_ORIGIN_TARGET="<prod-ingress-lb-host-or-ip>"
export ONTOLOGIQL_CLOUD_RECORD_TYPE="CNAME"          # or A
export ONTOLOGIQL_STAGING_ORIGIN_TARGET="<staging-ingress-lb-host-or-ip>"
export ONTOLOGIQL_STAGING_RECORD_TYPE="CNAME"        # or A

bash scripts/deploy/configure-ontologiql-dns-cloudflare.sh --dry-run --skip-redirects
```

**Expected healthy output:** Lists `[dry-run]` plans for `ontologiql.com`, `www.ontologiql.com`, `docs.ontologiql.com`, `cloud.ontologiql.com`, `staging.ontologiql.com`, `cloud.clawql.com`, TLS `ssl=strict` + `websockets=on`, and cache-bypass & no-rewriter rulesets on `cloud.ontologiql.com` / `staging.ontologiql.com` — ending with `Dry-run complete (no changes made)`. It must **not** contain `T41 redirects on clawql.com`. If it does, stop: `--skip-redirects` is missing.

2. Save a mandatory pre-cutover snapshot (DNS records by ID, existing rulesets, and TLS settings) and apply (Daniel — rulesets are merged non-destructively so pre-existing custom Cloudflare rules stay untouched):

```bash
mkdir -p /tmp/ontologiql-dns-backups
export DNS_SNAPSHOT="/tmp/ontologiql-dns-backups/pre-cutover-$(date -u +%Y%m%dT%H%M%SZ).json"

bash scripts/deploy/configure-ontologiql-dns-cloudflare.sh \
  --apply \
  --snapshot "${DNS_SNAPSHOT}" \
  --skip-redirects
```

3. Verify TLS certificates, console health, and `/api/e2e/*` `404`:

```bash
bash scripts/deploy/verify-ontologiql-edge.sh --skip-redirects
```

**Expected healthy output:**

```text
OK: TLS ontologiql.com valid (<N> days remaining; ...)
OK: TLS docs.ontologiql.com valid (<N> days remaining; ...)
OK: TLS cloud.ontologiql.com valid (<N> days remaining; ...)
OK: TLS staging.ontologiql.com valid (<N> days remaining; ...)
OK: console https://cloud.ontologiql.com healthy (/api/healthz ok, diagnostics closed, /api/status ok, /api/e2e/* 404)
verify-ontologiql-edge OK
```

**Undo DNS:** Run `bash scripts/deploy/configure-ontologiql-dns-cloudflare.sh --rollback "${DNS_SNAPSHOT}"` (see **Step 6 — Undo DNS**).

---

## Step 5 — Billing (live Stripe)

Agents must not run live mode. Only Daniel runs live Stripe setup.

T33 cannot finish until Daniel approves T48 prices. Until then the price file has no paid plans, checkout is off, and `scripts/ops/stripe-setup.mjs` creates nothing.

Hosted ClawQL deployments set `CLAWQL_HOSTED_BILLING=1`. A self-hosted console may set `CLAWQL_MANAGED_ORG_ID` without turning billing rules on.

The Stripe test-clock lifecycle runs only from the manual GitHub Actions job **Stripe test clock lifecycle**. That job reads `STRIPE_TEST_SECRET_KEY` from the `behavioral-staging` Environment, and only the key-check step and the test step receive it. Agents never see the key. After advancing the clock, the runner waits until the clock status is `ready` before cancelling the subscription, then sends the Stripe objects through the ClawQL webhook and checks the org's access. T33 step 5 stays not done until that job has run.

### Before live

1. Start with a fresh database before launch (no legacy unencrypted audit rows).
2. Confirm Stripe live account checks, bank details, and tax settings (Part E item 2).
3. Confirm product names: **Ontologiql**, company **Pragmatic Vectors LLC**, card statement `ONTOLOGIQL`.
4. After T48 approval, put the approved plans in `packages/clawql-payments/src/plans/stripe-prices.json`. Do not invent prices before that.
5. Preview catalog:

```bash
node scripts/ops/stripe-setup.mjs
```

### Live catalog (Daniel only)

```bash
export STRIPE_SECRET_KEY=sk_live_...
node scripts/ops/stripe-setup.mjs --apply --live
```

Type `LIVE` when asked. Copy printed price ids into the price file or production env. Live setup waits for T48.

### After cancel or failed payment

- `past_due`: warn; Stripe retries; console stays writable.
- When retries end, Stripe must cancel the subscription (Dashboard → Settings → Billing → Subscriptions and emails → Manage failed payments → cancel the subscription). The same 90 days start.
- Then the organization is read-only for 90 days. Export stays available. Reminder emails go on day 1, day 60 and day 83.
- Paying again restores everything.
- Deletion uses T35's list. Do not turn deletion on until T35 is merged. If the day 83 reminder could not be sent, do not delete; alert Daniel.

### Do not

- Do not run `--live` from an agent.
- Do not add Ontologiql Local sales text until Daniel says how Local is sold.
- Do not meter customer model usage.
- Do not claim T33 is done before T48 is approved.

---

## Step 6 — Rollback and Undo DNS

### Automatic rollback (during deploy)

If `helm upgrade`, `kubectl rollout status`, live digest verification, console `/api/healthz`, `/api/status`, `/api/e2e/{control,reset,scenario,audit}` (`404`), or gateway `/healthz` fails during `.github/workflows/deploy-console.yml`, `scripts/deploy/deploy-console-helm.sh` automatically runs:

```bash
helm rollback <release> <previous-deployed-revision> -n <namespace> --wait --timeout <rollout-timeout>
```

and fails the workflow job.

### Manual application rollback (after deploy completed)

1. Trigger `.github/workflows/deploy-console.yml` on `main` with the previous green console, gateway, and backup digests:

```bash
gh workflow run deploy-console.yml --ref main \
  -f deploy_target=production-rollback \
  -f image_digest="sha256:<previous-console-digest>" \
  -f gateway_image_digest="sha256:<previous-gateway-digest>" \
  -f backup_image_digest="sha256:<previous-backup-digest>"
```

2. Daniel approves the protected `production` GitHub Environment.
3. If GitHub Actions is unavailable, roll back directly with Helm:

```bash
helm history clawql -n clawql --max 10
helm rollback clawql <previous-deployed-revision> -n clawql --wait --timeout 5m
kubectl rollout status deployment -n clawql -l app.kubernetes.io/instance=clawql --timeout=5m
```

4. Confirm all schema changes were additive only. If a non-additive schema change ran, restore Postgres from the last continuous backup per [`restore-drill.md`](./restore-drill.md) before retrying.
5. Re-verify health and smoke:

```bash
bash scripts/deploy/verify-ontologiql-edge.sh
```

### Undo DNS

1. Keep DNS TTL low until production is stable.
2. Restore the pre-cutover snapshot captured in Step 4:

```bash
bash scripts/deploy/configure-ontologiql-dns-cloudflare.sh \
  --rollback "${DNS_SNAPSHOT}"
```

**Expected healthy output:** Reverts only what this script changed (deletes created DNS records by exact ID, restores DNS records modified/deleted by this script, restores managed rulesets and modified TLS/SSL settings across `ontologiql.com` and `clawql.com`) and lists any unrelated external DNS differences without touching them, ending with `Rollback complete`.

3. Expect propagation within one TTL window (5 minutes for DNS-only `ttl=300`, near-immediate for proxied records) and verify traffic resolves back to the previous target before closing the incident.

If Step 7 was also run, roll back its snapshot first, then this one.

---

## Step 7 — Redirect `clawql.com` and `docs.clawql.com` (later, not on go-live day)

**Do not run this step until both are true:**

1. [#1925](https://github.com/danielsmithdevelopment/ClawQL/pull/1925) (the Ontologiql website and docs) is merged.
2. It is deployed: `https://ontologiql.com` and `https://docs.ontologiql.com` show the new website and docs.

Before that, these permanent (`308`) redirects would send visitors away from the working `clawql.com` pages to sites that are not ready, and browsers remember permanent redirects.

1. Preview only the redirects, with the same `CLOUDFLARE_API_TOKEN` as in Step 4:

```bash
bash scripts/deploy/configure-ontologiql-dns-cloudflare.sh \
  --dry-run --skip-dns --skip-tls --skip-streaming
```

2. Save a new snapshot and apply (Daniel only). Do not reuse the Step 4 snapshot file:

```bash
export REDIRECT_SNAPSHOT="/tmp/ontologiql-dns-backups/pre-redirects-$(date -u +%Y%m%dT%H%M%SZ).json"

bash scripts/deploy/configure-ontologiql-dns-cloudflare.sh \
  --apply \
  --snapshot "${REDIRECT_SNAPSHOT}" \
  --skip-dns --skip-tls --skip-streaming
```

3. Verify everything, now with the redirects:

```bash
bash scripts/deploy/verify-ontologiql-edge.sh
```

**Expected healthy output:** the Step 4 output, plus:

```text
OK: TLS clawql.com valid (<N> days remaining; ...)
OK: TLS docs.clawql.com valid (<N> days remaining; ...)
OK: TLS cloud.clawql.com valid (<N> days remaining; ...)
OK: redirect https://clawql.com/pricing?ref=legacy -> 308 https://ontologiql.com/pricing?ref=legacy
OK: redirect https://docs.clawql.com/getting-started/ -> 308 https://docs.ontologiql.com/getting-started/
OK: redirect https://cloud.clawql.com/login -> 308 https://cloud.ontologiql.com/login
OK: https://cloud.clawql.com/api/managed/status -> 410 Gone (x-ontologiql-origin=https://cloud.ontologiql.com, no redirect)
OK: https://cloud.clawql.com/mcp -> 410 Gone (x-ontologiql-origin=https://cloud.ontologiql.com, no redirect)
```

**Undo the redirects:** Run `bash scripts/deploy/configure-ontologiql-dns-cloudflare.sh --rollback "${REDIRECT_SNAPSHOT}"`.
