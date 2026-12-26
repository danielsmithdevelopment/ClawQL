#!/usr/bin/env bash
# T32: validate scheduled backup CronJob Helm templates (off by default,
# fail-closed when enabled without destination/secrets/out-of-band tombstones,
# strict kubeconform validation when enabled).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "${ROOT}"

CHART="manifests/charts/clawql-mcp"
LINT="${CHART}/values-lint.yaml"
CI_PROD="${CHART}/ci/values-dashboard-managed.yaml"

if ! command -v helm >/dev/null 2>&1; then
  echo "FAIL: helm is required" >&2
  exit 1
fi
if ! command -v kubeconform >/dev/null 2>&1; then
  echo "FAIL: kubeconform is required" >&2
  exit 1
fi

TMP_OFF="$(mktemp --suffix=.yaml)"
TMP_ON="$(mktemp --suffix=.yaml)"
TMP_WAL="$(mktemp --suffix=.yaml)"
KUBECONFORM_CACHE="${KUBECONFORM_CACHE:-/tmp/clawql-kubeconform-cache}"
mkdir -p "${KUBECONFORM_CACHE}"
trap 'rm -f "${TMP_OFF}" "${TMP_ON}" "${TMP_WAL}"' EXIT

# 1. Default (backups.enabled=false) must render ZERO backup CronJobs.
helm template test "${CHART}" --namespace clawql \
  -f "${LINT}" \
  --set kyverno.imageSignaturePolicy.enabled=false \
  >"${TMP_OFF}"

if grep -q -- '-backup-daily' "${TMP_OFF}" || grep -q -- '-backup-wal' "${TMP_OFF}"; then
  echo "FAIL: backups.enabled=false rendered a backup CronJob" >&2
  exit 1
fi
echo "OK: backups.enabled=false renders zero backup CronJobs"

must_fail_backup() {
  local desc="$1"
  shift
  if out="$(
    helm template test "${CHART}" --namespace clawql \
      -f "${LINT}" \
      -f "${CI_PROD}" \
      --set kyverno.imageSignaturePolicy.enabled=false \
      --set backups.enabled=true \
      --set backups.destination=s3://clawql-backups-test/daily \
      --set backups.encryptionKeyExistingSecret.name=clawql-backup-secrets \
      --set backups.postgresDumpUrlExistingSecret.name=clawql-backup-secrets \
      "$@" 2>&1
  )"; then
    echo "FAIL: expected backup render to fail (${desc})" >&2
    echo "${out}" >&2
    exit 1
  fi
  echo "OK: backup render refused (${desc})"
}

must_fail_backup "missing backups.destination" --set backups.destination=""
must_fail_backup "missing encryptionKeyExistingSecret.name" --set backups.encryptionKeyExistingSecret.name=""
must_fail_backup "missing postgresDumpUrlExistingSecret.name" --set backups.postgresDumpUrlExistingSecret.name=""
must_fail_backup "missing erasureTombstonesPath" \
  --set dashboard.managed.erasureTombstonesPath="" \
  --set backups.erasureTombstonesPath=""
must_fail_backup "erasureTombstonesPath inside CLAWQL_HOME" \
  --set backups.erasureTombstonesPath="/app/.clawql/tombstones.json"
must_fail_backup "walArchiving enabled without destination" \
  --set backups.walArchiving.enabled=true \
  --set backups.walArchiving.destination=""

# 2. Valid daily backup CronJob renders and passes kubeconform -strict.
helm template test "${CHART}" --namespace clawql \
  -f "${LINT}" \
  -f "${CI_PROD}" \
  --set kyverno.imageSignaturePolicy.enabled=false \
  --set backups.enabled=true \
  --set backups.destination=s3://clawql-backups-prod/daily \
  --set backups.schedule="0 3 * * *" \
  --set backups.retentionDays=35 \
  --set backups.pitrDays=14 \
  --set backups.encryptionKeyExistingSecret.name=clawql-backup-secrets \
  --set backups.postgresDumpUrlExistingSecret.name=clawql-backup-secrets \
  --set backups.destinationCredentialsExistingSecret=clawql-backup-s3-creds \
  >"${TMP_ON}"

kubeconform -strict -summary -cache "${KUBECONFORM_CACHE}" -skip Kyverno,ClusterPolicy "${TMP_ON}"

python3 - "${TMP_ON}" <<'PY'
import sys, yaml

docs = [d for d in yaml.safe_load_all(open(sys.argv[1], encoding="utf-8")) if d]
cronjobs = [d for d in docs if d.get("kind") == "CronJob"]
daily = [c for c in cronjobs if c["metadata"]["name"].endswith("-backup-daily")]
assert len(daily) == 1, f"expected 1 daily backup CronJob, got {len(daily)}"
cj = daily[0]
assert cj["apiVersion"] == "batch/v1"
assert cj["spec"]["schedule"] == "0 3 * * *"
assert cj["spec"]["concurrencyPolicy"] == "Forbid"
pod_spec = cj["spec"]["jobTemplate"]["spec"]["template"]["spec"]
c = pod_spec["containers"][0]
env_map = {e["name"]: e for e in c["env"]}
assert env_map["CLAWQL_BACKUP_DESTINATION"]["value"] == "s3://clawql-backups-prod/daily"
assert env_map["CLAWQL_BACKUP_RETENTION_DAYS"]["value"] == "35"
assert env_map["CLAWQL_BACKUP_PITR_DAYS"]["value"] == "14"
assert env_map["CLAWQL_ERASURE_TOMBSTONES_PATH"]["value"] == "/var/lib/clawql-tombstones/erasure-tombstones.enc.json"
assert "secretKeyRef" in env_map["CLAWQL_BACKUP_ENCRYPTION_KEY"]["valueFrom"]
assert "secretKeyRef" in env_map["DATABASE_URL"]["valueFrom"]
mounts = {m["name"]: m for m in c["volumeMounts"]}
assert mounts["dashboard-home"]["readOnly"] is True
assert mounts["erasure-tombstones"]["readOnly"] is True
assert c["securityContext"]["runAsNonRoot"] is True
assert c["securityContext"]["allowPrivilegeEscalation"] is False
print("OK: daily backup CronJob schema, secretKeyRef, read-only mounts, and securityContext verified")
PY

# 3. WAL archiving CronJob renders cleanly alongside daily CronJob when enabled.
helm template test "${CHART}" --namespace clawql \
  -f "${LINT}" \
  -f "${CI_PROD}" \
  --set kyverno.imageSignaturePolicy.enabled=false \
  --set backups.enabled=true \
  --set backups.destination=s3://clawql-backups-prod/daily \
  --set backups.encryptionKeyExistingSecret.name=clawql-backup-secrets \
  --set backups.postgresDumpUrlExistingSecret.name=clawql-backup-secrets \
  --set backups.walArchiving.enabled=true \
  --set backups.walArchiving.destination=s3://clawql-backups-prod/wal \
  >"${TMP_WAL}"

kubeconform -strict -summary -cache "${KUBECONFORM_CACHE}" -skip Kyverno,ClusterPolicy "${TMP_WAL}"
if ! grep -q -- '-backup-wal' "${TMP_WAL}"; then
  echo "FAIL: expected -backup-wal CronJob when backups.walArchiving.enabled=true" >&2
  exit 1
fi
echo "OK: WAL archiving CronJob rendered and validated with kubeconform"

echo "helm-backup-template-tests OK"
