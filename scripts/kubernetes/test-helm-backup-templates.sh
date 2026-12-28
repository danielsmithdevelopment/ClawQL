#!/usr/bin/env bash
# T32: validate scheduled backup CronJob Helm templates (off by default,
# fail-closed when enabled without bucket/secrets/permanent tombstones PVC/valid digest,
# dedicated backup image deployed by immutable digest, no fake WAL CronJob,
# strict kubeconform validation when enabled).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "${ROOT}"

CHART="manifests/charts/clawql-mcp"
LINT="${CHART}/values-lint.yaml"
CI_PROD="${CHART}/ci/values-dashboard-managed.yaml"
TEST_DIGEST="sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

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
KUBECONFORM_CACHE="${KUBECONFORM_CACHE:-/tmp/clawql-kubeconform-cache}"
mkdir -p "${KUBECONFORM_CACHE}"
trap 'rm -f "${TMP_OFF}" "${TMP_ON}"' EXIT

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
      --set backups.bucket=clawql-backups-test \
      --set backups.encryptionKeyExistingSecret.name=clawql-backup-secrets \
      --set backups.postgresDumpUrlExistingSecret.name=clawql-backup-secrets \
      --set backups.destinationCredentialsExistingSecret=clawql-backup-s3-creds \
      "$@" 2>&1
  )"; then
    echo "FAIL: expected backup render to fail (${desc})" >&2
    echo "${out}" >&2
    exit 1
  fi
  echo "OK: backup render refused (${desc})"
}

must_fail_backup "missing backups.bucket and destination" \
  --set backups.bucket="" \
  --set backups.destination=""
must_fail_backup "missing encryptionKeyExistingSecret.name" \
  --set backups.encryptionKeyExistingSecret.name=""
must_fail_backup "missing postgresDumpUrlExistingSecret.name" \
  --set backups.postgresDumpUrlExistingSecret.name=""
must_fail_backup "missing destinationCredentialsExistingSecret" \
  --set backups.destinationCredentialsExistingSecret=""
must_fail_backup "missing erasureTombstonesPath" \
  --set dashboard.managed.erasureTombstonesPath="" \
  --set backups.erasureTombstonesPath=""
must_fail_backup "erasureTombstonesPath inside CLAWQL_HOME" \
  --set backups.erasureTombstonesPath="/app/.clawql/tombstones.json"
must_fail_backup "missing erasureTombstonesExistingClaim" \
  --set dashboard.managed.erasureTombstonesExistingClaim="" \
  --set backups.erasureTombstonesExistingClaim=""
must_fail_backup "erasureTombstonesClaimAccessMode is ReadWriteOnce (must be ReadWriteMany)" \
  --set dashboard.managed.erasureTombstonesClaimAccessMode=ReadWriteOnce \
  --set backups.erasureTombstonesClaimAccessMode=ReadWriteOnce
must_fail_backup "invalid backups.image.digest" \
  --set-string backups.image.digest="sha256:not-a-valid-digest"

# 2. Valid daily backup CronJob (deployed by immutable digest) renders and passes kubeconform -strict.
helm template test "${CHART}" --namespace clawql \
  -f "${LINT}" \
  -f "${CI_PROD}" \
  --set kyverno.imageSignaturePolicy.enabled=false \
  --set backups.enabled=true \
  --set backups.bucket=clawql-backups-prod \
  --set backups.endpoint=https://s3.us-west-2.amazonaws.com \
  --set backups.prefix=clawql-backups \
  --set backups.schedule="0 3 * * *" \
  --set backups.retentionDays=35 \
  --set backups.pitrDays=14 \
  --set backups.encryptionKeyExistingSecret.name=clawql-backup-secrets \
  --set backups.postgresDumpUrlExistingSecret.name=clawql-backup-secrets \
  --set backups.destinationCredentialsExistingSecret=clawql-backup-s3-creds \
  --set-string "backups.image.digest=${TEST_DIGEST}" \
  >"${TMP_ON}"

run_kubeconform -skip Kyverno,ClusterPolicy "${TMP_ON}"

if grep -q -- '-backup-wal' "${TMP_ON}"; then
  echo "FAIL: fake -backup-wal CronJob must not be rendered" >&2
  exit 1
fi

python3 - "${TMP_ON}" "${TEST_DIGEST}" <<'PY'
import sys, yaml

docs = [d for d in yaml.safe_load_all(open(sys.argv[1], encoding="utf-8")) if d]
digest = sys.argv[2]
cronjobs = [d for d in docs if d.get("kind") == "CronJob"]
daily = [c for c in cronjobs if c["metadata"]["name"].endswith("-backup-daily")]
assert len(daily) == 1, f"expected 1 daily backup CronJob, got {len(daily)}"
cj = daily[0]
assert cj["apiVersion"] == "batch/v1"
assert cj["spec"]["schedule"] == "0 3 * * *"
assert cj["spec"]["concurrencyPolicy"] == "Forbid"
pod_spec = cj["spec"]["jobTemplate"]["spec"]["template"]["spec"]
c = pod_spec["containers"][0]
assert c["image"] == f"ghcr.io/danielsmithdevelopment/clawql-backup@{digest}", f"unexpected image {c['image']}"
assert c["command"] == ["bash", "/app/scripts/ops/backup-daily-job.sh"]
env_map = {e["name"]: e for e in c["env"]}
assert env_map["CLAWQL_BACKUP_BUCKET"]["value"] == "clawql-backups-prod"
assert env_map["CLAWQL_BACKUP_RETENTION_DAYS"]["value"] == "35"
assert env_map["CLAWQL_BACKUP_PITR_DAYS"]["value"] == "14"
assert env_map["CLAWQL_BACKUP_REQUIRE_PITR"]["value"] == "1"
assert env_map["CLAWQL_BACKUP_REQUIRE_IMMUTABLE"]["value"] == "1"
assert env_map["CLAWQL_ERASURE_TOMBSTONES_PATH"]["value"] == "/var/lib/clawql-tombstones/erasure-tombstones.enc.json"
assert env_map["CLAWQL_BACKUP_STATUS_PATH"]["value"] == "/var/lib/clawql-backup-status/last-backup-status.json"
assert "secretKeyRef" in env_map["CLAWQL_BACKUP_ENCRYPTION_KEY"]["valueFrom"]
assert "secretKeyRef" in env_map["DATABASE_URL"]["valueFrom"]
mounts = {m["mountPath"]: m for m in c["volumeMounts"]}
assert mounts["/app/.clawql"]["name"] == "dashboard-home"
assert mounts["/app/.clawql"]["readOnly"] is True
assert mounts["/var/lib/clawql-tombstones"]["name"] == "erasure-tombstones"
assert mounts["/var/lib/clawql-tombstones"]["readOnly"] is True
assert mounts["/var/lib/clawql-backup-status"]["name"] == "erasure-tombstones"
assert mounts["/var/lib/clawql-backup-status"]["readOnly"] is False
assert mounts["/var/lib/clawql-backup-status"]["subPath"] == "backup-status"
vols = {v["name"]: v for v in pod_spec["volumes"]}
assert vols["erasure-tombstones"]["persistentVolumeClaim"]["claimName"] == "clawql-erasure-tombstones"
assert c["securityContext"]["runAsNonRoot"] is True
assert c["securityContext"]["allowPrivilegeEscalation"] is False

# A pod that references one claim through two volumes passes schema validation but
# never starts: the kubelet waits forever for the second mount. Mount it twice instead.
for doc in docs:
    template = doc.get("spec", {}).get("jobTemplate", doc).get("spec", {}).get("template") or {}
    claims = [
        v["persistentVolumeClaim"]["claimName"]
        for v in template.get("spec", {}).get("volumes") or []
        if "persistentVolumeClaim" in v
    ]
    assert len(claims) == len(set(claims)), (
        f"{doc['kind']}/{doc['metadata']['name']} references one claim through two volumes: {claims}"
    )

# Verify BOTH console AND gateway Deployments receive CLAWQL_BACKUPS_ENABLED=1,
# CLAWQL_BACKUP_BUCKET, CLAWQL_BACKUP_ENCRYPTION_KEY (secretKeyRef), and bucket credentials envFrom!
deployments = [d for d in docs if d.get("kind") == "Deployment"]
console_deps = [d for d in deployments if d["metadata"].get("labels", {}).get("app.kubernetes.io/component") == "dashboard"]
gateway_deps = [d for d in deployments if d["metadata"]["name"] == "clawql-mcp-http"]
assert len(console_deps) == 1, f"expected 1 console Deployment, got {len(console_deps)}"
assert len(gateway_deps) == 1, f"expected 1 gateway Deployment, got {len(gateway_deps)}"

for label, dep in [("console", console_deps[0]), ("gateway", gateway_deps[0])]:
    ctr = dep["spec"]["template"]["spec"]["containers"][0]
    d_env = {e["name"]: e for e in ctr["env"]}
    assert d_env["CLAWQL_BACKUPS_ENABLED"]["value"] == "1", f"{label} missing CLAWQL_BACKUPS_ENABLED=1"
    assert d_env["CLAWQL_BACKUP_BUCKET"]["value"] == "clawql-backups-prod", f"{label} missing CLAWQL_BACKUP_BUCKET"
    assert d_env["CLAWQL_BACKUP_PREFIX"]["value"] == "clawql-backups", f"{label} missing CLAWQL_BACKUP_PREFIX"
    assert "secretKeyRef" in d_env["CLAWQL_BACKUP_ENCRYPTION_KEY"]["valueFrom"], f"{label} missing CLAWQL_BACKUP_ENCRYPTION_KEY secretKeyRef"
    env_from_names = [ef["secretRef"]["name"] for ef in ctr.get("envFrom", []) if "secretRef" in ef]
    assert "clawql-backup-s3-creds" in env_from_names, f"{label} missing bucket credentials secretRef in envFrom: {env_from_names}"

print("OK: daily backup CronJob + console & gateway bucket env/secrets + RWX tombstones PVC verified")
PY

echo "helm-backup-template-tests OK"
