#!/usr/bin/env bash
# No pod may reference one PersistentVolumeClaim through two volumes.
#
# Such a pod passes `helm template` and schema checks but never starts: the
# kubelet waits forever for the second volume and the pod stays in
# ContainerCreating. To use a claim twice, declare one volume and mount it twice.
#
# Checks every pod spec, in every managed values file (new files are picked up by
# name), with the chart's optional parts off and on.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "${ROOT}"

CHART="manifests/charts/clawql-mcp"
OUT="$(mktemp -d)"
trap 'rm -rf "${OUT}"' EXIT

# The fields an operator fills in. The claims are different, as they must be.
FILLED=(
  -f "${CHART}/values-lint.yaml"
  --set kyverno.imageSignaturePolicy.enabled=false
  --set dashboard.home.existingClaim=home
  --set dashboard.managed.erasureTombstonesExistingClaim=tombstones
  --set dashboard.managed.supabaseUrl=https://supabase.example.test
  --set dashboard.managed.natsUrl=tls://nats.example.test:4222
  --set wormPostgresUrlExistingSecret.name=hosted
)
for secret in pendingDatabaseUrl stateDatabaseUrl stateSystemDatabaseUrl supabaseAnonKey \
  supabaseServiceRoleKey rateLimitHmacSecret connectionSecretsKey mcpOAuthSigningSecret \
  localInferencePairingSecret nats; do
  FILLED+=(--set "dashboard.managed.${secret}ExistingSecret.name=hosted")
done

# Every optional part that adds a pod or a claim and that managed mode allows.
OPTIONAL=(
  --set backups.enabled=true
  --set backups.bucket=backups
  --set backups.encryptionKeyExistingSecret.name=hosted
  --set backups.postgresDumpUrlExistingSecret.name=hosted
  --set backups.destinationCredentialsExistingSecret=backup-bucket
  --set-string "backups.image.digest=sha256:$(printf '0%.0s' {1..64})"
  --set persistence.enabled=true
  --set inference.enabled=true
  --set inference.home.enabled=true
  --set inference.home.existingClaim=inference-home
  --set managedGateway.enabled=true
  --set mcpProxy.enabled=true
  --set ui.enabled=true
  --set goose.enabled=true
  --set goose.persistence.enabled=true
  --set openclaw.enabled=true
  --set openclaw.existingSecret=hosted
  --set openclaw.persistence.enabled=true
  --set ouroborosPostgres.enabled=true
  --set ouroborosPostgres.auth.existingSecret=hosted
  --set ouroborosPostgres.persistence.enabled=true
  --set uptimeKuma.enabled=true
  --set webSearch.searxng.enabled=true
  --set webSearch.searxng.bundled=true
  --set webBrowser.chromium.enabled=true
  --set webBrowser.chromium.bundled=true
  --set flink.enabled=true
  --set streams.enabled=true
  --set streams.celld.enabled=true
  --set streams.celld.bucket=celld
  --set documentPipeline.tika.enabled=true
  --set documentPipeline.docling.enabled=true
  --set documentPipeline.classifier.enabled=true
  --set documentPipeline.langextract.enabled=true
  --set documentPipeline.privacyFilter.enabled=true
  --set documentPipeline.gotenberg.enabled=true
  --set documentPipeline.stirling.enabled=true
  --set documentPipeline.paperless.enabled=true
  --set documentPipeline.paperless.auth.existingSecret=hosted
  --set idpCollaboration.enabled=true
  --set idpCollaboration.nextcloud.enabled=true
  --set idpCollaboration.nextcloud.auth.existingSecret=hosted
  --set idpCollaboration.coneshare.enabled=true
  --set idpCollaboration.coneshare.auth.existingSecret=hosted
  --set onyx.enabled=true
  --set onyx.userAuthSecret=template-check
  --set onyx.postgres.auth.existingSecret=hosted
  --set onyx.opensearch.auth.existingSecret=hosted
  --set onyx.minio.auth.existingSecret=hosted
)

shopt -s nullglob
managed=("${CHART}"/values-managed-*.yaml "${CHART}"/ci/values-*managed*.yaml)
for required in values-managed-production.yaml values-managed-staging.yaml; do
  [[ -f "${CHART}/${required}" ]] || {
    echo "FAIL: ${CHART}/${required} is missing" >&2
    exit 1
  }
done
for values in "${managed[@]}"; do
  name="$(basename "${values}" .yaml)"
  files=(-f "${values}")
  # The files in ci/ are overlays on the production values.
  [[ "${values}" == */ci/* ]] && files=(-f "${CHART}/values-managed-production.yaml" "${files[@]}")
  helm template test "${CHART}" --namespace clawql "${files[@]}" "${FILLED[@]}" >"${OUT}/${name}.yaml"
  helm template test "${CHART}" --namespace clawql "${files[@]}" "${FILLED[@]}" "${OPTIONAL[@]}" \
    >"${OUT}/${name}+optional.yaml"
done
# Managed mode refuses in-cluster NATS, so its pods are rendered without it.
helm template test "${CHART}" --namespace clawql -f "${CHART}/values-lint.yaml" "${OPTIONAL[@]}" \
  --set kyverno.imageSignaturePolicy.enabled=false \
  --set nats.enabled=true --set nats.persistence.enabled=true --set nats.jetStream.enabled=true \
  --set nats.worker.enabled=true --set nats.keda.enabled=true --set nats.keda.bootstrapConsumer=true \
  --set nats.agentBridge.enabled=true --set enableWorkflow=true \
  --set backups.enabled=false \
  >"${OUT}/self-hosted+nats.yaml"

python3 - "${CHART}/templates" "${OUT}"/*.yaml <<'PY'
import re
import sys
from pathlib import Path

import yaml


def pod_specs(node):
    """Every pod spec, wherever it is nested (Deployment, CronJob, Pod, ...)."""
    if isinstance(node, dict):
        if isinstance(node.get("containers"), list):
            yield node
        for value in node.values():
            yield from pod_specs(value)
    elif isinstance(node, list):
        for value in node:
            yield from pod_specs(value)


def shared_claims(doc):
    found = []
    for spec in pod_specs(doc):
        claims = [
            v["persistentVolumeClaim"]["claimName"]
            for v in spec.get("volumes") or []
            if v.get("persistentVolumeClaim")
        ]
        found += sorted({c for c in claims if claims.count(c) > 1})
    return found


# The check itself must reject the shape that hung on a real cluster.
bad = yaml.safe_load("""
spec: {template: {spec: {containers: [{name: a}], volumes: [
  {name: erasure-tombstones, persistentVolumeClaim: {claimName: t}},
  {name: backup-status, persistentVolumeClaim: {claimName: t}}]}}}
""")
assert shared_claims(bad) == ["t"], "the check does not detect a shared claim"

failures, seen = [], {}
for path in map(Path, sys.argv[2:]):
    text = path.read_text(encoding="utf-8")
    pods = 0
    for chunk in re.split(r"^---$", text, flags=re.M):
        doc = yaml.safe_load(chunk)
        if not doc:
            continue
        count = sum(1 for _ in pod_specs(doc))
        pods += count
        for source in re.findall(r"^# Source: clawql-mcp/templates/(\S+)", chunk, flags=re.M):
            if count:
                seen.setdefault(source, set()).add(doc["metadata"]["name"])
        for claim in shared_claims(doc):
            failures.append(
                f"{path.stem}: {doc['kind']}/{doc['metadata']['name']} "
                f"references claim {claim!r} through more than one volume"
            )
    print(f"checked {pods} pod specs in {path.stem}")
    if pods < 2:
        failures.append(f"{path.stem}: rendered only {pods} pod specs")

# A new pod must be switched on above, or it would go unchecked. Each "containers:"
# block in a template is one pod.
total = 0
for template in sorted(Path(sys.argv[1]).glob("*.yaml")):
    blocks = len(re.findall(r"^\s*containers:", template.read_text(encoding="utf-8"), re.M))
    total += blocks
    rendered = sorted(seen.get(template.name, ()))
    if len(rendered) < blocks:
        failures.append(
            f"templates/{template.name} defines {blocks} pods, but this test rendered only {rendered}"
        )

if failures:
    sys.exit("FAIL: " + "\nFAIL: ".join(failures))
print(f"OK: no pod references one claim through two volumes ({total} pods in the chart, all rendered)")
PY

echo "helm-pod-volume-claims-template-tests OK"
