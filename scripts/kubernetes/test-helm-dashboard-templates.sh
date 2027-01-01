#!/usr/bin/env bash
# T30a: render the chart with the dashboard on and validate with kubeconform.
# Also checks the managed profile, production hosted settings, and refuse-to-start.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "${ROOT}"

CHART="manifests/charts/clawql-mcp"
LINT="${CHART}/values-lint.yaml"
PROD="${CHART}/values-managed-production.yaml"
STAGING="${CHART}/values-managed-staging.yaml"
CI_PROD="${CHART}/ci/values-dashboard-managed.yaml"
CI_STAGING="${CHART}/ci/values-dashboard-managed-staging.yaml"
OLD_FIXTURE="scripts/kubernetes/fixtures/dashboard-deployment-spec-under-metadata.yaml"

if ! command -v helm >/dev/null 2>&1; then
  echo "FAIL: helm is required" >&2
  exit 1
fi
if ! command -v kubeconform >/dev/null 2>&1; then
  echo "FAIL: kubeconform is required" >&2
  exit 1
fi

TMP_ENABLED="$(mktemp --suffix=.yaml)"
TMP_PROD="$(mktemp --suffix=.yaml)"
TMP_STAGING="$(mktemp --suffix=.yaml)"
TMP_PG="$(mktemp --suffix=.yaml)"
TMP_ERR="$(mktemp)"
KUBECONFORM_CACHE="${KUBECONFORM_CACHE:-/tmp/clawql-kubeconform-cache}"
mkdir -p "${KUBECONFORM_CACHE}"
trap 'rm -f "${TMP_ENABLED}" "${TMP_PROD}" "${TMP_STAGING}" "${TMP_PG}" "${TMP_ERR}"' EXIT

run_kubeconform() {
  local attempt out=""
  for attempt in 1 2 3 4; do
    if out="$(kubeconform -n 1 -strict -summary -cache "${KUBECONFORM_CACHE}" "$@" 2>&1)"; then
      printf '%s\n' "${out}"
      return 0
    fi
    if [[ "${attempt}" -lt 4 ]] && grep -qiE 'failed downloading schema|giving up after|TLS|timeout|connection reset' <<<"${out}"; then
      sleep $((attempt * 2))
      continue
    fi
    printf '%s\n' "${out}" >&2
    return 1
  done
}

_LINT_SECRET=(-f "${LINT}")

# Prove kubeconform rejects the old Deployment shape (spec indented under metadata).
if run_kubeconform "${OLD_FIXTURE}" >"${TMP_ERR}" 2>&1; then
  echo "FAIL: kubeconform accepted the old dashboard Deployment (spec under metadata)" >&2
  cat "${TMP_ERR}" >&2
  exit 1
fi
if ! grep -q "missing properties: 'spec'" "${TMP_ERR}"; then
  echo "FAIL: expected kubeconform to report missing spec on the old dashboard Deployment; got:" >&2
  cat "${TMP_ERR}" >&2
  exit 1
fi
echo "OK: kubeconform rejects the old dashboard Deployment"

helm template test "${CHART}" --namespace clawql \
  "${_LINT_SECRET[@]}" \
  --set dashboard.enabled=true \
  --set kyverno.imageSignaturePolicy.enabled=false \
  >"${TMP_ENABLED}"

if ! grep -q '^kind: Deployment$' "${TMP_ENABLED}"; then
  echo "FAIL: dashboard-on render produced no Deployment" >&2
  exit 1
fi

python3 - "${TMP_ENABLED}" <<'PY'
import sys

text = open(sys.argv[1], encoding="utf-8").read()
found = False
for doc in text.split("---"):
    if "kind: Deployment" not in doc or "app.kubernetes.io/component: dashboard" not in doc:
        continue
    found = True
    lines = doc.splitlines()
    spec_at_root = any(line == "spec:" for line in lines)
    spec_under_metadata = any(line == "  spec:" for line in lines)
    if not spec_at_root or spec_under_metadata:
        print("FAIL: dashboard Deployment spec: must start at column 0", file=sys.stderr)
        print(doc, file=sys.stderr)
        sys.exit(1)
if not found:
    print("FAIL: dashboard Deployment missing from dashboard-on render", file=sys.stderr)
    sys.exit(1)
print("OK: dashboard Deployment spec starts at column 0")
PY

KUBE_ENABLED="$(run_kubeconform "${TMP_ENABLED}")" || {
  echo "FAIL: kubeconform rejected the dashboard-on render" >&2
  echo "${KUBE_ENABLED}" >&2
  exit 1
}
echo "${KUBE_ENABLED}"
if grep -q '0 resource found' <<<"${KUBE_ENABLED}"; then
  echo "FAIL: kubeconform validated 0 resources for dashboard-on render" >&2
  exit 1
fi

must_fail_managed() {
  local desc="$1"
  shift
  local out
  if out="$(
    helm template test "${CHART}" --namespace clawql \
      "${_LINT_SECRET[@]}" \
      -f "${CI_PROD}" \
      --set kyverno.imageSignaturePolicy.enabled=false \
      "$@" \
      2>&1
  )"; then
    echo "FAIL: expected managed dashboard render to fail (${desc})" >&2
    echo "${out}" >&2
    exit 1
  fi
  echo "OK: managed render refused (${desc})"
}

# Like must_fail_managed, but the error must also contain the expected text.
must_refuse_managed() {
  local expected="$1" desc="$2" out
  shift 2
  if out="$(helm template test "${CHART}" --namespace clawql "${_LINT_SECRET[@]}" -f "${CI_PROD}" \
    --set kyverno.imageSignaturePolicy.enabled=false "$@" 2>&1)" || ! grep -qF "${expected}" <<<"${out}"; then
    echo "FAIL: expected a render error with \"${expected}\" (${desc}); got:" >&2
    tail -20 <<<"${out}" >&2
    exit 1
  fi
  echo "OK: managed render refused (${desc})"
}

must_fail_managed "missing CLAWQL_CONSOLE_ORIGIN" \
  --set dashboard.managed.consoleOrigin=""
must_fail_managed "missing CLAWQL_PASSKEY_RP_ID" \
  --set dashboard.managed.passkeyRpId=""
must_fail_managed "missing CLAWQL_RATE_LIMIT_HMAC_SECRET secretKeyRef" \
  --set dashboard.managed.rateLimitHmacSecretExistingSecret.name=""
must_fail_managed "plaintext CLAWQL_RATE_LIMIT_HMAC_SECRET via extraEnv" \
  --set "dashboard.extraEnv[0].name=CLAWQL_RATE_LIMIT_HMAC_SECRET" \
  --set "dashboard.extraEnv[0].value=plaintext-secret-value-0123456789abcdef"
must_refuse_managed "CLAWQL_SUPABASE_SERVICE_ROLE_KEY secretKeyRef is missing" "missing CLAWQL_SUPABASE_SERVICE_ROLE_KEY secretKeyRef" \
  --set dashboard.managed.supabaseServiceRoleKeyExistingSecret.name=""
must_refuse_managed "refuses plaintext dashboard.managed.supabaseServiceRoleKey" "plaintext Supabase service role key" \
  --set-string dashboard.managed.supabaseServiceRoleKey=plaintext
must_refuse_managed "one Secret key as both" "one Secret key for both the public anon key and the service role key" \
  --set dashboard.managed.supabaseServiceRoleKeyExistingSecret.key=supabaseAnonKey
# Only the console may have the service role key, and only through its own setting.
for list in dashboard.extraEnv extraEnv extraEnvAppend inference.extraEnv mcpProxy.custom.extraEnv \
  goose.extraEnv openclaw.extraEnv onyx.api.extraEnv flink.extraEnv; do
  must_refuse_managed "in any extraEnv" "service role key in ${list}" \
    --set "${list}[0].name=CLAWQL_SUPABASE_SERVICE_ROLE_KEY" \
    --set "${list}[0].valueFrom.secretKeyRef.name=other" \
    --set "${list}[0].valueFrom.secretKeyRef.key=key"
done
must_refuse_managed "in any extraEnv" "service role key under a browser-visible name" \
  --set "dashboard.extraEnv[0].name=NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY" \
  --set "dashboard.extraEnv[0].value=plaintext"
must_refuse_managed "other pods load every key" "service role key in the Secret that the gateway loads" \
  --set envFromSecret=clawql-dashboard-hosted
must_refuse_managed "other pods load every key" "service role key in a Secret from envFromSecrets" \
  --set "envFromSecrets[0]=clawql-dashboard-hosted"
must_refuse_managed "other pods load every key" "service role key in the backup credentials Secret" \
  --set backups.destinationCredentialsExistingSecret=clawql-dashboard-hosted
must_fail_managed "missing CLAWQL_CONNECTION_SECRETS_KEY secretKeyRef" \
  --set dashboard.managed.connectionSecretsKeyExistingSecret.name=""
must_fail_managed "CLAWQL_CONNECTION_SECRETS_KEY set on the gateway only" \
  --set "extraEnvAppend[0].name=CLAWQL_CONNECTION_SECRETS_KEY" \
  --set "extraEnvAppend[0].value=plaintext"
# Without the signing secret a coding agent on a paired computer gets no Ontologiql tools.
must_refuse_managed "CLAWQL_MCP_OAUTH_SIGNING_SECRET secretKeyRef is missing" "missing CLAWQL_MCP_OAUTH_SIGNING_SECRET secretKeyRef" \
  --set dashboard.managed.mcpOAuthSigningSecretExistingSecret.name=""
must_refuse_managed "refuses plaintext dashboard.managed.mcpOAuthSigningSecret" "plaintext signing secret" \
  --set-string dashboard.managed.mcpOAuthSigningSecret=plaintext-signing-secret-value
must_refuse_managed "CLAWQL_MCP_OAUTH_SIGNING_SECRET secretKeyRef key is empty" "empty signing secret key" \
  --set-string dashboard.managed.mcpOAuthSigningSecretExistingSecret.key=" "
for list in dashboard.extraEnv extraEnv extraEnvAppend; do
  must_refuse_managed "CLAWQL_MCP_OAUTH_SIGNING_SECRET in" "signing secret in ${list}" \
    --set "${list}[0].name=CLAWQL_MCP_OAUTH_SIGNING_SECRET" \
    --set "${list}[0].value=plaintext-signing-secret-value"
done
# Phone pairing is a launch feature and does not borrow the signing secret.
must_refuse_managed "CLAWQL_LOCAL_INFERENCE_PAIRING_SECRET secretKeyRef is missing" "missing phone pairing secret" \
  --set dashboard.managed.localInferencePairingSecretExistingSecret.name=""
must_refuse_managed "refuses plaintext dashboard.managed.localInferencePairingSecret" "plaintext phone pairing secret" \
  --set-string dashboard.managed.localInferencePairingSecret=plaintext-pairing-secret
must_refuse_managed "CLAWQL_LOCAL_INFERENCE_PAIRING_SECRET secretKeyRef key is empty" "empty phone pairing secret key" \
  --set-string dashboard.managed.localInferencePairingSecretExistingSecret.key=" "
must_refuse_managed "refuses plaintext dashboard.managed.emailResendApiKey" "plaintext Resend API key" \
  --set-string dashboard.managed.emailResendApiKey=re_plaintext
must_refuse_managed "refuses plaintext dashboard.managed.oncallWebhookUrl" "plaintext on-call webhook" \
  --set-string dashboard.managed.oncallWebhookUrl=https://hooks.example.test/oncall
must_refuse_managed "refuses plaintext dashboard.managed.billingAlertEmail" "plaintext billing alert email" \
  --set-string dashboard.managed.billingAlertEmail=alerts@example.test
must_refuse_managed "refuses plaintext dashboard.managed.supportRecoveryToken" "plaintext support recovery token" \
  --set-string dashboard.managed.supportRecoveryToken=plaintext-recovery
must_refuse_managed "refuses plaintext dashboard.managed.passkeyRecoveryNotifyUrl" "plaintext recovery notify URL" \
  --set-string dashboard.managed.passkeyRecoveryNotifyUrl=https://hooks.example.test/recovery
must_refuse_managed "refuses plaintext dashboard.managed.passkeyEnrollNotifyUrl" "plaintext enroll notify URL" \
  --set-string dashboard.managed.passkeyEnrollNotifyUrl=https://hooks.example.test/enroll
must_refuse_managed "refuses plaintext dashboard.managed.oauthGoogleClientSecret" "plaintext Google client secret" \
  --set-string dashboard.managed.oauthGoogleClientSecret=plaintext-google
must_refuse_managed "refuses plaintext dashboard.managed.oauthSlackClientSecret" "plaintext Slack client secret" \
  --set-string dashboard.managed.oauthSlackClientSecret=plaintext-slack
must_refuse_managed "refuses plaintext dashboard.managed.oauthMicrosoftClientSecret" "plaintext Microsoft client secret" \
  --set-string dashboard.managed.oauthMicrosoftClientSecret=plaintext-microsoft
must_refuse_managed "refuses plaintext dashboard.managed.agentChatGithubWebhookSecret" "plaintext Agent Chat webhook secret" \
  --set-string dashboard.managed.agentChatGithubWebhookSecret=plaintext-webhook
must_refuse_managed "CLAWQL_WORM_S3_BUCKET is missing" "s3 worm remote without a bucket" \
  --set dashboard.managed.wormRemote=s3 \
  --set dashboard.managed.wormS3Bucket=""
must_refuse_managed "CLAWQL_WORM_S3_ACCESS_KEY_ID secretKeyRef is missing" "s3 worm remote without access key" \
  --set dashboard.managed.wormS3AccessKeyIdExistingSecret.name=""
must_refuse_managed "CLAWQL_WORM_S3_SECRET_ACCESS_KEY secretKeyRef is missing" "s3 worm remote without secret key" \
  --set dashboard.managed.wormS3SecretAccessKeyExistingSecret.name=""
must_refuse_managed "CLAWQL_WORM_S3_REGION and CLAWQL_WORM_S3_ENDPOINT are both empty" "s3 worm remote without region or endpoint" \
  --set dashboard.managed.wormRemote=s3 \
  --set dashboard.managed.wormS3Region="" \
  --set dashboard.managed.wormS3Endpoint=""
# Amazon S3 can use a region and no custom endpoint.
if ! helm template test "${CHART}" --namespace clawql "${_LINT_SECRET[@]}" -f "${CI_PROD}" \
  --set kyverno.imageSignaturePolicy.enabled=false \
  --set dashboard.managed.wormS3Endpoint="" \
  --set dashboard.managed.wormS3Region=us-west-2 >/dev/null 2>"${TMP_ERR}"; then
  echo "FAIL: s3 worm remote with a region and no endpoint must render" >&2
  cat "${TMP_ERR}" >&2
  exit 1
fi
echo "OK: s3 worm remote renders with a region and no endpoint"
# MinIO can use an endpoint and path-style addresses, with no Amazon region.
if ! helm template test "${CHART}" --namespace clawql "${_LINT_SECRET[@]}" -f "${CI_PROD}" \
  --set kyverno.imageSignaturePolicy.enabled=false \
  --set dashboard.managed.wormS3Region="" \
  --set dashboard.managed.wormS3ForcePathStyle=true \
  --set dashboard.managed.wormS3ObjectLockDays=30 \
  --set dashboard.managed.wormS3VerifyObjectLock=false >/tmp/worm-minio.yaml 2>"${TMP_ERR}"; then
  echo "FAIL: s3 worm remote with an endpoint and no region must render" >&2
  cat "${TMP_ERR}" >&2
  exit 1
fi
if ! grep -q 'name: CLAWQL_WORM_S3_FORCE_PATH_STYLE' /tmp/worm-minio.yaml; then
  echo "FAIL: wormS3ForcePathStyle=true must set CLAWQL_WORM_S3_FORCE_PATH_STYLE" >&2
  exit 1
fi
if ! grep -q 'name: CLAWQL_WORM_S3_OBJECT_LOCK_DAYS' /tmp/worm-minio.yaml || ! grep -q 'value: "30"' /tmp/worm-minio.yaml; then
  echo "FAIL: wormS3ObjectLockDays must set CLAWQL_WORM_S3_OBJECT_LOCK_DAYS" >&2
  exit 1
fi
if grep -q 'name: CLAWQL_WORM_S3_VERIFY_OBJECT_LOCK' /tmp/worm-minio.yaml; then
  echo "FAIL: wormS3VerifyObjectLock=false must not set CLAWQL_WORM_S3_VERIFY_OBJECT_LOCK" >&2
  exit 1
fi
rm -f /tmp/worm-minio.yaml
echo "OK: s3 worm remote renders MinIO path style, lock days, and verification off"
for list in dashboard.extraEnv extraEnv extraEnvAppend; do
  must_refuse_managed "CLAWQL_LOCAL_INFERENCE_PAIRING_SECRET" "phone pairing secret in ${list}" \
    --set "${list}[0].name=CLAWQL_LOCAL_INFERENCE_PAIRING_SECRET" \
    --set "${list}[0].value=plaintext-pairing-secret"
  must_refuse_managed "CLAWQL_EMAIL_RESEND_API_KEY" "Resend API key in ${list}" \
    --set "${list}[0].name=CLAWQL_EMAIL_RESEND_API_KEY" \
    --set "${list}[0].value=re_plaintext"
  must_refuse_managed "CLAWQL_ONCALL_WEBHOOK_URL" "on-call webhook in ${list}" \
    --set "${list}[0].name=CLAWQL_ONCALL_WEBHOOK_URL" \
    --set "${list}[0].value=https://hooks.example.test/oncall"
  must_refuse_managed "CLAWQL_AGENT_CHAT_GITHUB_WEBHOOK_SECRET" "Agent Chat webhook secret in ${list}" \
    --set "${list}[0].name=CLAWQL_AGENT_CHAT_GITHUB_WEBHOOK_SECRET" \
    --set "${list}[0].value=plaintext-webhook"
  must_refuse_managed "CLAWQL_WORM_S3_ACCESS_KEY_ID" "worm access key in ${list}" \
    --set "${list}[0].name=CLAWQL_WORM_S3_ACCESS_KEY_ID" \
    --set "${list}[0].value=plaintext-worm-key"
  must_refuse_managed "CLAWQL_OAUTH_GOOGLE_CLIENT_SECRET" "Google client secret in ${list}" \
    --set "${list}[0].name=CLAWQL_OAUTH_GOOGLE_CLIENT_SECRET" \
    --set "${list}[0].value=plaintext-google"
  must_refuse_managed "CLAWQL_WORM_S3_REGION" "worm region in ${list}" \
    --set "${list}[0].name=CLAWQL_WORM_S3_REGION" \
    --set "${list}[0].value=us-east-1"
  must_refuse_managed "CLAWQL_WORM_S3_OBJECT_LOCK_DAYS" "worm lock days in ${list}" \
    --set "${list}[0].name=CLAWQL_WORM_S3_OBJECT_LOCK_DAYS" \
    --set "${list}[0].value=30"
  must_refuse_managed "CLAWQL_WORM_S3_FORCE_PATH_STYLE" "worm path style in ${list}" \
    --set "${list}[0].name=CLAWQL_WORM_S3_FORCE_PATH_STYLE" \
    --set "${list}[0].value=1"
  must_refuse_managed "CLAWQL_WORM_S3_VERIFY_OBJECT_LOCK" "worm lock verification in ${list}" \
    --set "${list}[0].name=CLAWQL_WORM_S3_VERIFY_OBJECT_LOCK" \
    --set "${list}[0].value=1"
done
# Optional features may be left unset. The render must still succeed.
if ! helm template test "${CHART}" --namespace clawql "${_LINT_SECRET[@]}" -f "${CI_PROD}" \
  --set kyverno.imageSignaturePolicy.enabled=false \
  --set dashboard.managed.emailResendApiKeyExistingSecret.name="" \
  --set dashboard.managed.oncallWebhookUrlExistingSecret.name="" \
  --set dashboard.managed.billingAlertEmailExistingSecret.name="" \
  --set dashboard.managed.supportRecoveryTokenExistingSecret.name="" \
  --set dashboard.managed.passkeyRecoveryNotifyUrlExistingSecret.name="" \
  --set dashboard.managed.passkeyEnrollNotifyUrlExistingSecret.name="" \
  --set dashboard.managed.oauthGoogleClientIdExistingSecret.name="" \
  --set dashboard.managed.oauthGoogleClientSecretExistingSecret.name="" \
  --set dashboard.managed.oauthSlackClientIdExistingSecret.name="" \
  --set dashboard.managed.oauthSlackClientSecretExistingSecret.name="" \
  --set dashboard.managed.oauthMicrosoftClientIdExistingSecret.name="" \
  --set dashboard.managed.oauthMicrosoftClientSecretExistingSecret.name="" \
  --set dashboard.managed.agentChatGithubWebhookSecretExistingSecret.name="" \
  --set dashboard.managed.wormRemote="" \
  --set dashboard.managed.wormS3Bucket="" \
  --set dashboard.managed.wormS3AccessKeyIdExistingSecret.name="" \
  --set dashboard.managed.wormS3SecretAccessKeyExistingSecret.name="" >/dev/null 2>"${TMP_ERR}"; then
  echo "FAIL: managed render must succeed when optional hosted secrets are empty" >&2
  cat "${TMP_ERR}" >&2
  exit 1
fi
echo "OK: managed render accepts empty optional hosted secrets"
# The gateway must park approvals in the console's database, not in its own SQLite file.
must_refuse_managed "differs from the console's" "gateway approvals Secret differs from the console's" \
  --set pendingDatabaseUrlExistingSecret.name=some-other-pending-db
must_refuse_managed "differs from the console's" "gateway approvals Secret key differs from the console's" \
  --set pendingDatabaseUrlExistingSecret.name=clawql-dashboard-hosted \
  --set pendingDatabaseUrlExistingSecret.key=otherKey
must_refuse_managed "refuses plaintext pendingDatabaseUrl" "plaintext gateway approvals database URL" \
  --set devAllowWeakSecrets=true \
  --set-string pendingDatabaseUrl=postgres://lab:lab@db:5432/pending
for list in extraEnv extraEnvAppend; do
  must_refuse_managed "CLAWQL_PENDING_DATABASE_URL in extraEnv" "approvals database URL in ${list}" \
    --set "${list}[0].name=CLAWQL_PENDING_DATABASE_URL" \
    --set "${list}[0].value=postgres://lab:lab@db:5432/pending"
done
# The same top-level Secret is accepted when it matches the console's.
if ! helm template test "${CHART}" --namespace clawql "${_LINT_SECRET[@]}" -f "${CI_PROD}" \
  --set kyverno.imageSignaturePolicy.enabled=false \
  --set pendingDatabaseUrlExistingSecret.name=clawql-dashboard-hosted \
  --set pendingDatabaseUrlExistingSecret.key=pendingDatabaseUrl >/dev/null 2>"${TMP_ERR}"; then
  echo "FAIL: a top-level approvals Secret that matches the console's must render" >&2
  cat "${TMP_ERR}" >&2
  exit 1
fi
echo "OK: managed render accepts a top-level approvals Secret that matches the console's"
must_fail_managed "CLAWQL_MANAGED_MULTI_TENANT unset" \
  --set dashboard.managed.multiTenant=false
must_fail_managed "plaintext pending database URL" \
  --set-string dashboard.managed.pendingDatabaseUrl="postgres://example"
must_fail_managed "plaintext state database URL" \
  --set-string dashboard.managed.stateDatabaseUrl="postgres://example"
must_fail_managed "extraEnv overrides CLAWQL_MANAGED_MULTI_TENANT" \
  --set "dashboard.extraEnv[0].name=CLAWQL_MANAGED_MULTI_TENANT" \
  --set "dashboard.extraEnv[0].value=0"
# Without these two the gateway stops counting as hosted (credits/config.ts, isManagedHosting).
for _hosted_flag in CLAWQL_MANAGED_MULTI_TENANT CLAWQL_HOSTED_BILLING; do
  must_fail_managed "gateway extraEnv overrides ${_hosted_flag}" \
    --set "extraEnv[0].name=${_hosted_flag}" \
    --set "extraEnv[0].value=0"
  if ! helm template test "${CHART}" --namespace clawql "${_LINT_SECRET[@]}" -f "${CI_PROD}" \
    --set kyverno.imageSignaturePolicy.enabled=false --show-only templates/deployment.yaml |
    grep -A1 "name: ${_hosted_flag}\$" | grep -q 'value: "1"'; then
    echo "FAIL: the managed gateway does not set ${_hosted_flag}=1" >&2
    exit 1
  fi
done
echo "OK: the managed gateway is marked as hosted"
must_fail_managed "extraEnv overrides CLAWQL_CONSOLE_ORIGIN" \
  --set "dashboard.extraEnv[0].name=CLAWQL_CONSOLE_ORIGIN" \
  --set "dashboard.extraEnv[0].value="
must_fail_managed "extraEnv overrides CLAWQL_PASSKEY_RP_ID" \
  --set "dashboard.extraEnv[0].name=CLAWQL_PASSKEY_RP_ID" \
  --set "dashboard.extraEnv[0].value=evil.example"
must_fail_managed "missing CLAWQL_ERASURE_TOMBSTONES_PATH" \
  --set dashboard.managed.erasureTombstonesPath=""
must_fail_managed "CLAWQL_ERASURE_TOMBSTONES_PATH inside CLAWQL_HOME" \
  --set dashboard.managed.erasureTombstonesPath="/app/.clawql/.clawql/erasure-tombstones.json"
must_fail_managed "missing erasureTombstonesExistingClaim" \
  --set dashboard.managed.erasureTombstonesExistingClaim=""
must_fail_managed "erasureTombstonesClaimAccessMode is ReadWriteOnce (must be ReadWriteMany)" \
  --set dashboard.managed.erasureTombstonesClaimAccessMode=ReadWriteOnce
must_fail_managed "extraEnv overrides CLAWQL_ERASURE_TOMBSTONES_PATH" \
  --set "dashboard.extraEnv[0].name=CLAWQL_ERASURE_TOMBSTONES_PATH" \
  --set "dashboard.extraEnv[0].value=/app/.clawql/bad.json"
must_fail_managed "console data folder is not a permanent volume" \
  --set dashboard.home.existingClaim=""
must_fail_managed "state database without system database" \
  --set dashboard.managed.stateSystemDatabaseUrlExistingSecret.name=""
must_fail_managed "plaintext system database URL" \
  --set-string dashboard.managed.stateSystemDatabaseUrl="postgres://example"
must_fail_managed "NATS nats:// is refused" \
  --set dashboard.managed.natsUrl="nats://nats.example.test:4222"
must_fail_managed "NATS credentials missing" \
  --set dashboard.managed.natsExistingSecret.name=""
must_fail_managed "extraEnv sets CLAWQL_NATS_ALLOW_INSECURE" \
  --set "dashboard.extraEnv[0].name=CLAWQL_NATS_ALLOW_INSECURE" \
  --set "dashboard.extraEnv[0].value=1"
must_fail_managed "chart extraEnv sets gateway CLAWQL_NATS_ALLOW_INSECURE" \
  --set "extraEnv[0].name=CLAWQL_NATS_ALLOW_INSECURE" \
  --set "extraEnv[0].value=1"
must_fail_managed "chart extraEnvAppend sets gateway CLAWQL_NATS_ALLOW_INSECURE" \
  --set "extraEnvAppend[0].name=CLAWQL_NATS_ALLOW_INSECURE" \
  --set "extraEnvAppend[0].value=1"
must_fail_managed "nats.allowInsecure sets gateway CLAWQL_NATS_ALLOW_INSECURE" \
  --set nats.allowInsecure=true
must_fail_managed "in-cluster nats:// listener sets gateway CLAWQL_NATS_ALLOW_INSECURE" \
  --set nats.enabled=true
must_fail_managed "Vault address is loopback" \
  --set dashboard.managed.vaultAddr="http://127.0.0.1:8200"
must_fail_managed "console and gateway runAsUser differ" \
  --set securityContext.runAsUser=65532 \
  --set podSecurityContext.runAsUser=65532
must_fail_managed "console and gateway runAsGroup differ" \
  --set securityContext.runAsGroup=65532 \
  --set podSecurityContext.runAsGroup=65532
must_fail_managed "console and gateway fsGroup differ" \
  --set podSecurityContext.fsGroup=65532
must_fail_managed "gateway Vault login missing" \
  --set gatewayVault.kubernetesAuth.enabled=false
must_fail_managed "gateway Vault login role missing" \
  --set-string gatewayVault.kubernetesAuth.role=""
must_fail_managed "console Vault login missing" \
  --set dashboard.vault.kubernetesAuth.enabled=false
must_fail_managed "console Vault login role missing" \
  --set-string dashboard.vault.kubernetesAuth.role=""
must_fail_managed "console and gateway Vault roles must be distinct" \
  --set-string dashboard.vault.kubernetesAuth.role="clawql-gateway"
must_fail_managed "console and gateway ServiceAccounts must be distinct" \
  --set-string serviceAccount.name="shared-sa" \
  --set-string dashboard.serviceAccount.name="shared-sa"
must_fail_managed "invalid dashboard image digest" \
  --set-string dashboard.image.digest="sha256:not-a-valid-digest"
must_fail_managed "invalid gateway image digest" \
  --set-string image.digest="sha256:not-a-valid-digest"
must_fail_managed "plaintext wormPostgresUrl is refused" \
  --set-string wormPostgresUrl="postgres://example"
must_fail_managed "plaintext dashboard.managed.wormPostgresUrl is refused" \
  --set-string dashboard.managed.wormPostgresUrl="postgres://example"
must_fail_managed "separate dashboard.managed.wormPostgresUrlExistingSecret is refused" \
  --set-string dashboard.managed.wormPostgresUrlExistingSecret.name="separate-worm-secret"
must_fail_managed "gateway extraEnv overrides CLAWQL_WORM_POSTGRES_URL when shared secret is unset" \
  --set-string wormPostgresUrlExistingSecret.name="" \
  --set "extraEnv[0].name=CLAWQL_WORM_POSTGRES_URL" \
  --set "extraEnv[0].value=postgres://gateway-only"
must_fail_managed "gateway extraEnvAppend overrides CLAWQL_WORM_POSTGRES_URL when shared secret is unset" \
  --set-string wormPostgresUrlExistingSecret.name="" \
  --set "extraEnvAppend[0].name=CLAWQL_WORM_POSTGRES_URL" \
  --set "extraEnvAppend[0].value=postgres://gateway-only"
must_fail_managed "console dashboard.extraEnv overrides CLAWQL_WORM_POSTGRES_URL when shared secret is unset" \
  --set-string wormPostgresUrlExistingSecret.name="" \
  --set "dashboard.extraEnv[0].name=CLAWQL_WORM_POSTGRES_URL" \
  --set "dashboard.extraEnv[0].value=postgres://console-only"
must_fail_managed "duplicate gateway extraEnv CLAWQL_WORM_POSTGRES_URL alongside wormPostgresUrlExistingSecret" \
  --set "extraEnv[0].name=CLAWQL_WORM_POSTGRES_URL" \
  --set "extraEnv[0].value=postgres://duplicate"
must_fail_managed "duplicate console dashboard.extraEnv CLAWQL_WORM_POSTGRES_URL alongside wormPostgresUrlExistingSecret" \
  --set "dashboard.extraEnv[0].name=CLAWQL_WORM_POSTGRES_URL" \
  --set "dashboard.extraEnv[0].value=postgres://duplicate"

must_fail_dashboard_on() {
  local desc="$1"
  shift
  local out
  if out="$(
    helm template test "${CHART}" --namespace clawql \
      "${_LINT_SECRET[@]}" \
      --set dashboard.enabled=true \
      --set kyverno.imageSignaturePolicy.enabled=false \
      "$@" \
      2>&1
  )"; then
    echo "FAIL: expected dashboard-on render to fail (${desc})" >&2
    echo "${out}" >&2
    exit 1
  fi
  echo "OK: dashboard-on render refused (${desc})"
}

must_fail_dashboard_on "CLAWQL_WORM_POSTGRES_URL set on gateway only via extraEnv" \
  --set "extraEnv[0].name=CLAWQL_WORM_POSTGRES_URL" \
  --set "extraEnv[0].value=postgres://gateway-only"
must_fail_dashboard_on "CLAWQL_WORM_POSTGRES_URL set on gateway only via extraEnvAppend" \
  --set "extraEnvAppend[0].name=CLAWQL_WORM_POSTGRES_URL" \
  --set "extraEnvAppend[0].value=postgres://gateway-only"
must_fail_dashboard_on "CLAWQL_WORM_POSTGRES_URL set on console only via dashboard.extraEnv" \
  --set "dashboard.extraEnv[0].name=CLAWQL_WORM_POSTGRES_URL" \
  --set "dashboard.extraEnv[0].value=postgres://console-only"
must_fail_dashboard_on "CLAWQL_WORM_POSTGRES_URL differs between gateway extraEnv and dashboard.extraEnv" \
  --set "extraEnv[0].name=CLAWQL_WORM_POSTGRES_URL" \
  --set "extraEnv[0].value=postgres://gateway-db" \
  --set "dashboard.extraEnv[0].name=CLAWQL_WORM_POSTGRES_URL" \
  --set "dashboard.extraEnv[0].value=postgres://console-db"

helm template test "${CHART}" --namespace clawql \
  "${_LINT_SECRET[@]}" \
  -f "${PROD}" \
  -f "${CI_PROD}" \
  --set kyverno.imageSignaturePolicy.enabled=false \
  >"${TMP_PROD}"

KUBE_PROD="$(run_kubeconform -ignore-missing-schemas "${TMP_PROD}")" || {
  echo "FAIL: kubeconform rejected the production managed render" >&2
  echo "${KUBE_PROD}" >&2
  exit 1
}
echo "${KUBE_PROD}"
if grep -q '0 resource found' <<<"${KUBE_PROD}"; then
  echo "FAIL: kubeconform validated 0 resources for production managed render" >&2
  exit 1
fi

python3 - "${TMP_PROD}" <<'PY'
import re
import sys

text = open(sys.argv[1], encoding="utf-8").read()
docs = [d for d in text.split("---") if "app.kubernetes.io/component: dashboard" in d]
if not docs:
    print("FAIL: production render has no dashboard resources", file=sys.stderr)
    sys.exit(1)
joined = "\n".join(docs)

required_plain = [
    'name: CLAWQL_CONSOLE_SURFACE\n              value: "managed"',
    'name: CLAWQL_MANAGED_MULTI_TENANT\n              value: "1"',
    "name: CLAWQL_HOME",
    "name: CLAWQL_CONSOLE_ORIGIN",
    "name: CLAWQL_MANAGED_GATEWAY_URL",
    "name: CLAWQL_PUBLIC_GATEWAY_URL",
    'name: CLAWQL_CLIENT_IP_SOURCE\n              value: "cloudflare"',
    "name: CLAWQL_SUPABASE_URL",
    "name: NEXT_PUBLIC_SUPABASE_URL",
    "name: CLAWQL_PASSKEY_RP_ID",
    "name: CLAWQL_NATS_URL",
    'name: CLAWQL_DASHBOARD_ALLOW_K8S_SYNC\n              value: "0"',
    'name: CLAWQL_HOSTED_BILLING\n              value: "1"',
    'name: CLAWQL_EMAIL_DRY_RUN\n              value: "0"',
    'name: CLAWQL_WORM_REMOTE\n              value: "s3"',
    'name: CLAWQL_WORM_S3_BUCKET\n              value: "clawql-worm-ci"',
    'name: CLAWQL_WORM_S3_REGION\n              value: "us-east-1"',
    'name: CLAWQL_WORM_S3_OBJECT_LOCK_DAYS\n              value: "365"',
    'name: CLAWQL_WORM_S3_VERIFY_OBJECT_LOCK\n              value: "1"',
    "cloud.ontologiql.com",
    'name: CLAWQL_DASHBOARD_VAULT_ADDR\n              value: "http://vault.managed.test:8200"',
    'value: "tls://nats.example.test:4222"',
    "replicas: 1",
]
for needle in required_plain:
    if needle not in joined:
        print(f"FAIL: production dashboard missing {needle!r}", file=sys.stderr)
        sys.exit(1)

secret_envs = [
    "CLAWQL_PENDING_DATABASE_URL",
    "CLAWQL_STATE_DATABASE_URL",
    "CLAWQL_STATE_SYSTEM_DATABASE_URL",
    "CLAWQL_WORM_POSTGRES_URL",
    "CLAWQL_SUPABASE_ANON_KEY",
    "NEXT_PUBLIC_SUPABASE_ANON_KEY",
    "CLAWQL_RATE_LIMIT_HMAC_SECRET",
    "CLAWQL_NATS_PASS",
    "CLAWQL_LOCAL_INFERENCE_PAIRING_SECRET",
    "CLAWQL_EMAIL_RESEND_API_KEY",
    "CLAWQL_ONCALL_WEBHOOK_URL",
    "CLAWQL_BILLING_ALERT_EMAIL",
    "CLAWQL_SUPPORT_RECOVERY_TOKEN",
    "CLAWQL_PASSKEY_RECOVERY_NOTIFY_URL",
    "CLAWQL_PASSKEY_ENROLL_NOTIFY_URL",
    "CLAWQL_OAUTH_GOOGLE_CLIENT_ID",
    "CLAWQL_OAUTH_GOOGLE_CLIENT_SECRET",
    "CLAWQL_OAUTH_SLACK_CLIENT_ID",
    "CLAWQL_OAUTH_SLACK_CLIENT_SECRET",
    "CLAWQL_OAUTH_MICROSOFT_CLIENT_ID",
    "CLAWQL_OAUTH_MICROSOFT_CLIENT_SECRET",
    "CLAWQL_AGENT_CHAT_GITHUB_WEBHOOK_SECRET",
    "CLAWQL_WORM_S3_ACCESS_KEY_ID",
    "CLAWQL_WORM_S3_SECRET_ACCESS_KEY",
]
for name in secret_envs:
    marker = f"name: {name}\n              valueFrom:\n                secretKeyRef:"
    if marker not in joined:
        print(f"FAIL: {name} must come from secretKeyRef", file=sys.stderr)
        sys.exit(1)
    if f"name: {name}\n              value:" in joined:
        print(f"FAIL: {name} must not be a plaintext value", file=sys.stderr)
        sys.exit(1)

for needle in (
    "runAsNonRoot: true",
    "readOnlyRootFilesystem: true",
    "kind: NetworkPolicy",
    "terminationGracePeriodSeconds: 120",
    "runAsUser: 1000",
    "runAsGroup: 1000",
    "fsGroup: 1000",
):
    if needle not in joined:
        print(f"FAIL: production dashboard missing {needle}", file=sys.stderr)
        sys.exit(1)

if "kind: PodDisruptionBudget" in joined:
    print("FAIL: production dashboard disruption budget must stay off with one replica", file=sys.stderr)
    sys.exit(1)
if "replicas: 2" in joined:
    print("FAIL: production dashboard must stay at one replica", file=sys.stderr)
    sys.exit(1)
if "persistentVolumeClaim:" not in text or 'claimName: "clawql-dashboard-home"' not in text:
    print("FAIL: managed console data folder must be a permanent volume", file=sys.stderr)
    sys.exit(1)
if "port: 8200" not in joined:
    print("FAIL: dashboard NetworkPolicy must allow the Vault port", file=sys.stderr)
    sys.exit(1)

gateway = None
for doc in text.split("---"):
    if "kind: Deployment" in doc and "name: clawql-mcp-http\n" in doc and "app.kubernetes.io/component: dashboard" not in doc:
        gateway = doc
        break
if gateway is None:
    print("FAIL: production render missing gateway Deployment", file=sys.stderr)
    sys.exit(1)
for needle in (
    'name: CLAWQL_CONSOLE_SURFACE\n              value: "managed"',
    'name: CLAWQL_AGENT_CHAT_CONSOLE_URL\n              value: "https://cloud.ontologiql.com"',
    'name: CLAWQL_MANAGED_MULTI_TENANT\n              value: "1"',
    'name: CLAWQL_HOME\n              value: "/app/.clawql"',
    'name: CLAWQL_WORM_REMOTE\n              value: "s3"',
    'name: CLAWQL_ERASURE_TOMBSTONES_PATH\n              value: "/var/lib/clawql-tombstones/erasure-tombstones.enc.json"',
    'claimName: "clawql-dashboard-home"',
    'claimName: "clawql-erasure-tombstones"',
    "name: CLAWQL_STATE_DATABASE_URL",
    "name: CLAWQL_STATE_SYSTEM_DATABASE_URL",
    "runAsUser: 1000",
    "runAsGroup: 1000",
    "fsGroup: 1000",
    'name: VAULT_ADDR\n              value: "http://vault.managed.test:8200"',
    'name: VAULT_KUBERNETES_ROLE\n              value: "clawql-gateway"',
    'name: VAULT_KUBERNETES_AUTH_MOUNT\n              value: "kubernetes"',
):
    if needle not in gateway:
        print(f"FAIL: gateway missing {needle!r}", file=sys.stderr)
        sys.exit(1)
if "http://test-hashicorpvault.clawql.svc.cluster.local:8200" in gateway:
    print("FAIL: managed gateway must use dashboard.managed.vaultAddr, not the in-cluster Vault default", file=sys.stderr)
    sys.exit(1)

# T35-5: Verify console and gateway use distinct dedicated ServiceAccounts and distinct Vault k8s auth roles.
console_dep = None
service_accounts = set()
for doc in text.split("---"):
    if "kind: ServiceAccount" in doc:
        for line in doc.splitlines():
            s = line.strip()
            if s.startswith("name:"):
                service_accounts.add(s.split(":", 1)[1].strip().strip('"'))
                break
    if "kind: Deployment" in doc and "app.kubernetes.io/component: dashboard" in doc:
        console_dep = doc

if console_dep is None:
    print("FAIL: production render missing console Deployment", file=sys.stderr)
    sys.exit(1)

def extract_sa(dep_yaml):
    for line in dep_yaml.splitlines():
        s = line.strip()
        if s.startswith("serviceAccountName:"):
            return s.split(":", 1)[1].strip().strip('"')
    return None

def extract_env(dep_yaml, env_name):
    lines = dep_yaml.splitlines()
    for i, line in enumerate(lines):
        if line.strip() == f"- name: {env_name}" and i + 1 < len(lines):
            nxt = lines[i + 1].strip()
            if nxt.startswith("value:"):
                return nxt.split(":", 1)[1].strip().strip('"')
    return None

console_sa = extract_sa(console_dep)
gateway_sa = extract_sa(gateway)
if not console_sa or not gateway_sa or console_sa == "default" or gateway_sa == "default":
    print(f"FAIL: console ({console_sa!r}) and gateway ({gateway_sa!r}) must use dedicated non-default ServiceAccounts", file=sys.stderr)
    sys.exit(1)
if console_sa == gateway_sa:
    print(f"FAIL: console and gateway share ServiceAccount {console_sa!r}", file=sys.stderr)
    sys.exit(1)
if console_sa not in service_accounts or gateway_sa not in service_accounts:
    print(f"FAIL: rendered ServiceAccounts {sorted(service_accounts)} missing console ({console_sa}) or gateway ({gateway_sa})", file=sys.stderr)
    sys.exit(1)

console_role = extract_env(console_dep, "VAULT_KUBERNETES_ROLE")
gateway_role = extract_env(gateway, "VAULT_KUBERNETES_ROLE")
console_vault_addr = extract_env(console_dep, "VAULT_ADDR")
if console_role != "clawql-console" or gateway_role != "clawql-gateway":
    print(f"FAIL: expected Vault roles clawql-console vs clawql-gateway, got {console_role!r} vs {gateway_role!r}", file=sys.stderr)
    sys.exit(1)
if console_vault_addr != "http://vault.managed.test:8200":
    print(f"FAIL: console VAULT_ADDR expected managed vaultAddr, got {console_vault_addr!r}", file=sys.stderr)
    sys.exit(1)

def extract_secret_ref(dep_yaml, env_name):
    lines = dep_yaml.splitlines()
    for i, line in enumerate(lines):
        if line.strip() == f"- name: {env_name}":
            secret_name = None
            secret_key = None
            for sub in lines[i + 1 : i + 8]:
                st = sub.strip()
                if st.startswith("- name:"):
                    break
                if st.startswith("name:"):
                    secret_name = st.split(":", 1)[1].strip().strip('"')
                elif st.startswith("key:"):
                    secret_key = st.split(":", 1)[1].strip().strip('"')
            return (secret_name, secret_key)
    return None

gw_hmac = extract_secret_ref(gateway, "CLAWQL_RATE_LIMIT_HMAC_SECRET")
if not gw_hmac or not gw_hmac[0] or gw_hmac != extract_secret_ref(console_dep, "CLAWQL_RATE_LIMIT_HMAC_SECRET"):
    print(f"FAIL: gateway CLAWQL_RATE_LIMIT_HMAC_SECRET must use the console's secretKeyRef, got {gw_hmac!r}", file=sys.stderr)
    sys.exit(1)
if console_dep.count("path: /api/healthz") != 3 or "/api/k8s/health" in console_dep:
    print("FAIL: console startup, readiness, and liveness probes must use /api/healthz (/api/k8s/health is 404 when hosted)", file=sys.stderr)
    sys.exit(1)

gw_worm_pg = extract_secret_ref(gateway, "CLAWQL_WORM_POSTGRES_URL")
console_worm_pg = extract_secret_ref(console_dep, "CLAWQL_WORM_POSTGRES_URL")
if gw_worm_pg != ("clawql-dashboard-hosted", "wormPostgresUrl") or console_worm_pg != gw_worm_pg:
    print(
        f"FAIL: CLAWQL_WORM_POSTGRES_URL must render identically on gateway ({gw_worm_pg!r}) and console ({console_worm_pg!r})",
        file=sys.stderr,
    )
    sys.exit(1)

if extract_secret_ref(console_dep, "CLAWQL_SUPABASE_SERVICE_ROLE_KEY") != ("clawql-dashboard-hosted", "supabaseServiceRoleKey"):
    print("FAIL: the console must get CLAWQL_SUPABASE_SERVICE_ROLE_KEY from its Secret", file=sys.stderr)
    sys.exit(1)
if extract_secret_ref(console_dep, "CLAWQL_LOCAL_INFERENCE_PAIRING_SECRET") != ("clawql-dashboard-hosted", "localInferencePairingSecret"):
    print("FAIL: the console must get CLAWQL_LOCAL_INFERENCE_PAIRING_SECRET from its Secret", file=sys.stderr)
    sys.exit(1)
if extract_secret_ref(gateway, "CLAWQL_LOCAL_INFERENCE_PAIRING_SECRET") is not None:
    print("FAIL: the gateway must not get the phone pairing secret", file=sys.stderr)
    sys.exit(1)
for console_only in (
    "CLAWQL_EMAIL_RESEND_API_KEY",
    "CLAWQL_ONCALL_WEBHOOK_URL",
    "CLAWQL_BILLING_ALERT_EMAIL",
    "CLAWQL_SUPPORT_RECOVERY_TOKEN",
    "CLAWQL_PASSKEY_RECOVERY_NOTIFY_URL",
    "CLAWQL_PASSKEY_ENROLL_NOTIFY_URL",
    "CLAWQL_AGENT_CHAT_GITHUB_WEBHOOK_SECRET",
):
    if extract_secret_ref(console_dep, console_only) is None:
        print(f"FAIL: the console must get {console_only} from a Secret", file=sys.stderr)
        sys.exit(1)
    if extract_secret_ref(gateway, console_only) is not None or f"name: {console_only}" in gateway:
        print(f"FAIL: the gateway must not get {console_only}", file=sys.stderr)
        sys.exit(1)
for oauth_name, oauth_key in (
    ("CLAWQL_OAUTH_GOOGLE_CLIENT_ID", "oauthGoogleClientId"),
    ("CLAWQL_OAUTH_GOOGLE_CLIENT_SECRET", "oauthGoogleClientSecret"),
    ("CLAWQL_OAUTH_SLACK_CLIENT_ID", "oauthSlackClientId"),
    ("CLAWQL_OAUTH_SLACK_CLIENT_SECRET", "oauthSlackClientSecret"),
    ("CLAWQL_OAUTH_MICROSOFT_CLIENT_ID", "oauthMicrosoftClientId"),
    ("CLAWQL_OAUTH_MICROSOFT_CLIENT_SECRET", "oauthMicrosoftClientSecret"),
):
    console_oauth = extract_secret_ref(console_dep, oauth_name)
    gateway_oauth = extract_secret_ref(gateway, oauth_name)
    if console_oauth != ("clawql-dashboard-hosted", oauth_key) or gateway_oauth != console_oauth:
        print(
            f"FAIL: {oauth_name} must render identically on gateway ({gateway_oauth!r}) and console ({console_oauth!r})",
            file=sys.stderr,
        )
        sys.exit(1)
gw_worm_key = extract_secret_ref(gateway, "CLAWQL_WORM_S3_ACCESS_KEY_ID")
console_worm_key = extract_secret_ref(console_dep, "CLAWQL_WORM_S3_ACCESS_KEY_ID")
if gw_worm_key != ("clawql-dashboard-hosted", "wormS3AccessKeyId") or console_worm_key != gw_worm_key:
    print("FAIL: CLAWQL_WORM_S3_ACCESS_KEY_ID must render identically on gateway and console", file=sys.stderr)
    sys.exit(1)
gw_worm_secret = extract_secret_ref(gateway, "CLAWQL_WORM_S3_SECRET_ACCESS_KEY")
console_worm_secret = extract_secret_ref(console_dep, "CLAWQL_WORM_S3_SECRET_ACCESS_KEY")
if gw_worm_secret != ("clawql-dashboard-hosted", "wormS3SecretAccessKey") or console_worm_secret != gw_worm_secret:
    print("FAIL: CLAWQL_WORM_S3_SECRET_ACCESS_KEY must render identically on gateway and console", file=sys.stderr)
    sys.exit(1)
others = [d for d in text.split("---") if d != console_dep and re.search("service_?role_?key", d, re.I)]
if others:
    print("FAIL: only the console may refer to the Supabase service role key, found:\n" + others[0], file=sys.stderr)
    sys.exit(1)

gw_conn_key = extract_secret_ref(gateway, "CLAWQL_CONNECTION_SECRETS_KEY")
console_conn_key = extract_secret_ref(console_dep, "CLAWQL_CONNECTION_SECRETS_KEY")
if gw_conn_key != ("clawql-dashboard-hosted", "connectionSecretsKey") or console_conn_key != gw_conn_key:
    print(
        f"FAIL: CLAWQL_CONNECTION_SECRETS_KEY must render identically on gateway ({gw_conn_key!r}) and console ({console_conn_key!r})",
        file=sys.stderr,
    )
    sys.exit(1)

gw_signing = extract_secret_ref(gateway, "CLAWQL_MCP_OAUTH_SIGNING_SECRET")
console_signing = extract_secret_ref(console_dep, "CLAWQL_MCP_OAUTH_SIGNING_SECRET")
if gw_signing != ("clawql-dashboard-hosted", "mcpOAuthSigningSecret") or console_signing != gw_signing:
    print(
        f"FAIL: CLAWQL_MCP_OAUTH_SIGNING_SECRET must render identically on gateway ({gw_signing!r}) and console ({console_signing!r})",
        file=sys.stderr,
    )
    sys.exit(1)

gw_pending = extract_secret_ref(gateway, "CLAWQL_PENDING_DATABASE_URL")
console_pending = extract_secret_ref(console_dep, "CLAWQL_PENDING_DATABASE_URL")
if not console_pending or not console_pending[0] or gw_pending != console_pending:
    print(
        f"FAIL: the gateway must park approvals in the console's database ({console_pending!r}), got {gw_pending!r}",
        file=sys.stderr,
    )
    sys.exit(1)
for dep_name, dep in (("gateway", gateway), ("console", console_dep)):
    if 'name: CLAWQL_PENDING_STORE\n              value: "postgres"' not in dep:
        print(f"FAIL: the managed {dep_name} must use the Postgres approvals store", file=sys.stderr)
        sys.exit(1)

print("OK: production managed dashboard settings")
print("OK: production managed console stays at one replica")
print("OK: production disruption budget stays off")
print("OK: managed gateway uses the managed Vault address and login")
print(f"OK: distinct ServiceAccounts ({console_sa} vs {gateway_sa}) and Vault roles ({console_role} vs {gateway_role})")
print(f"OK: shared CLAWQL_WORM_POSTGRES_URL secretKeyRef identical on gateway and console ({gw_worm_pg})")
PY

# Staging must also refuse to render if rateLimitHmacSecretExistingSecret is empty.
if helm template test "${CHART}" --namespace clawql-staging \
  "${_LINT_SECRET[@]}" \
  -f "${STAGING}" \
  -f "${CI_STAGING}" \
  --set dashboard.managed.rateLimitHmacSecretExistingSecret.name="" \
  --set kyverno.imageSignaturePolicy.enabled=false >/dev/null 2>&1; then
  echo "FAIL: expected staging managed render to fail without rateLimitHmacSecretExistingSecret" >&2
  exit 1
fi
echo "OK: staging managed render refused (missing CLAWQL_RATE_LIMIT_HMAC_SECRET secretKeyRef)"

# T30b: staging overlay matches production architecture with isolated staging resources.
helm lint "${CHART}" \
  "${_LINT_SECRET[@]}" \
  -f "${STAGING}" \
  -f "${CI_STAGING}" \
  --set kyverno.imageSignaturePolicy.enabled=false >/dev/null

helm template test "${CHART}" --namespace clawql-staging \
  "${_LINT_SECRET[@]}" \
  -f "${STAGING}" \
  -f "${CI_STAGING}" \
  --set kyverno.imageSignaturePolicy.enabled=false \
  >"${TMP_STAGING}"

KUBE_STAGING="$(run_kubeconform -ignore-missing-schemas "${TMP_STAGING}")" || {
  echo "FAIL: kubeconform rejected the staging managed render" >&2
  echo "${KUBE_STAGING}" >&2
  exit 1
}
echo "${KUBE_STAGING}"
if grep -q '0 resource found' <<<"${KUBE_STAGING}"; then
  echo "FAIL: kubeconform validated 0 resources for staging managed render" >&2
  exit 1
fi

python3 - "${TMP_STAGING}" <<'PY'
import sys

text = open(sys.argv[1], encoding="utf-8").read()
docs = [d for d in text.split("---") if "app.kubernetes.io/component: dashboard" in d]
if not docs:
    print("FAIL: staging render has no dashboard resources", file=sys.stderr)
    sys.exit(1)
joined = "\n".join(docs)

if "cloud.ontologiql.com" in text:
    print("FAIL: staging render must not reference production host cloud.ontologiql.com", file=sys.stderr)
    sys.exit(1)
if "CLAWQL_NATS_ALLOW_INSECURE" in text:
    print("FAIL: staging render must never set CLAWQL_NATS_ALLOW_INSECURE", file=sys.stderr)
    sys.exit(1)

required_plain = [
    'name: CLAWQL_CONSOLE_SURFACE\n              value: "managed"',
    'name: CLAWQL_MANAGED_MULTI_TENANT\n              value: "1"',
    "name: CLAWQL_HOME",
    'name: CLAWQL_CONSOLE_ORIGIN\n              value: "https://staging.ontologiql.com"',
    'name: CLAWQL_PASSKEY_RP_ID\n              value: "staging.ontologiql.com"',
    'name: CLAWQL_PUBLIC_GATEWAY_URL\n              value: "https://staging.ontologiql.com"',
    'name: CLAWQL_CLIENT_IP_SOURCE\n              value: "cloudflare"',
    'name: CLAWQL_DASHBOARD_ALLOW_K8S_SYNC\n              value: "0"',
    'name: CLAWQL_HOSTED_BILLING\n              value: "1"',
    'name: CLAWQL_DASHBOARD_VAULT_ADDR\n              value: "http://vault.staging.test:8200"',
    'name: VAULT_KUBERNETES_ROLE\n              value: "clawql-console-staging"',
    'value: "tls://nats.staging.example.test:4222"',
    'name: CLAWQL_SUPABASE_URL\n              value: "https://staging-example.supabase.co"',
    "runAsNonRoot: true",
    "readOnlyRootFilesystem: true",
    "kind: NetworkPolicy",
    "terminationGracePeriodSeconds: 120",
    "runAsUser: 1000",
    "runAsGroup: 1000",
    "fsGroup: 1000",
]
for needle in required_plain:
    if needle not in joined:
        print(f"FAIL: staging dashboard missing {needle!r}", file=sys.stderr)
        sys.exit(1)

for name in (
    "CLAWQL_PENDING_DATABASE_URL",
    "CLAWQL_STATE_DATABASE_URL",
    "CLAWQL_STATE_SYSTEM_DATABASE_URL",
    "CLAWQL_WORM_POSTGRES_URL",
    "CLAWQL_SUPABASE_ANON_KEY",
    "NEXT_PUBLIC_SUPABASE_ANON_KEY",
    "CLAWQL_RATE_LIMIT_HMAC_SECRET",
    "CLAWQL_NATS_PASS",
    "CLAWQL_LOCAL_INFERENCE_PAIRING_SECRET",
    "CLAWQL_EMAIL_RESEND_API_KEY",
    "CLAWQL_ONCALL_WEBHOOK_URL",
    "CLAWQL_BILLING_ALERT_EMAIL",
    "CLAWQL_SUPPORT_RECOVERY_TOKEN",
    "CLAWQL_PASSKEY_RECOVERY_NOTIFY_URL",
    "CLAWQL_PASSKEY_ENROLL_NOTIFY_URL",
    "CLAWQL_OAUTH_GOOGLE_CLIENT_ID",
    "CLAWQL_OAUTH_GOOGLE_CLIENT_SECRET",
    "CLAWQL_OAUTH_SLACK_CLIENT_ID",
    "CLAWQL_OAUTH_SLACK_CLIENT_SECRET",
    "CLAWQL_OAUTH_MICROSOFT_CLIENT_ID",
    "CLAWQL_OAUTH_MICROSOFT_CLIENT_SECRET",
    "CLAWQL_AGENT_CHAT_GITHUB_WEBHOOK_SECRET",
    "CLAWQL_WORM_S3_ACCESS_KEY_ID",
    "CLAWQL_WORM_S3_SECRET_ACCESS_KEY",
):
    marker = f"name: {name}\n              valueFrom:\n                secretKeyRef:"
    if marker not in joined:
        print(f"FAIL: staging {name} must come from secretKeyRef", file=sys.stderr)
        sys.exit(1)
    if f"name: {name}\n              value:" in joined:
        print(f"FAIL: staging {name} must not be a plaintext value", file=sys.stderr)
        sys.exit(1)

if 'claimName: "clawql-dashboard-home-staging"' not in text:
    print("FAIL: staging must mount its dedicated clawql-dashboard-home-staging PVC", file=sys.stderr)
    sys.exit(1)
if 'claimName: "clawql-erasure-tombstones-staging"' not in text:
    print("FAIL: staging must mount its dedicated clawql-erasure-tombstones-staging PVC", file=sys.stderr)
    sys.exit(1)

console_dep = None
gateway = None
for doc in text.split("---"):
    if "kind: Deployment" not in doc:
        continue
    if "app.kubernetes.io/component: dashboard" in doc:
        console_dep = doc
    elif "name: clawql-mcp-http\n" in doc:
        gateway = doc
if console_dep is None:
    print("FAIL: staging render missing console Deployment", file=sys.stderr)
    sys.exit(1)
if gateway is None:
    print("FAIL: staging render missing gateway Deployment", file=sys.stderr)
    sys.exit(1)
for needle in (
    'name: CLAWQL_CONSOLE_SURFACE\n              value: "managed"',
    'name: CLAWQL_AGENT_CHAT_CONSOLE_URL\n              value: "https://staging.ontologiql.com"',
    'name: CLAWQL_WORM_REMOTE\n              value: "s3"',
    'name: CLAWQL_MANAGED_MULTI_TENANT\n              value: "1"',
    'name: VAULT_ADDR\n              value: "http://vault.staging.test:8200"',
    'name: VAULT_KUBERNETES_ROLE\n              value: "clawql-gateway-staging"',
    'claimName: "clawql-dashboard-home-staging"',
    'claimName: "clawql-erasure-tombstones-staging"',
):
    if needle not in gateway:
        print(f"FAIL: staging gateway missing {needle!r}", file=sys.stderr)
        sys.exit(1)

def extract_secret_ref(doc, env_name):
    lines = doc.splitlines()
    for i, line in enumerate(lines):
        if line.strip() == f"- name: {env_name}":
            secret_name = secret_key = None
            for sub in lines[i + 1 : i + 8]:
                st = sub.strip()
                if st.startswith("- name:"):
                    break
                if st.startswith("name:"):
                    secret_name = st.split(":", 1)[1].strip().strip('"')
                elif st.startswith("key:"):
                    secret_key = st.split(":", 1)[1].strip().strip('"')
            return (secret_name, secret_key)
    return None

gw_hmac = extract_secret_ref(gateway, "CLAWQL_RATE_LIMIT_HMAC_SECRET")
if not gw_hmac or not gw_hmac[0] or gw_hmac != extract_secret_ref(console_dep, "CLAWQL_RATE_LIMIT_HMAC_SECRET"):
    print(f"FAIL: gateway CLAWQL_RATE_LIMIT_HMAC_SECRET must use the console's secretKeyRef, got {gw_hmac!r}", file=sys.stderr)
    sys.exit(1)
for oauth_name, oauth_key in (
    ("CLAWQL_OAUTH_GOOGLE_CLIENT_ID", "oauthGoogleClientId"),
    ("CLAWQL_OAUTH_GOOGLE_CLIENT_SECRET", "oauthGoogleClientSecret"),
    ("CLAWQL_OAUTH_SLACK_CLIENT_ID", "oauthSlackClientId"),
    ("CLAWQL_OAUTH_SLACK_CLIENT_SECRET", "oauthSlackClientSecret"),
    ("CLAWQL_OAUTH_MICROSOFT_CLIENT_ID", "oauthMicrosoftClientId"),
    ("CLAWQL_OAUTH_MICROSOFT_CLIENT_SECRET", "oauthMicrosoftClientSecret"),
):
    console_oauth = extract_secret_ref(console_dep, oauth_name)
    gateway_oauth = extract_secret_ref(gateway, oauth_name)
    if console_oauth != ("clawql-dashboard-staging-hosted", oauth_key) or gateway_oauth != console_oauth:
        print(
            f"FAIL: staging {oauth_name} must render identically on gateway ({gateway_oauth!r}) and console ({console_oauth!r})",
            file=sys.stderr,
        )
        sys.exit(1)
if console_dep.count("path: /api/healthz") != 3 or "/api/k8s/health" in console_dep:
    print("FAIL: console startup, readiness, and liveness probes must use /api/healthz (/api/k8s/health is 404 when hosted)", file=sys.stderr)
    sys.exit(1)

gw_worm_pg = extract_secret_ref(gateway, "CLAWQL_WORM_POSTGRES_URL")
console_worm_pg = extract_secret_ref(console_dep, "CLAWQL_WORM_POSTGRES_URL")
if gw_worm_pg != ("clawql-staging-worm-postgres-url", "wormPostgresUrl") or console_worm_pg != gw_worm_pg:
    print(
        f"FAIL: staging CLAWQL_WORM_POSTGRES_URL must render identically on gateway ({gw_worm_pg!r}) and console ({console_worm_pg!r})",
        file=sys.stderr,
    )
    sys.exit(1)

for env_name in ("CLAWQL_MCP_OAUTH_SIGNING_SECRET", "CLAWQL_PENDING_DATABASE_URL"):
    staging_gw = extract_secret_ref(gateway, env_name)
    staging_console = extract_secret_ref(console_dep, env_name)
    if not staging_console or not staging_console[0] or staging_gw != staging_console:
        print(
            f"FAIL: staging {env_name} must render identically on gateway ({staging_gw!r}) and console ({staging_console!r})",
            file=sys.stderr,
        )
        sys.exit(1)

print("OK: staging managed dashboard and gateway settings match production architecture with isolated resources")
print(f"OK: staging shared CLAWQL_WORM_POSTGRES_URL secretKeyRef identical on gateway and console ({gw_worm_pg})")
PY

# Staging must refuse insecure NATS (plain nats:// or CLAWQL_NATS_ALLOW_INSECURE=1).
if helm template test "${CHART}" --namespace clawql-staging \
  "${_LINT_SECRET[@]}" \
  -f "${STAGING}" \
  -f "${CI_STAGING}" \
  --set kyverno.imageSignaturePolicy.enabled=false \
  --set dashboard.managed.natsUrl="nats://nats.staging.example.test:4222" >/dev/null 2>&1; then
  echo "FAIL: staging render accepted plain nats:// URL" >&2
  exit 1
fi
if helm template test "${CHART}" --namespace clawql-staging \
  "${_LINT_SECRET[@]}" \
  -f "${STAGING}" \
  -f "${CI_STAGING}" \
  --set kyverno.imageSignaturePolicy.enabled=false \
  --set "dashboard.extraEnv[0].name=CLAWQL_NATS_ALLOW_INSECURE" \
  --set "dashboard.extraEnv[0].value=1" >/dev/null 2>&1; then
  echo "FAIL: staging render accepted CLAWQL_NATS_ALLOW_INSECURE=1" >&2
  exit 1
fi
echo "OK: staging managed render refuses plain nats:// and CLAWQL_NATS_ALLOW_INSECURE=1"

# Staging immutable digest render passes kubeconform.
TMP_STAGING_DIGEST="$(mktemp --suffix=.yaml)"
TEST_DIGEST="sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
TEST_GATEWAY_DIGEST="sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210"
helm template test "${CHART}" --namespace clawql-staging \
  "${_LINT_SECRET[@]}" \
  -f "${STAGING}" \
  -f "${CI_STAGING}" \
  --set kyverno.imageSignaturePolicy.enabled=false \
  --set-string "dashboard.image.digest=${TEST_DIGEST}" \
  --set-string "image.digest=${TEST_GATEWAY_DIGEST}" \
  >"${TMP_STAGING_DIGEST}"
run_kubeconform -ignore-missing-schemas "${TMP_STAGING_DIGEST}" >/dev/null
if ! grep -q "image: \"ghcr.io/danielsmithdevelopment/clawql-dashboard@${TEST_DIGEST}\"" "${TMP_STAGING_DIGEST}"; then
  echo "FAIL: staging dashboard.image.digest did not render immutable image reference" >&2
  rm -f "${TMP_STAGING_DIGEST}"
  exit 1
fi
if ! grep -q "image: \"ghcr.io/danielsmithdevelopment/clawql-mcp@${TEST_GATEWAY_DIGEST}\"" "${TMP_STAGING_DIGEST}"; then
  echo "FAIL: staging image.digest did not render immutable gateway image reference" >&2
  rm -f "${TMP_STAGING_DIGEST}"
  exit 1
fi
rm -f "${TMP_STAGING_DIGEST}"
echo "OK: staging immutable digest render validated with kubeconform"

# Non-managed dashboard-on render with shared wormPostgresUrlExistingSecret sets CLAWQL_WORM_POSTGRES_URL on BOTH Deployments.
TMP_WORM_SHARED="$(mktemp --suffix=.yaml)"
helm template test "${CHART}" --namespace clawql \
  "${_LINT_SECRET[@]}" \
  --set dashboard.enabled=true \
  --set kyverno.imageSignaturePolicy.enabled=false \
  --set-string wormPostgresUrlExistingSecret.name="shared-worm-pg" \
  --set-string wormPostgresUrlExistingSecret.key="url" \
  >"${TMP_WORM_SHARED}"
run_kubeconform "${TMP_WORM_SHARED}" >/dev/null
python3 - "${TMP_WORM_SHARED}" <<'PY'
import sys

text = open(sys.argv[1], encoding="utf-8").read()
gw = dash = None
for doc in text.split("---"):
    if "kind: Deployment" not in doc:
        continue
    if "app.kubernetes.io/component: dashboard" in doc:
        dash = doc
    elif "name: test-clawql-mcp\n" in doc or "name: clawql-mcp-http\n" in doc:
        gw = doc
if not gw or not dash:
    print("FAIL: shared wormPostgresUrlExistingSecret render missing gateway or console Deployment", file=sys.stderr)
    sys.exit(1)
expected = 'name: CLAWQL_WORM_POSTGRES_URL\n              valueFrom:\n                secretKeyRef:\n                  name: "shared-worm-pg"\n                  key: "url"'
if expected not in gw or expected not in dash:
    print("FAIL: shared wormPostgresUrlExistingSecret did not render identically on BOTH gateway and console Deployments", file=sys.stderr)
    sys.exit(1)
print("OK: shared wormPostgresUrlExistingSecret renders identically on both gateway and console Deployments (kubeconform valid)")
PY
rm -f "${TMP_WORM_SHARED}"

# State Postgres stays optional until T29b.
TMP_DIGEST="$(mktemp --suffix=.yaml)"
TEST_DIGEST="sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
TEST_GATEWAY_DIGEST="sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210"
helm template test "${CHART}" --namespace clawql \
  "${_LINT_SECRET[@]}" \
  -f "${PROD}" \
  -f "${CI_PROD}" \
  --set kyverno.imageSignaturePolicy.enabled=false \
  --set-string "dashboard.image.digest=${TEST_DIGEST}" \
  --set-string "image.digest=${TEST_GATEWAY_DIGEST}" \
  >"${TMP_DIGEST}"
run_kubeconform -ignore-missing-schemas "${TMP_DIGEST}" >/dev/null
if ! grep -q "image: \"ghcr.io/danielsmithdevelopment/clawql-dashboard@${TEST_DIGEST}\"" "${TMP_DIGEST}"; then
  echo "FAIL: dashboard.image.digest did not render immutable repository@sha256:... image reference" >&2
  rm -f "${TMP_DIGEST}"
  exit 1
fi
if ! grep -q "image: \"ghcr.io/danielsmithdevelopment/clawql-mcp@${TEST_GATEWAY_DIGEST}\"" "${TMP_DIGEST}"; then
  echo "FAIL: image.digest did not render immutable gateway repository@sha256:... image reference" >&2
  rm -f "${TMP_DIGEST}"
  exit 1
fi
rm -f "${TMP_DIGEST}"
echo "OK: dashboard.image.digest and image.digest render immutable repository@sha256:... images"

TMP_NO_STATE="$(mktemp --suffix=.yaml)"
helm template test "${CHART}" --namespace clawql \
  "${_LINT_SECRET[@]}" \
  -f "${CI_PROD}" \
  --set kyverno.imageSignaturePolicy.enabled=false \
  --set dashboard.managed.stateDatabaseUrlExistingSecret.name="" \
  --set dashboard.managed.stateSystemDatabaseUrlExistingSecret.name="" \
  >"${TMP_NO_STATE}"
if grep -q "name: CLAWQL_STATE_DATABASE_URL" "${TMP_NO_STATE}"; then
  echo "FAIL: CLAWQL_STATE_DATABASE_URL must stay optional until T29b" >&2
  exit 1
fi
echo "OK: managed render succeeds without CLAWQL_STATE_DATABASE_URL"
rm -f "${TMP_NO_STATE}"

# The gateway's OAuth limits read the visitor's address from the same header as the console.
render_gateway_ip_source() {
  helm template test "${CHART}" --namespace clawql "${_LINT_SECRET[@]}" \
    --set kyverno.imageSignaturePolicy.enabled=false \
    --show-only templates/deployment.yaml "$@" \
    | { grep -A1 -E '^ +- name: CLAWQL_CLIENT_IP_SOURCE$' || true; } \
    | sed -n 's/^ *value: "\(.*\)"$/\1/p'
}
expect_gateway_ip_source() {
  local want="$1" got
  shift
  got="$(render_gateway_ip_source "$@")"
  if [[ "${got}" != "${want}" ]]; then
    echo "FAIL: gateway CLAWQL_CLIENT_IP_SOURCE expected '${want}', got '${got}' ($*)" >&2
    exit 1
  fi
}
expect_gateway_ip_source cloudflare -f "${PROD}" -f "${CI_PROD}"
expect_gateway_ip_source cloudflare -f "${CI_PROD}" --set dashboard.managed.clientIpSource=""
expect_gateway_ip_source xff:1 -f "${CI_PROD}" --set dashboard.managed.clientIpSource=xff:1
expect_gateway_ip_source none -f "${CI_PROD}" --set dashboard.managed.clientIpSource=none
expect_gateway_ip_source ""
echo "OK: managed gateway takes CLAWQL_CLIENT_IP_SOURCE from dashboard.managed.clientIpSource"

# Both servers must know how long Kubernetes waits, or they are killed before everything is saved.
expect_grace() {
  local template="$1" want="$2" rendered
  shift 2
  rendered="$(helm template test "${CHART}" --namespace clawql "${_LINT_SECRET[@]}" \
    --show-only "templates/${template}.yaml" "$@")"
  if ! grep -qE "^      terminationGracePeriodSeconds: ${want}$" <<<"${rendered}" \
    || ! grep -A1 'name: CLAWQL_SHUTDOWN_GRACE_SECONDS$' <<<"${rendered}" | grep -q "value: \"${want}\""; then
    echo "FAIL: ${template} grace period and CLAWQL_SHUTDOWN_GRACE_SECONDS must both be ${want} ($*)" >&2
    exit 1
  fi
}
expect_grace deployment 30
expect_grace deployment 90 --set terminationGracePeriodSeconds=90
expect_grace dashboard-deployment 120 --set dashboard.enabled=true
expect_grace dashboard-deployment 60 --set dashboard.enabled=true --set dashboard.terminationGracePeriodSeconds=60
echo "OK: gateway and console stop limits follow terminationGracePeriodSeconds"

# Disruption budget stays off with a single copy.
TMP_ONE="$(mktemp --suffix=.yaml)"
helm template test "${CHART}" --namespace clawql \
  "${_LINT_SECRET[@]}" \
  -f "${CI_PROD}" \
  --set kyverno.imageSignaturePolicy.enabled=false \
  --set dashboard.replicaCount=1 \
  --set dashboard.podDisruptionBudget.enabled=true \
  >"${TMP_ONE}"
python3 - "${TMP_ONE}" <<'PY'
import sys
text = open(sys.argv[1], encoding="utf-8").read()
for doc in text.split("---"):
    if "kind: PodDisruptionBudget" in doc and "app.kubernetes.io/component: dashboard" in doc:
        print("FAIL: dashboard disruption budget must stay off with one replica", file=sys.stderr)
        sys.exit(1)
print("OK: disruption budget off with one replica")
PY
rm -f "${TMP_ONE}"

# External Postgres must be reachable when in-cluster stores.postgres is off.
helm template test "${CHART}" --namespace clawql \
  "${_LINT_SECRET[@]}" \
  -f "${PROD}" \
  -f "${CI_PROD}" \
  --set kyverno.imageSignaturePolicy.enabled=false \
  --set stores.postgres.enabled=false \
  --set documentPipeline.enabled=false \
  >"${TMP_PG}"

python3 - "${TMP_PG}" <<'PY'
import sys

text = open(sys.argv[1], encoding="utf-8").read()
policy = None
for doc in text.split("---"):
    if "kind: NetworkPolicy" in doc and "app.kubernetes.io/component: dashboard" in doc:
        policy = doc
        break
if policy is None:
    print("FAIL: production render missing dashboard NetworkPolicy", file=sys.stderr)
    sys.exit(1)
if "stores-postgres" in policy:
    print("FAIL: expected no in-cluster stores-postgres rule when stores.postgres.enabled=false", file=sys.stderr)
    sys.exit(1)
if "port: 5432" not in policy:
    print("FAIL: managed dashboard NetworkPolicy must allow TCP 5432 for external Postgres", file=sys.stderr)
    sys.exit(1)
print("OK: managed NetworkPolicy allows external Postgres on 5432")
PY

# Shared CLAWQL_HOME: a 0600 file written as the console user must be readable
# and updatable as the gateway user. File modes stay 0600.
python3 - "${TMP_PROD}" <<'PY'
import os
import subprocess
import sys
import tempfile

text = open(sys.argv[1], encoding="utf-8").read()

def deployment_ids(pred):
    for doc in text.split("---"):
        if "kind: Deployment" not in doc or not pred(doc):
            continue
        user = group = None
        for line in doc.splitlines():
            stripped = line.strip()
            if stripped.startswith("runAsUser:") and user is None:
                user = int(stripped.split(":", 1)[1])
            if stripped.startswith("runAsGroup:") and group is None:
                group = int(stripped.split(":", 1)[1])
        return user, group
    return None, None

console_user, console_group = deployment_ids(
    lambda doc: "app.kubernetes.io/component: dashboard" in doc
)
gateway_user, gateway_group = deployment_ids(
    lambda doc: "name: clawql-mcp-http\n" in doc and "app.kubernetes.io/component: dashboard" not in doc
)
if None in (console_user, console_group, gateway_user, gateway_group):
    print("FAIL: could not read console and gateway runAsUser/runAsGroup", file=sys.stderr)
    sys.exit(1)
if (console_user, console_group) != (gateway_user, gateway_group):
    print(
        f"FAIL: console identity {console_user}:{console_group} differs from gateway {gateway_user}:{gateway_group}",
        file=sys.stderr,
    )
    sys.exit(1)

workdir = tempfile.mkdtemp(prefix="clawql-home-uid-")
path = os.path.join(workdir, "api-keys.json")
writer = (
    "import os,sys\n"
    "path=sys.argv[1]\n"
    "fd=os.open(path, os.O_WRONLY|os.O_CREAT|os.O_TRUNC, 0o600)\n"
    "os.write(fd, b'console-wrote')\n"
    "os.close(fd)\n"
    "os.chmod(path, 0o600)\n"
    "mode=os.stat(path).st_mode & 0o777\n"
    "if mode != 0o600:\n"
    "    raise SystemExit('console write mode was %s, expected 0600' % oct(mode))\n"
)
cleanup = (
    "import os,sys\n"
    "path=sys.argv[1]\n"
    "if os.path.exists(path):\n"
    "    os.remove(path)\n"
)
reader = (
    "import os,sys\n"
    "path=sys.argv[1]\n"
    "data=open(path,'rb').read()\n"
    "if data != b'console-wrote':\n"
    "    raise SystemExit('gateway could not read console file')\n"
    "fd=os.open(path, os.O_WRONLY|os.O_TRUNC)\n"
    "os.write(fd, b'gateway-updated')\n"
    "os.close(fd)\n"
    "os.chmod(path, 0o600)\n"
    "mode=os.stat(path).st_mode & 0o777\n"
    "if mode != 0o600:\n"
    "    raise SystemExit('file mode loosened to %s' % oct(mode))\n"
)

def run_as(uid, gid, code, target):
    cmd = [
        "sudo", "-n", "setpriv",
        f"--reuid={uid}", f"--regid={gid}", "--clear-groups",
        "python3", "-c", code, target,
    ]
    subprocess.run(cmd, check=True)

try:
    os.chmod(workdir, 0o777)
    run_as(console_user, console_group, writer, path)
    run_as(gateway_user, gateway_group, reader, path)
    verify = (
        "import sys\n"
        "data=open(sys.argv[1], encoding='utf-8').read()\n"
        "if data != 'gateway-updated':\n"
        "    raise SystemExit('gateway update of the console file did not stick')\n"
    )
    run_as(gateway_user, gateway_group, verify, path)
finally:
    try:
        run_as(console_user, console_group, cleanup, path)
    except subprocess.CalledProcessError:
        run_as(gateway_user, gateway_group, cleanup, path)
    os.rmdir(workdir)

print("OK: console-written 0600 file is read and updated as the gateway user")
PY

if ! grep -q "mountable by both pods" manifests/charts/clawql-mcp/values.yaml; then
  echo "FAIL: values.yaml must state the shared volume must be mountable by both pods" >&2
  exit 1
fi
if ! grep -q "mountable by the console and" manifests/charts/clawql-mcp/values-managed-production.yaml; then
  echo "FAIL: production values must state the shared volume must be mountable by the console and gateway pods" >&2
  exit 1
fi
if ! grep -q "mountable by the console and" manifests/charts/clawql-mcp/values-managed-staging.yaml; then
  echo "FAIL: staging values must state the shared volume must be mountable by the console and gateway pods" >&2
  exit 1
fi
echo "OK: managed values require a volume both pods can mount"

# Dockerfile must copy and build packages the console image needs (T14 clawql-inference
# and its workspace deps). T16/T18/T26/T44 packages are checked when they are dashboard deps.
python3 - <<'PY'
from pathlib import Path
import json
import sys

dockerfile = Path("apps/dashboard/Dockerfile").read_text(encoding="utf-8")
dash = json.loads(Path("apps/dashboard/package.json").read_text(encoding="utf-8"))
deps = {**dash.get("dependencies", {}), **dash.get("devDependencies", {})}

# Always required by T30a until/unless the console drops them.
required = ["clawql-inference", "clawql-mcp-events"]
# Present on the console today, plus any file: workspace deps.
for name, spec in deps.items():
    if isinstance(spec, str) and spec.startswith("file:../../packages/"):
        required.append(name)

# Later launch tasks: include when the dashboard already depends on them.
later = {
    "T16": [],
    "T18": ["mcp-api-adapter"],
    "T26": ["clawql-automation"],
    "T44": ["clawql-documents"],
}
for task, pkgs in later.items():
    for pkg in pkgs:
        if pkg in deps:
            required.append(pkg)
        else:
            print(f"OK: {task} package {pkg} is not a dashboard dependency yet")

missing = []
for pkg in sorted(set(required)):
    copy_pkg = f"COPY packages/{pkg}/package.json packages/{pkg}/"
    copy_src = f"COPY packages/{pkg} packages/{pkg}"
    if copy_pkg not in dockerfile or copy_src not in dockerfile:
        missing.append(pkg)
        continue
    if f"-w {pkg}" not in dockerfile and f"-w {pkg} " not in dockerfile:
        # build/ci lines use -w name
        if f" {pkg}" not in dockerfile and f"-w {pkg}" not in dockerfile:
            missing.append(pkg)

if "COPY packages/clawql-inference packages/clawql-inference" not in dockerfile:
    missing.append("clawql-inference-src")

if missing:
    print("FAIL: apps/dashboard/Dockerfile missing package copies/builds:", ", ".join(missing), file=sys.stderr)
    sys.exit(1)

# Docling remains the document-reading container already in the chart (T44).
pipeline = Path("manifests/charts/clawql-mcp/templates/document-pipeline-stack.yaml").read_text(encoding="utf-8")
if "documentPipeline.docling" not in pipeline and ".Values.documentPipeline.docling" not in pipeline:
    print("FAIL: document-pipeline-stack.yaml does not mention Docling", file=sys.stderr)
    sys.exit(1)
print("OK: dashboard Dockerfile package copies and Docling container")
PY

echo "helm-dashboard-template-tests OK"
