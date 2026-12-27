#!/usr/bin/env bash
# D2 / D3 / D5: Install clawql-mcp with values-regulated.yaml on kind (Calico CNI).
#
# Modes (CLAWQL_REGULATED_KIND_MODE):
#   partial (default) — D2/D5 PR path: local unsigned image, Cosign off, full K-matrix
#   signed            — D3/D5 nightly: published GHCR image, Kyverno Cosign on, N1–N5
#
# Pins: kind binary + node image by digest, Helm by version, Calico by version.
# Requires Docker. Budget ~30 minutes (partial) / ~45 minutes (signed).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "${ROOT}"
# D5: K2 / K4-neg / in-cluster wire helpers (also listed in scripts/*/*.sh for ShellCheck).
# shellcheck disable=SC1091
source "${ROOT}/scripts/kubernetes/regulated-kind-d5.sh"

MODE="${CLAWQL_REGULATED_KIND_MODE:-partial}"
case "${MODE}" in
  partial | signed) ;;
  *)
    echo "CLAWQL_REGULATED_KIND_MODE must be partial|signed (got ${MODE})" >&2
    exit 1
    ;;
esac

CLUSTER_NAME="${CLAWQL_REGULATED_KIND_CLUSTER:-clawql-regulated}"
NS="${CLAWQL_REGULATED_KIND_NS:-clawql}"
REL="${CLAWQL_REGULATED_KIND_RELEASE:-clawql}"
KIND_VERSION="${CLAWQL_KIND_VERSION:-v0.27.0}"
# kindest/node digest for KIND_VERSION — re-pin when bumping kind.
KIND_NODE_IMAGE="${CLAWQL_KIND_NODE_IMAGE:-kindest/node:v1.32.2@sha256:142f543559cc55d64e1ab9341df08e5ced84bd2e893736da8f51320f26f5950b}"
HELM_VERSION="${CLAWQL_HELM_VERSION:-v3.17.2}"
CALICO_VERSION="${CLAWQL_CALICO_VERSION:-v3.29.2}"
KYVERNO_CHART_VERSION="${CLAWQL_KYVERNO_CHART_VERSION:-3.7.2}"
SIGNED_IMAGE_REPO="${CLAWQL_SIGNED_IMAGE_REPO:-ghcr.io/danielsmithdevelopment/clawql-mcp}"
SIGNED_IMAGE_TAG="${CLAWQL_SIGNED_IMAGE_TAG:-nightly}"
# Partial WORM S3 credentials fail-fast (`2cad86add`, #1573). Signed :nightly must
# include this revision or K2 hangs Running with no credential log line.
SIGNED_MIN_IMAGE_SHA="${CLAWQL_SIGNED_MIN_IMAGE_SHA:-2cad86addb2e9497f5ff2de6df5e05ed548ebd78}"
# Refuse a :nightly more than this many hours behind the newest image-content commit (daily schedule).
SIGNED_MAX_IMAGE_AGE_HOURS="${CLAWQL_SIGNED_MAX_IMAGE_AGE_HOURS:-26}"
# Must match values-regulated.yaml kyverno.imageSignaturePolicy.cosign.subjectRegExp.
REAL_SUBJECT='^https://github\.com/danielsmithdevelopment/ClawQL/\.github/workflows/docker-publish\.yml@refs/(heads/main|tags/v.*)$'
# D3 fault-removal oracle (workflow_dispatch only): undo one deliberate fault so
# the job must go red at exactly that check. Empty / none = normal green path.
FAULT_OFF="${CLAWQL_REGULATED_KIND_FAULT_OFF:-}"
case "${FAULT_OFF}" in
  "" | none | N2 | N3 | N4) ;;
  *)
    echo "CLAWQL_REGULATED_KIND_FAULT_OFF must be empty|none|N2|N3|N4 (got ${FAULT_OFF})" >&2
    exit 1
    ;;
esac
if [[ "${FAULT_OFF}" == "none" ]]; then
  FAULT_OFF=""
fi
if [[ -n "${FAULT_OFF}" && "${MODE}" != "signed" ]]; then
  echo "CLAWQL_REGULATED_KIND_FAULT_OFF requires MODE=signed" >&2
  exit 1
fi
ARTIFACT_DIR="${CLAWQL_REGULATED_KIND_ARTIFACTS:-/tmp/clawql-regulated-kind-artifacts}"
mkdir -p "${ARTIFACT_DIR}"

if [[ "${MODE}" == "signed" ]]; then
  OVERLAY="${ROOT}/manifests/charts/clawql-mcp/ci/values-regulated-kind-signed.yaml"
else
  OVERLAY="${ROOT}/manifests/charts/clawql-mcp/ci/values-regulated-kind.yaml"
fi

dump_failure() {
  echo "==> Collecting failure artifacts into ${ARTIFACT_DIR}"
  kubectl get all,netpol,sa,secret -n "${NS}" -o wide >"${ARTIFACT_DIR}/get-all.txt" 2>&1 || true
  kubectl describe pods -n "${NS}" >"${ARTIFACT_DIR}/describe-pods.txt" 2>&1 || true
  kubectl logs -n "${NS}" -l app.kubernetes.io/name=clawql-mcp --all-containers --tail=500 \
    >"${ARTIFACT_DIR}/pod-logs.txt" 2>&1 || true
  helm get manifest "${REL}" -n "${NS}" >"${ARTIFACT_DIR}/rendered-manifests.yaml" 2>&1 || true
}
trap 'dump_failure' ERR

need_cmd() {
  command -v "$1" >/dev/null 2>&1 || {
    echo "missing required command: $1" >&2
    exit 1
  }
}

# D3 helpers — Cosign ClusterPolicy name matches the chart default for REL.
cosign_policy_name() {
  printf '%s-ghcr-cosign-keyless' "${REL}" | cut -c1-63 | sed 's/-$//'
}

# M2: wait until ClusterPolicy carries the expected subjectRegExp and reports Ready.
wait_cosign_policy() {
  local want_subj="$1"
  local name
  name="$(cosign_policy_name)"
  local _try subj ready gen observed
  for _try in $(seq 1 90); do
    if ! kubectl get clusterpolicy "${name}" >/dev/null 2>&1; then
      sleep 2
      continue
    fi
    subj="$(kubectl get clusterpolicy "${name}" -o jsonpath='{.spec.rules[0].verifyImages[0].attestors[0].entries[0].keyless.subjectRegExp}' 2>/dev/null || true)"
    ready="$(kubectl get clusterpolicy "${name}" -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}' 2>/dev/null || true)"
    if [[ -z "${ready}" ]]; then
      ready="$(kubectl get clusterpolicy "${name}" -o jsonpath='{.status.ready}' 2>/dev/null || true)"
      if [[ "${ready}" == "true" ]]; then ready="True"; fi
    fi
    gen="$(kubectl get clusterpolicy "${name}" -o jsonpath='{.metadata.generation}' 2>/dev/null || true)"
    observed="$(kubectl get clusterpolicy "${name}" -o jsonpath='{.status.observedGeneration}' 2>/dev/null || true)"
    if [[ "${subj}" == "${want_subj}" && "${ready}" == "True" ]]; then
      if [[ -z "${observed}" || "${observed}" == "${gen}" ]]; then
        echo "ClusterPolicy ${name} Ready with subjectRegExp=${subj}"
        return 0
      fi
    fi
    sleep 2
  done
  echo "FAIL: ClusterPolicy ${name} never Ready with subjectRegExp=${want_subj}" >&2
  kubectl get clusterpolicy "${name}" -o yaml >&2 || true
  return 1
}

# N3: patch only the Cosign ClusterPolicy. A full helm upgrade re-applies the
# MCP Deployment under the new subject, so Kyverno denies the upgrade itself
# (and SSA also fights Vault's MutatingWebhookConfiguration.caBundle).
patch_cosign_subject() {
  local want_subj="$1"
  local name
  name="$(cosign_policy_name)"
  local patch
  patch="$(python3 -c 'import json,sys; print(json.dumps([{"op":"replace","path":"/spec/rules/0/verifyImages/0/attestors/0/entries/0/keyless/subjectRegExp","value":sys.argv[1]}]))' "${want_subj}")"
  kubectl patch clusterpolicy "${name}" --type=json -p "${patch}"
  wait_cosign_policy "${want_subj}"
}

# Probe pod create with the signed digest (shared shape for N3/N4 positive + negative).
run_signed_probe_pod() {
  local name="$1"
  kubectl -n "${NS}" delete pod "${name}" --ignore-not-found >/dev/null 2>&1 || true
  kubectl -n "${NS}" run "${name}" \
    --image="${SIGNED_IMAGE_REPO}@${PUBLISHED_DIGEST}" \
    --image-pull-policy=IfNotPresent --restart=Never \
    --overrides='{"spec":{"securityContext":{"runAsNonRoot":true,"runAsUser":65532}}}' \
    --command -- sleep 5
}

echo "==> Overlay allowlist check (mode=${MODE})"
if [[ "${MODE}" == "signed" ]]; then
  bash "${ROOT}/scripts/kubernetes/check-regulated-kind-overlay.sh" --signed
else
  bash "${ROOT}/scripts/kubernetes/check-regulated-kind-overlay.sh"
fi

echo "==> Ensure kind ${KIND_VERSION}"
if ! command -v kind >/dev/null 2>&1 || [[ "$(kind version -q 2>/dev/null || true)" != "${KIND_VERSION#v}"* ]]; then
  curl -fsSL "https://kind.sigs.k8s.io/dl/${KIND_VERSION}/kind-linux-amd64" -o /tmp/kind
  chmod +x /tmp/kind
  sudo mv /tmp/kind /usr/local/bin/kind
fi
need_cmd kind
need_cmd docker
need_cmd kubectl

echo "==> Ensure Helm ${HELM_VERSION}"
if ! command -v helm >/dev/null 2>&1; then
  curl -fsSL "https://get.helm.sh/helm-${HELM_VERSION}-linux-amd64.tar.gz" | tar -xz -C /tmp
  sudo mv /tmp/linux-amd64/helm /usr/local/bin/helm
fi

echo "==> Create kind cluster with Calico (NetworkPolicy enforcement)"
cat >/tmp/clawql-regulated-kind.yaml <<EOF
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
networking:
  disableDefaultCNI: true
  podSubnet: "192.168.0.0/16"
nodes:
  - role: control-plane
    image: ${KIND_NODE_IMAGE}
EOF

kind delete cluster --name "${CLUSTER_NAME}" 2>/dev/null || true
# disableDefaultCNI: control-plane will not be Ready until Calico is up — do not --wait.
kind create cluster --name "${CLUSTER_NAME}" --config /tmp/clawql-regulated-kind.yaml --wait 0s
KUBECONFIG_FILE="${ARTIFACT_DIR}/kind-${CLUSTER_NAME}.kubeconfig"
kind get kubeconfig --name "${CLUSTER_NAME}" >"${KUBECONFIG_FILE}"
export KUBECONFIG="${KUBECONFIG_FILE}"

echo "==> Install Calico ${CALICO_VERSION}"
kubectl apply -f "https://raw.githubusercontent.com/projectcalico/calico/${CALICO_VERSION}/manifests/calico.yaml"
# kubectl wait fails immediately when the selector matches nothing (pods not
# created yet). Poll until calico-node pods exist, then wait for Ready.
echo "==> Wait for calico-node pods to appear"
for _ in $(seq 1 90); do
  if kubectl -n kube-system get pods -l k8s-app=calico-node --no-headers 2>/dev/null | grep -q .; then
    break
  fi
  # Fallback label used by some Calico manifest revisions
  if kubectl -n kube-system get pods -l app.kubernetes.io/name=calico-node --no-headers 2>/dev/null | grep -q .; then
    break
  fi
  sleep 2
done
if kubectl -n kube-system get pods -l k8s-app=calico-node --no-headers 2>/dev/null | grep -q .; then
  kubectl -n kube-system wait --for=condition=ready pod -l k8s-app=calico-node --timeout=300s
elif kubectl -n kube-system get pods -l app.kubernetes.io/name=calico-node --no-headers 2>/dev/null | grep -q .; then
  kubectl -n kube-system wait --for=condition=ready pod -l app.kubernetes.io/name=calico-node --timeout=300s
else
  echo "FAIL: no calico-node pods appeared" >&2
  kubectl -n kube-system get pods -o wide >&2 || true
  exit 1
fi
kubectl wait --for=condition=Ready nodes --all --timeout=180s

kubectl create namespace "${NS}"

PUBLISHED_DIGEST=""
DOCKERFILE="${ROOT}/docker/Dockerfile"
if [[ "${MODE}" == "signed" ]]; then
  echo "==> Install Kyverno ${KYVERNO_CHART_VERSION} (Cosign verifyImages prerequisite)"
  helm repo add kyverno https://kyverno.github.io/kyverno/ >/dev/null 2>&1 || true
  helm repo update >/dev/null
  helm upgrade --install kyverno kyverno/kyverno \
    --version "${KYVERNO_CHART_VERSION}" \
    --namespace kyverno --create-namespace \
    --set crds.migration.enabled=false \
    --set-string admissionController.container.resources.requests.cpu=25m \
    --set-string backgroundController.resources.requests.cpu=25m \
    --set-string cleanupController.resources.requests.cpu=25m \
    --set-string reportsController.resources.requests.cpu=25m \
    --wait --timeout 10m

  echo "==> Resolve published ${SIGNED_IMAGE_REPO}:${SIGNED_IMAGE_TAG} digest (N1 record)"
  if ! command -v skopeo >/dev/null 2>&1; then
    sudo apt-get update -qq && sudo apt-get install -y -qq skopeo
  fi
  need_cmd skopeo
  PUBLISHED_DIGEST="$(skopeo inspect "docker://${SIGNED_IMAGE_REPO}:${SIGNED_IMAGE_TAG}" --format '{{.Digest}}')"
  if [[ -z "${PUBLISHED_DIGEST}" || "${PUBLISHED_DIGEST}" != sha256:* ]]; then
    echo "FAIL: could not resolve digest for ${SIGNED_IMAGE_REPO}:${SIGNED_IMAGE_TAG}" >&2
    exit 1
  fi
  echo "Published digest: ${PUBLISHED_DIGEST}"
  echo "${PUBLISHED_DIGEST}" >"${ARTIFACT_DIR}/published-digest.txt"

  # D3: refuse a stale :nightly before K2 (pre-fail-fast images hang with restartCount=0).
  # Prefer OCI config Labels; docker-publish currently often leaves Labels null on the
  # promoted index, so fall back to Fulcio/OIDC githubWorkflowSha from cosign verify.
  IMAGE_REV="$(skopeo inspect "docker://${SIGNED_IMAGE_REPO}@${PUBLISHED_DIGEST}" \
    --format '{{ index .Labels "org.opencontainers.image.revision" }}' 2>/dev/null || true)"
  IMAGE_REV_SOURCE="oci-label"
  IMAGE_CREATED="$(skopeo inspect "docker://${SIGNED_IMAGE_REPO}@${PUBLISHED_DIGEST}" \
    --format '{{.Created}}' 2>/dev/null || true)"
  if [[ -z "${IMAGE_REV}" ]]; then
    if ! command -v cosign >/dev/null 2>&1; then
      curl -fsSL -o /tmp/cosign \
        "https://github.com/sigstore/cosign/releases/download/v2.4.3/cosign-linux-amd64"
      chmod +x /tmp/cosign
      sudo mv /tmp/cosign /usr/local/bin/cosign
    fi
    need_cmd cosign
    COSIGN_ID_RE="${CLAWQL_COSIGN_IDENTITY_REGEXP:-${REAL_SUBJECT}}"
    COSIGN_ISS_RE="${CLAWQL_COSIGN_ISSUER_REGEXP:-^https://token\\.actions\\.githubusercontent\\.com.*}"
    IMAGE_REV="$(
      cosign verify "${SIGNED_IMAGE_REPO}@${PUBLISHED_DIGEST}" \
        --certificate-identity-regexp "${COSIGN_ID_RE}" \
        --certificate-oidc-issuer-regexp "${COSIGN_ISS_RE}" 2>/dev/null \
        | python3 -c '
import json, sys
data = json.load(sys.stdin)
opt = (data[0].get("optional") or {}) if data else {}
print(opt.get("1.3.6.1.4.1.57264.1.3") or opt.get("githubWorkflowSha") or "")
'
    )"
    IMAGE_REV_SOURCE="cosign-githubWorkflowSha"
  fi
  echo "Published image revision=${IMAGE_REV:-<missing>} (source=${IMAGE_REV_SOURCE})"
  echo "Published image Created=${IMAGE_CREATED:-<missing>}"
  {
    echo "revision=${IMAGE_REV}"
    echo "revision_source=${IMAGE_REV_SOURCE}"
    echo "created=${IMAGE_CREATED}"
  } >"${ARTIFACT_DIR}/published-image-revision.txt"
  if [[ -z "${IMAGE_REV}" ]]; then
    echo "FAIL: stale image — could not resolve image revision from OCI Labels or cosign githubWorkflowSha on ${SIGNED_IMAGE_REPO}@${PUBLISHED_DIGEST}" >&2
    exit 1
  fi
  if ! git cat-file -e "${IMAGE_REV}^{commit}" 2>/dev/null; then
    echo "FAIL: stale image — revision ${IMAGE_REV} is not in this checkout (fetch deeper history or refresh :nightly)" >&2
    exit 1
  fi
  if ! git merge-base --is-ancestor "${SIGNED_MIN_IMAGE_SHA}" "${IMAGE_REV}"; then
    echo "FAIL: stale image — revision ${IMAGE_REV} is older than fail-fast ${SIGNED_MIN_IMAGE_SHA} (K2 would hang without credential logs)" >&2
    exit 1
  fi
  # Verify the signed :nightly image includes the newest main commit that changed
  # MCP image contents, allowing SIGNED_MAX_IMAGE_AGE_HOURS (default 26h) for the
  # daily docker-publish build (which skips rebuilding when nothing changed).
  MCP_IMAGE_PATHS=(
    docker
    .dockerignore
    src
    packages
    providers
    bin
    scripts
    package.json
    package-lock.json
    tsconfig.json
    vitest.e2e.config.ts
    .github/workflows/docker-publish.yml
  )
  LATEST_IMAGE_COMMIT="$(git log -1 --format=%H -- "${MCP_IMAGE_PATHS[@]}" 2>/dev/null || true)"
  LATEST_IMAGE_COMMIT_EPOCH="$(git log -1 --format=%ct -- "${MCP_IMAGE_PATHS[@]}" 2>/dev/null || true)"
  now_epoch="$(date -u +%s)"
  if [[ -n "${LATEST_IMAGE_COMMIT}" ]]; then
    echo "Newest image-content commit on checkout: ${LATEST_IMAGE_COMMIT}"
    if git merge-base --is-ancestor "${LATEST_IMAGE_COMMIT}" "${IMAGE_REV}"; then
      echo "Published signed image ${IMAGE_REV} includes newest image-content commit ${LATEST_IMAGE_COMMIT} (up to date)"
    else
      if [[ -z "${LATEST_IMAGE_COMMIT_EPOCH}" ]]; then
        echo "FAIL: stale image — could not read commit timestamp for ${LATEST_IMAGE_COMMIT}" >&2
        exit 1
      fi
      lag_hours=$(((now_epoch - LATEST_IMAGE_COMMIT_EPOCH) / 3600))
      echo "Image-content lag_hours=${lag_hours} since ${LATEST_IMAGE_COMMIT} (max ${SIGNED_MAX_IMAGE_AGE_HOURS}h)"
      if ((lag_hours > SIGNED_MAX_IMAGE_AGE_HOURS)); then
        echo "FAIL: stale image — newest image-content commit ${LATEST_IMAGE_COMMIT} (${lag_hours}h old, max ${SIGNED_MAX_IMAGE_AGE_HOURS}h) is not included in published :nightly revision ${IMAGE_REV}; promote a fresh :nightly via docker-publish" >&2
        exit 1
      fi
    fi
  elif [[ -n "${IMAGE_CREATED}" ]]; then
    created_epoch="$(date -u -d "${IMAGE_CREATED}" +%s 2>/dev/null || date -u -j -f "%Y-%m-%dT%H:%M:%SZ" "${IMAGE_CREATED}" +%s 2>/dev/null || true)"
    if [[ -n "${created_epoch}" ]]; then
      age_hours=$(((now_epoch - created_epoch) / 3600))
      echo "Published image age_hours=${age_hours} (max ${SIGNED_MAX_IMAGE_AGE_HOURS})"
      if ((age_hours > SIGNED_MAX_IMAGE_AGE_HOURS)); then
        echo "FAIL: stale image — Created ${IMAGE_CREATED} is ${age_hours}h old (max ${SIGNED_MAX_IMAGE_AGE_HOURS}h); promote a fresh :nightly via docker-publish" >&2
        exit 1
      fi
    else
      echo "WARN: could not parse image Created=${IMAGE_CREATED}; skipping age check"
    fi
  else
    echo "FAIL: stale image — missing Created timestamp on ${SIGNED_IMAGE_REPO}@${PUBLISHED_DIGEST}" >&2
    exit 1
  fi
  # M5: do not kind-load the tag — pods pull by digest from public GHCR.
  # A tag load often carries no repo digest, so it does not prevent ImagePullBackOff
  # when the pod asks for @sha256:…. Let the node pull the digest directly.
else
  echo "==> Build + load PR MCP image"
  IMAGE_LOCAL="clawql-mcp:regulated-kind"
  # E4: only docker/Dockerfile --target runtime. Never fall back to a root
  # Dockerfile or COPY **/*.yaml (that glob can pick Istio YAML as a "Dockerfile").
  if [[ ! -f "${DOCKERFILE}" ]]; then
    echo "missing ${DOCKERFILE}" >&2
    exit 1
  fi
  if [[ -e "${ROOT}/Dockerfile" ]]; then
    echo "FAIL: refuse root Dockerfile — use docker/Dockerfile --target runtime only" >&2
    exit 1
  fi
  # Match docker-publish.yml: --file docker/Dockerfile --target runtime
  docker build -t "${IMAGE_LOCAL}" -f "${DOCKERFILE}" --target runtime "${ROOT}"
  kind load docker-image "${IMAGE_LOCAL}" --name "${CLUSTER_NAME}"
fi

echo "==> Ensure Secret/clawql-provider-env (LocalStack Object Lock credentials)"
# Skip Vault bootstrap on kind — it waits 300s for a STS that is only Ready after
# helm install + unseal. Seed the Secret the chart requires instead (same keys as
# D1 LocalStack: test/test). Chart still installs hashicorpvault; ESO is optional.
kubectl -n "${NS}" create secret generic clawql-provider-env \
  --from-literal=CLAWQL_WORM_S3_ACCESS_KEY_ID=test \
  --from-literal=CLAWQL_WORM_S3_SECRET_ACCESS_KEY=test \
  --dry-run=client -o yaml | kubectl apply -f -

echo "==> Self-signed gRPC TLS Secret (regulated requires GRPC_TLS_* off loopback)"
TLS_DIR="$(mktemp -d)"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 \
  -keyout "${TLS_DIR}/tls.key" -out "${TLS_DIR}/tls.crt" \
  -subj "/CN=clawql-mcp-grpc.clawql.svc.cluster.local" \
  -addext "subjectAltName=DNS:clawql-mcp-grpc.clawql.svc.cluster.local,DNS:localhost,IP:127.0.0.1" \
  >/dev/null 2>&1
kubectl -n "${NS}" create secret tls clawql-grpc-tls \
  --cert="${TLS_DIR}/tls.crt" --key="${TLS_DIR}/tls.key" \
  --dry-run=client -o yaml | kubectl apply -f -
rm -rf "${TLS_DIR}"

echo "==> Deploy LocalStack S3 (Object Lock stand-in) + JWKS in ${NS}"
# Anonymous pulls of minio/minio and quay.io/minio/minio fail on GHA (same as D1 wire).
# Digest-pinned LocalStack matches regulated-refusals.yml.
kubectl -n "${NS}" apply -f - <<'EOF'
apiVersion: v1
kind: Service
metadata:
  name: clawql-localstack
  labels:
    clawql-kind-fixture: "true"
spec:
  selector:
    app: clawql-localstack
  ports:
    - port: 4566
      targetPort: 4566
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: clawql-localstack
  labels:
    clawql-kind-fixture: "true"
spec:
  replicas: 1
  selector:
    matchLabels:
      app: clawql-localstack
  template:
    metadata:
      labels:
        app: clawql-localstack
        clawql-kind-fixture: "true"
    spec:
      containers:
        - name: localstack
          image: localstack/localstack:4.3.0@sha256:f3cb1a79f3add997575e859c3a2808e6dae4b0de836661de255baa2b576868f8
          env:
            - name: SERVICES
              value: s3
            - name: DEBUG
              value: "0"
          ports:
            - containerPort: 4566
          readinessProbe:
            httpGet:
              path: /_localstack/health
              port: 4566
            initialDelaySeconds: 5
            periodSeconds: 3
            failureThreshold: 40
EOF

# JWKS + petstore — mint EC P-256 per run (D5); nginx serves JWKS and OpenAPI.
JWKS_DIR="$(mktemp -d)"
d5_mint_jwks_keypair "${JWKS_DIR}"
d5_apply_wire_signing_secret "${JWKS_DIR}/private.pem"
# Petstore for CLAWQL_SPEC_URL (Helm overlay) — no live Deployment volume patch (P3).
node --input-type=module -e "
import { writeFileSync } from 'node:fs';
const spec = {
  openapi: '3.0.3',
  info: { title: 'PetstoreWire', version: '1' },
  servers: [{ url: 'http://clawql-wire-sink.${NS}.svc.cluster.local:8080' }],
  paths: {
    '/pets/{id}': {
      patch: {
        operationId: 'patchItem',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'ok' } },
      },
    },
  },
};
writeFileSync('${JWKS_DIR}/petstore-patch.json', JSON.stringify(spec, null, 2) + '\n');
"
kubectl -n "${NS}" create configmap clawql-jwks \
  --from-file=jwks.json="${JWKS_DIR}/jwks.json" \
  --from-file=petstore-patch.json="${JWKS_DIR}/petstore-patch.json" \
  --dry-run=client -o yaml | kubectl apply -f -
kubectl -n "${NS}" label configmap clawql-jwks clawql-kind-fixture=true --overwrite
kubectl -n "${NS}" apply -f - <<EOF
apiVersion: v1
kind: Service
metadata:
  name: clawql-jwks
  labels:
    clawql-kind-fixture: "true"
spec:
  selector:
    app: clawql-jwks
  ports:
    - port: 80
      targetPort: 80
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: clawql-jwks
  labels:
    clawql-kind-fixture: "true"
spec:
  replicas: 1
  selector:
    matchLabels:
      app: clawql-jwks
  template:
    metadata:
      labels:
        app: clawql-jwks
        clawql-kind-fixture: "true"
    spec:
      containers:
        - name: jwks
          image: nginx:1.27-alpine@sha256:65645c7bb6a0661892a8b03b89d0743208a18dd2f3f17a54ef4b76fb8e2f2a10
          volumeMounts:
            - name: jwks
              mountPath: /usr/share/nginx/html/.well-known/jwks.json
              subPath: jwks.json
            - name: jwks
              mountPath: /usr/share/nginx/html/petstore-patch.json
              subPath: petstore-patch.json
          ports:
            - containerPort: 80
          command: ["nginx", "-g", "daemon off;"]
          readinessProbe:
            httpGet:
              path: /.well-known/jwks.json
              port: 80
            initialDelaySeconds: 1
            periodSeconds: 2
            failureThreshold: 30
      volumes:
        - name: jwks
          configMap:
            name: clawql-jwks
EOF

echo "==> Wait for JWKS fixture deployment"
kubectl -n "${NS}" rollout status deployment/clawql-jwks --timeout=120s

echo "==> Wait for LocalStack + create Object Lock bucket clawql-worm"
kubectl -n "${NS}" rollout status deployment/clawql-localstack --timeout=180s
# Use awslocal inside the LocalStack pod (avoids pulling amazon/aws-cli on GHA).
kubectl -n "${NS}" exec deploy/clawql-localstack -- awslocal s3api create-bucket \
  --bucket clawql-worm \
  --object-lock-enabled-for-bucket \
  --region us-east-1 || true
kubectl -n "${NS}" exec deploy/clawql-localstack -- awslocal s3api put-object-lock-configuration \
  --bucket clawql-worm \
  --object-lock-configuration \
  "ObjectLockEnabled=Enabled,Rule={DefaultRetention={Mode=COMPLIANCE,Days=1}}" || true
kubectl -n "${NS}" exec deploy/clawql-localstack -- awslocal s3api get-object-lock-configuration \
  --bucket clawql-worm

echo "==> Helm install regulated profile + kind overlay"
# --wait=false: bundled hashicorpvault stays unsealed/not Ready without bootstrap;
# we assert MCP readiness explicitly (Vault/ESO are out of scope for kind K-checks).
helm upgrade --install "${REL}" "${ROOT}/manifests/charts/clawql-mcp" \
  -n "${NS}" \
  -f "${ROOT}/manifests/charts/clawql-mcp/values-regulated.yaml" \
  -f "${OVERLAY}" \
  --wait=false --timeout 15m || {
  dump_failure
  exit 1
}
echo "==> Wait for MCP Deployment Available"
MCP_DEPLOY="$(kubectl -n "${NS}" get deploy -l "app.kubernetes.io/instance=${REL},app.kubernetes.io/name=clawql-mcp" \
  -o jsonpath='{range .items[*]}{.metadata.name}{"\n"}{end}' | grep -v proxy | head -1 || true)"
if [[ -z "${MCP_DEPLOY}" ]]; then
  echo "FAIL: could not resolve MCP Deployment after helm install" >&2
  dump_failure
  exit 1
fi
echo "MCP Deployment: ${MCP_DEPLOY}"
if ! kubectl -n "${NS}" rollout status "deployment/${MCP_DEPLOY}" --timeout=10m; then
  dump_failure
  exit 1
fi

if [[ "${MODE}" == "signed" ]]; then
  echo "==> N1: live MCP image rewritten to @sha256 matching published ${SIGNED_IMAGE_TAG}"
  LIVE_IMG="$(kubectl -n "${NS}" get "deployment/${MCP_DEPLOY}" -o jsonpath='{.spec.template.spec.containers[0].image}')"
  echo "Live image: ${LIVE_IMG}"
  if [[ "${LIVE_IMG}" != *"@sha256:"* ]]; then
    echo "N1 FAIL: mutateDigest did not rewrite image to @sha256 (got ${LIVE_IMG})" >&2
    exit 1
  fi
  LIVE_DIGEST="${LIVE_IMG##*@}"
  if [[ "${LIVE_DIGEST}" != "${PUBLISHED_DIGEST}" ]]; then
    echo "N1 FAIL: live digest ${LIVE_DIGEST} != published ${PUBLISHED_DIGEST}" >&2
    exit 1
  fi
  # M6: second source — cosign verify with the same identity docker-publish uses.
  if ! command -v cosign >/dev/null 2>&1; then
    curl -fsSL -o /tmp/cosign \
      "https://github.com/sigstore/cosign/releases/download/v2.4.3/cosign-linux-amd64"
    chmod +x /tmp/cosign
    sudo mv /tmp/cosign /usr/local/bin/cosign
  fi
  need_cmd cosign
  # Same subject pin as Kyverno (REAL_SUBJECT / docker-publish.yml), not any workflow in the repo.
  COSIGN_ID_RE="${CLAWQL_COSIGN_IDENTITY_REGEXP:-${REAL_SUBJECT}}"
  COSIGN_ISS_RE="${CLAWQL_COSIGN_ISSUER_REGEXP:-^https://token\\.actions\\.githubusercontent\\.com.*}"
  cosign verify "${SIGNED_IMAGE_REPO}@${PUBLISHED_DIGEST}" \
    --certificate-identity-regexp "${COSIGN_ID_RE}" \
    --certificate-oidc-issuer-regexp "${COSIGN_ISS_RE}" \
    | tee "${ARTIFACT_DIR}/n1-cosign-verify.txt"
  echo "N1 OK: pod image is ${LIVE_DIGEST}; cosign verify passed"
  # Wait for the release Cosign policy to be Ready before N2–N4.
  wait_cosign_policy "${REAL_SUBJECT}"
fi

echo "==> E1/H1: live MCP pod must carry every regulated extraEnv (not only CLAWQL_TIER)"
# H1: pluginTiers.tier alone sets CLAWQL_TIER — that would pass even if extraEnv was wiped.
# Compare values-regulated.yaml extraEnv against the live MCP container, allowing
# overlay extraEnvAppend to override only allowlisted host keys.
kubectl -n "${NS}" get deploy -l "app.kubernetes.io/instance=${REL}" -o json \
  >"${ARTIFACT_DIR}/deploy-main.json"
python3 - "${ROOT}/manifests/charts/clawql-mcp/values-regulated.yaml" \
  "${OVERLAY}" \
  "${ARTIFACT_DIR}/deploy-main.json" <<'PY'
import json, sys
from pathlib import Path

try:
    import yaml
except ImportError as e:
    raise SystemExit(f"E1 FAIL: PyYAML required for regulated extraEnv compare ({e})") from e

reg = yaml.safe_load(Path(sys.argv[1]).read_text()) or {}
kind = yaml.safe_load(Path(sys.argv[2]).read_text()) or {}
doc = json.loads(Path(sys.argv[3]).read_text())
items = doc.get("items") or []
if not items:
    raise SystemExit("E1 FAIL: no deployments for release")

# Host overlay may replace these names via extraEnvAppend.
override_names = {
    (e.get("name") or "")
    for e in (kind.get("extraEnvAppend") or [])
    if isinstance(e, dict) and e.get("name")
}
expected = {}
for e in reg.get("extraEnv") or []:
    name = e.get("name")
    if not name or name in override_names:
        continue
    if "value" in e:
        expected[name] = str(e["value"])

# Always require tier regulated (from pluginTiers or extraEnv).
expected["CLAWQL_TIER"] = "regulated"

mcp_env = None
for dep in items:
    name = dep.get("metadata", {}).get("name", "")
    if "proxy" in name:
        continue
    for c in dep["spec"]["template"]["spec"].get("containers") or []:
        cname = c.get("name", "")
        if "proxy" in cname:
            continue
        env = {e["name"]: e.get("value") for e in (c.get("env") or []) if "name" in e and "value" in e}
        if env.get("CLAWQL_TIER") == "regulated" or "CLAWQL_WORM_ENABLED" in env:
            mcp_env = env
            break
    if mcp_env is not None:
        break
if mcp_env is None:
    raise SystemExit("E1 FAIL: could not find MCP container env on release Deployments")

missing = [k for k, v in expected.items() if mcp_env.get(k) != v]
if missing:
    detail = {k: {"want": expected[k], "got": mcp_env.get(k)} for k in missing}
    raise SystemExit(f"E1 FAIL: regulated extraEnv missing/wrong on live pod: {detail}")
print(f"E1 OK: {len(expected)} regulated env keys match live MCP pod (overlay overrides excluded)")
PY

echo "==> K5: every Service is ClusterIP"
kubectl -n "${NS}" get svc -o json >"${ARTIFACT_DIR}/services.json"
python3 - "${ARTIFACT_DIR}/services.json" <<'PY'
import json, sys
from pathlib import Path
doc = json.loads(Path(sys.argv[1]).read_text())
bad = []
for item in doc.get("items", []):
    t = item.get("spec", {}).get("type")
    name = item.get("metadata", {}).get("name")
    if t in ("LoadBalancer", "NodePort"):
        bad.append(f"{name}:{t}")
if bad:
    raise SystemExit(f"K5 FAIL non-ClusterIP services: {bad}")
print("K5 OK: all Services ClusterIP")
PY

echo "==> K6: live pod security context (H4 hard-fail)"
# Exclude kind fixtures (LocalStack, JWKS, net probes) by label, not by name.
kubectl -n "${NS}" get pods -l 'app.kubernetes.io/name in (clawql-mcp),app.kubernetes.io/instance='"${REL}" \
  -o json >"${ARTIFACT_DIR}/pods.json"
python3 - "${ARTIFACT_DIR}/pods.json" <<'PY'
import json, sys
from pathlib import Path
doc = json.loads(Path(sys.argv[1]).read_text())
pods = doc.get("items", [])
if not pods:
    raise SystemExit("K6 FAIL: no clawql-mcp pods for release")
# Release pods selected by app.kubernetes.io/name=clawql-mcp (MCP, proxy, NATS worker/bridge).
checked = 0
for pod in pods:
    labels = pod["metadata"].get("labels") or {}
    # Skip fixtures labeled clawql-kind-fixture (never apply to chart pods).
    if labels.get("clawql-kind-fixture") == "true":
        continue
    name = pod["metadata"]["name"]
    pod_sc = pod["spec"].get("securityContext") or {}
    for c in pod["spec"].get("containers", []):
        checked += 1
        sc = c.get("securityContext") or {}
        if sc.get("allowPrivilegeEscalation") is not False:
            raise SystemExit(f"K6 FAIL {name}/{c['name']}: allowPrivilegeEscalation")
        if sc.get("readOnlyRootFilesystem") is not True:
            raise SystemExit(
                f"K6 FAIL {name}/{c['name']}: readOnlyRootFilesystem not true "
                f"({sc.get('readOnlyRootFilesystem')})"
            )
        caps = (sc.get("capabilities") or {}).get("drop") or []
        if "ALL" not in caps and "all" not in caps:
            raise SystemExit(f"K6 FAIL {name}/{c['name']}: capabilities.drop missing ALL")
        run_as_non_root = sc.get("runAsNonRoot")
        if run_as_non_root is None:
            run_as_non_root = pod_sc.get("runAsNonRoot")
        if run_as_non_root is not True:
            raise SystemExit(
                f"K6 FAIL {name}/{c['name']}: runAsNonRoot not true "
                f"(container={sc.get('runAsNonRoot')}, pod={pod_sc.get('runAsNonRoot')})"
            )
    for v in pod["spec"].get("volumes", []):
        if "hostPath" in v:
            raise SystemExit(f"K6 FAIL {name}: hostPath volume {v.get('name')}")
        if v.get("hostPath", {}).get("path") in ("/var/run/docker.sock", "/run/docker.sock"):
            raise SystemExit(f"K6 FAIL {name}: docker socket mount")
if checked == 0:
    raise SystemExit("K6 FAIL: no containers checked")
print(f"K6 OK: {checked} containers meet RORFS / drop ALL / runAsNonRoot")
PY

echo "==> K7: mcpProxy is nginx passthrough with digest-pinned image (not JWT/ATR)"
helm get values "${REL}" -n "${NS}" -a >"${ARTIFACT_DIR}/helm-values.yaml"
python3 - "${ARTIFACT_DIR}/helm-values.yaml" <<'PY'
import sys
from pathlib import Path
import yaml

doc = yaml.safe_load(Path(sys.argv[1]).read_text()) or {}
proxy = doc.get("mcpProxy") or {}
assert proxy.get("enabled") is True, "K7: mcpProxy.enabled"
assert proxy.get("mode", "nginx") == "nginx", "K7: mode must be nginx passthrough"
img = proxy.get("image") or {}
digest = img.get("digest") or ""
assert digest.startswith("sha256:"), f"K7: nginx image must be digest-pinned, got {digest!r}"
print("K7 OK: mcpProxy nginx passthrough with digest", digest[:18] + "...")
PY

echo "==> K1: runtime WORM refusal via kubectl set env (Helm now refuses WORM=0 render)"
# H3: chart refuse CLAWQL_WORM_ENABLED=0 at render time, so reach the runtime gate by
# copying the live MCP Deployment and patching env after install.
kubectl -n "${NS}" get "deployment/${MCP_DEPLOY}" -o json >"${ARTIFACT_DIR}/mcp-deploy.json"
python3 - "${ARTIFACT_DIR}/mcp-deploy.json" "${ARTIFACT_DIR}/wormoff-deploy.json" <<'PY'
import json, sys
from pathlib import Path
doc = json.loads(Path(sys.argv[1]).read_text())
# Strip status / resourceVersion so create succeeds as a sibling Deployment.
meta = doc["metadata"]
for k in ("resourceVersion", "uid", "creationTimestamp", "generation", "managedFields"):
    meta.pop(k, None)
meta["name"] = "clawql-wormoff-mcp"
labels = meta.setdefault("labels", {})
labels["app.kubernetes.io/instance"] = "clawql-wormoff"
labels["clawql-kind-fixture"] = "false"
spec = doc["spec"]
spec["replicas"] = 1
# Unique selector so it doesn't fight the main Deployment.
# matchLabels must be a subset of template labels (API validation).
sel = spec.setdefault("selector", {}).setdefault("matchLabels", {})
sel["app"] = "clawql-wormoff-mcp"
sel["app.kubernetes.io/instance"] = "clawql-wormoff"
sel["app.kubernetes.io/name"] = "clawql-mcp"
tpl_labels = spec["template"]["metadata"].setdefault("labels", {})
tpl_labels["app"] = "clawql-wormoff-mcp"
tpl_labels["app.kubernetes.io/instance"] = "clawql-wormoff"
tpl_labels["app.kubernetes.io/name"] = "clawql-mcp"
# Drop probes that would keep restarting forever without changing the crash signal.
for key in ("readinessProbe", "livenessProbe", "startupProbe"):
    for c in spec["template"]["spec"].get("containers", []):
        c.pop(key, None)
        env = c.setdefault("env", [])
        found = False
        for e in env:
            if e.get("name") == "CLAWQL_WORM_ENABLED":
                e["value"] = "0"
                found = True
        if not found:
            env.append({"name": "CLAWQL_WORM_ENABLED", "value": "0"})
Path(sys.argv[2]).write_text(json.dumps(doc))
PY
kubectl -n "${NS}" apply -f "${ARTIFACT_DIR}/wormoff-deploy.json"
# Also set via kubectl set env so the check matches the H3/K1 route in the spec.
kubectl -n "${NS}" set env "deployment/clawql-wormoff-mcp" CLAWQL_WORM_ENABLED=0

# E2: do not treat ImagePullBackOff / ContainerCreating as a WORM refusal success.
echo "==> K1 wait until worm-off containers leave image-pull / creating"
WORMOFF_READY_TO_JUDGE=0
for _ in $(seq 1 60); do
  kubectl -n "${NS}" get pods -l "app.kubernetes.io/instance=clawql-wormoff" -o json \
    >"${ARTIFACT_DIR}/wormoff-pods.json" 2>/dev/null || echo '{}' >"${ARTIFACT_DIR}/wormoff-pods.json"
  if python3 - "${ARTIFACT_DIR}/wormoff-pods.json" <<'PY'
import json, sys
from pathlib import Path
doc = json.loads(Path(sys.argv[1]).read_text())
items = doc.get("items") or []
if not items:
    raise SystemExit(2)
for pod in items:
    statuses = pod.get("status", {}).get("containerStatuses") or []
    if not statuses:
        raise SystemExit(2)
    for cs in statuses:
        waiting = (cs.get("state") or {}).get("waiting") or {}
        reason = waiting.get("reason") or ""
        if reason in ("ImagePullBackOff", "ErrImagePull", "ContainerCreating", "PodInitializing"):
            raise SystemExit(2)
        if (
            cs.get("state", {}).get("running")
            or cs.get("state", {}).get("terminated")
            or (cs.get("lastState") or {}).get("terminated")
        ):
            raise SystemExit(0)
raise SystemExit(2)
PY
  then
    WORMOFF_READY_TO_JUDGE=1
    break
  fi
  sleep 5
done
if [[ "${WORMOFF_READY_TO_JUDGE}" != "1" ]]; then
  echo "K1 FAIL: worm-off pods never left image-pull/creating — cannot judge WORM refusal" >&2
  exit 1
fi

# Without probes, Ready flips as soon as the process starts — before the regulated
# boot refuse can exit. Do not fail on the first ready=true sample; poll until we
# see the WORM refusal log plus a crash/not-Ready signal, or time out.
echo "==> K1 wait for WORM refusal log + crash/not-Ready (Ready can flip briefly)"
K1_PASS=0
READY_STREAK=0
for _ in $(seq 1 36); do
  kubectl -n "${NS}" get pods -l "app.kubernetes.io/instance=clawql-wormoff" -o json \
    >"${ARTIFACT_DIR}/wormoff-pods.json" 2>/dev/null || echo '{}' >"${ARTIFACT_DIR}/wormoff-pods.json"
  WORMOFF_LOGS="$(kubectl -n "${NS}" logs -l "app.kubernetes.io/instance=clawql-wormoff" --all-containers --tail=200 2>/dev/null || true)"
  echo "${WORMOFF_LOGS}" >"${ARTIFACT_DIR}/wormoff-logs.txt"
  JUDGE="$(python3 - "${ARTIFACT_DIR}/wormoff-pods.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
ready_any = False
crash_or_down = False
for it in d.get("items") or []:
    for cs in (it.get("status") or {}).get("containerStatuses") or []:
        if cs.get("ready"):
            ready_any = True
        st = cs.get("state") or {}
        waiting = (st.get("waiting") or {}).get("reason") or ""
        if waiting in ("CrashLoopBackOff", "Error", "CreateContainerConfigError"):
            crash_or_down = True
        if st.get("terminated") or ((cs.get("lastState") or {}).get("terminated")):
            crash_or_down = True
        if int(cs.get("restartCount") or 0) >= 1:
            crash_or_down = True
        if not cs.get("ready") and not st.get("running"):
            crash_or_down = True
print("ready" if ready_any else "not_ready")
print("crash" if crash_or_down else "stable")
PY
)"
  READY_LINE="$(echo "${JUDGE}" | sed -n '1p')"
  CRASH_LINE="$(echo "${JUDGE}" | sed -n '2p')"
  HAS_WORM=0
  if echo "${WORMOFF_LOGS}" | grep -Eiq 'regulated.*WORM disabled|WORM disabled'; then
    HAS_WORM=1
  fi
  if [[ "${HAS_WORM}" -eq 1 && "${CRASH_LINE}" == "crash" ]]; then
    K1_PASS=1
    break
  fi
  if [[ "${HAS_WORM}" -eq 1 && "${READY_LINE}" == "not_ready" ]]; then
    K1_PASS=1
    break
  fi
  if [[ "${READY_LINE}" == "ready" && "${HAS_WORM}" -eq 0 ]]; then
    READY_STREAK=$((READY_STREAK + 1))
  else
    READY_STREAK=0
  fi
  # ~60s of Ready without a WORM refusal line → the gate is not firing.
  if [[ "${READY_STREAK}" -ge 12 ]]; then
    echo "K1 FAIL: worm-off pods stayed Ready without a WORM refusal log" >&2
    echo "${WORMOFF_LOGS}" | tail -50 >&2 || true
    exit 1
  fi
  sleep 5
done
if [[ "${K1_PASS}" != "1" ]]; then
  echo "K1 FAIL: timed out waiting for WORM refusal + crash/not-Ready" >&2
  tail -50 "${ARTIFACT_DIR}/wormoff-logs.txt" >&2 || true
  kubectl -n "${NS}" get pods -l "app.kubernetes.io/instance=clawql-wormoff" -o wide >&2 || true
  exit 1
fi
echo "K1 OK: worm-off Deployment not Ready; logs carry WORM refusal (positive control: main Ready)"
# Do not wait on app.kubernetes.io/instance=${REL}: sealed Vault pods share that
# label and never become Ready. Wait only for the MCP Deployment we already rolled out.
kubectl -n "${NS}" rollout status "deployment/${MCP_DEPLOY}" --timeout=120s

echo "==> K3/K4 network policy probes (positive + negative)"
# Prefer the MCP HTTP Service (not the proxy) by app label from fullnameOverride.
MCP_SVC="$(kubectl -n "${NS}" get svc -l "app.kubernetes.io/instance=${REL},app=clawql-mcp-http" \
  -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)"
if [[ -z "${MCP_SVC}" ]]; then
  MCP_SVC="$(kubectl -n "${NS}" get svc -l "app.kubernetes.io/instance=${REL},app.kubernetes.io/name=clawql-mcp" \
    -o jsonpath='{range .items[*]}{.metadata.name}{"\n"}{end}' | grep -v proxy | head -1 || true)"
fi
if [[ -z "${MCP_SVC}" ]]; then
  echo "K3 FAIL: could not resolve MCP Service for release ${REL}" >&2
  exit 1
fi
MCP_PORT="$(kubectl -n "${NS}" get svc "${MCP_SVC}" -o jsonpath='{.spec.ports[0].port}')"
echo "MCP Service: ${MCP_SVC}:${MCP_PORT}"

# Positive: curl LocalStack health from a Job in NS (same-namespace allow path)
kubectl -n "${NS}" delete job clawql-net-pos --ignore-not-found
kubectl -n "${NS}" create job clawql-net-pos --image="${CURL_IMAGE}" -- \
  curl -sf -o /dev/null -w '%{http_code}' "http://clawql-localstack.${NS}.svc.cluster.local:4566/_localstack/health"
kubectl -n "${NS}" wait --for=condition=complete job/clawql-net-pos --timeout=60s
echo "K4 positive (namespace Job) OK: LocalStack reachable from release namespace"

# H2: K3 positive control must fail if DNS/policy/path is broken — no `|| true`,
# and require a non-000 HTTP status in the Job log.
kubectl -n "${NS}" delete job clawql-net-mcp-pos --ignore-not-found
kubectl -n "${NS}" create job clawql-net-mcp-pos --image="${CURL_IMAGE}" -- \
  sh -c "code=\$(curl -sS --max-time 10 -o /dev/null -w '%{http_code}' http://${MCP_SVC}.${NS}.svc.cluster.local:${MCP_PORT}/healthz); echo \"http_code=\$code\"; case \"\$code\" in 000) exit 1 ;; *) exit 0 ;; esac"
kubectl -n "${NS}" wait --for=condition=complete job/clawql-net-mcp-pos --timeout=60s
POS_LOG="$(kubectl -n "${NS}" logs job/clawql-net-mcp-pos 2>/dev/null || true)"
echo "K3 pos log: ${POS_LOG}"
if ! echo "${POS_LOG}" | grep -Eq 'http_code=[1-5][0-9][0-9]'; then
  echo "K3 FAIL: in-namespace positive control did not report a real HTTP status" >&2
  exit 1
fi
echo "K3 positive OK: in-namespace Job reached ${MCP_SVC} (DNS+policy path works)"

# Negative: pod in other namespace should fail to reach MCP Service (timeout/refused — not NXDOMAIN alone)
kubectl create namespace clawql-net-deny --dry-run=client -o yaml | kubectl apply -f -
kubectl -n clawql-net-deny delete job clawql-net-neg --ignore-not-found
kubectl -n clawql-net-deny create job clawql-net-neg --image="${CURL_IMAGE}" -- \
  sh -c "out=\$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}:%{errormsg}' http://${MCP_SVC}.${NS}.svc.cluster.local:${MCP_PORT}/healthz 2>&1 || true); echo \"\$out\"; echo \"\$out\" | grep -qi 'Could not resolve host' && exit 2; echo \"\$out\" | grep -E '^(000:|000\$)' >/dev/null && exit 0; exit 1"
kubectl -n clawql-net-deny wait --for=condition=complete job/clawql-net-neg --timeout=60s
NEG_LOG="$(kubectl -n clawql-net-deny logs job/clawql-net-neg 2>/dev/null || true)"
echo "K3 neg log: ${NEG_LOG}"
echo "K3 OK: cross-namespace MCP call blocked (not a DNS NXDOMAIN on wrong Service name)"

# D5: K2 (missing secret), K4-neg (MCP netns), wire Job + row 8.
# Wire settings come from the Helm overlay (P3) — no live Deployment/Service/NetPol patch.
d5_run_k2_missing_secret
d5_run_k4_negatives
d5_build_wire_image
d5_deploy_wire_sink
d5_run_wire_job
d5_run_row8_cli
rm -rf "${JWKS_DIR}"

if [[ "${MODE}" == "signed" ]]; then
  # Kyverno verifyImages / Cosign denial (N2/N3) — not generic "denied".
  VERIFY_DENY_RE='verifyImages|image verification|signature.*verif|cosign|no matching signatures|subject.*match'
  # N4 fail-closed: webhook unreachable with failurePolicy=Fail.
  WEBHOOK_DENY_RE='failed calling webhook|no endpoints available|connection refused|webhook.*kyverno|context deadline|ServiceUnavailable'

  if [[ -n "${FAULT_OFF}" ]]; then
    echo "==> FAULT_OFF=${FAULT_OFF}: deliberate fault removed — this run must go red at ${FAULT_OFF}"
  fi

  echo "==> N2: unsigned local image must be denied by Cosign verifyImages"
  set +e
  kubectl -n "${NS}" delete pod clawql-n2-unsigned --ignore-not-found >/dev/null 2>&1
  if [[ "${FAULT_OFF}" == "N2" ]]; then
    # Fault removed: probe the signed digest (should admit) so the deny check fails.
    echo "FAULT_OFF=N2: probing signed digest instead of :unsigned-ci"
    N2_OUT="$(run_signed_probe_pod clawql-n2-unsigned 2>&1)"
    N2_RC=$?
  else
    UNSIGNED_TAG="${SIGNED_IMAGE_REPO}:unsigned-ci"
    docker build -t "${UNSIGNED_TAG}" -f "${ROOT}/docker/Dockerfile" --target runtime "${ROOT}"
    kind load docker-image "${UNSIGNED_TAG}" --name "${CLUSTER_NAME}"
    N2_OUT="$(kubectl -n "${NS}" run clawql-n2-unsigned --image="${UNSIGNED_TAG}" \
      --image-pull-policy=Never --restart=Never \
      --overrides='{"spec":{"securityContext":{"runAsNonRoot":true,"runAsUser":65532}}}' \
      --command -- sleep 5 2>&1)"
    N2_RC=$?
  fi
  set -e
  echo "${N2_OUT}" | tee "${ARTIFACT_DIR}/n2-unsigned.txt"
  if [[ "${N2_RC}" -eq 0 ]]; then
    echo "N2 FAIL: unsigned image was admitted" >&2
    kubectl -n "${NS}" delete pod clawql-n2-unsigned --ignore-not-found || true
    exit 1
  fi
  if ! echo "${N2_OUT}" | grep -Eiq "${VERIFY_DENY_RE}"; then
    echo "N2 FAIL: admission failed without a verifyImages/signature signal" >&2
    exit 1
  fi
  echo "N2 OK: unsigned image denied by verifyImages"

  echo "==> N3 positive control: same pod shape admitted under real subject"
  if ! run_signed_probe_pod clawql-n3-pos; then
    echo "N3 FAIL: positive control could not admit signed image under real subject" >&2
    exit 1
  fi
  kubectl -n "${NS}" delete pod clawql-n3-pos --ignore-not-found
  echo "N3 positive OK"

  BAD_SUBJECT='^https://example\.invalid/no-match$'
  echo "==> N3: impossible subjectRegExp must deny the real signed image"
  if [[ "${FAULT_OFF}" == "N3" ]]; then
    # Fault removed: keep the real subject pin so the signed probe admits.
    echo "FAULT_OFF=N3: keeping real subjectRegExp (no impossible pin)"
    wait_cosign_policy "${REAL_SUBJECT}"
  else
    patch_cosign_subject "${BAD_SUBJECT}"
  fi
  set +e
  N3_OUT="$(run_signed_probe_pod clawql-n3-subject 2>&1)"
  N3_RC=$?
  set -e
  echo "${N3_OUT}" | tee "${ARTIFACT_DIR}/n3-subject.txt"
  if [[ "${N3_RC}" -eq 0 ]]; then
    echo "N3 FAIL: signed image admitted under non-matching subjectRegExp" >&2
    kubectl -n "${NS}" delete pod clawql-n3-subject --ignore-not-found || true
    patch_cosign_subject "${REAL_SUBJECT}" || true
    exit 1
  fi
  if ! echo "${N3_OUT}" | grep -Eiq "${VERIFY_DENY_RE}"; then
    echo "N3 FAIL: deny was not a Kyverno verifyImages/signature failure" >&2
    # Always restore real subject before exiting so N4/cleanup are not left poisoned.
    patch_cosign_subject "${REAL_SUBJECT}" || true
    exit 1
  fi
  echo "N3 OK: subject pin checked (verifyImages deny)"
  # Restore real subjectRegExp (policy patch only — no helm re-apply of Deployment).
  patch_cosign_subject "${REAL_SUBJECT}"

  echo "==> N4 positive control: same pod shape admitted with admission up"
  if ! run_signed_probe_pod clawql-n4-pos; then
    echo "N4 FAIL: positive control could not admit signed image with Kyverno up" >&2
    exit 1
  fi
  kubectl -n "${NS}" delete pod clawql-n4-pos --ignore-not-found
  echo "N4 positive OK"

  echo "==> N4: Kyverno admission scaled to 0 must fail closed (webhook error)"
  ADM_DEPLOY=""
  if [[ "${FAULT_OFF}" == "N4" ]]; then
    # Fault removed: leave admission at one replica so the probe admits.
    echo "FAULT_OFF=N4: leaving Kyverno admission at one replica"
  else
  ADM_DEPLOY="$(kubectl -n kyverno get deploy -o name | grep -E 'admission' | head -1 || true)"
  if [[ -z "${ADM_DEPLOY}" ]]; then
    ADM_DEPLOY="$(kubectl -n kyverno get deploy -o name | head -1 || true)"
  fi
  if [[ -z "${ADM_DEPLOY}" ]]; then
    echo "N4 FAIL: could not find Kyverno admission Deployment" >&2
    exit 1
  fi
  # Service that backs mutate.kyverno.svc-fail / validate.kyverno.svc-fail.
  ADM_SVC="$(kubectl -n kyverno get svc -o jsonpath='{range .items[*]}{.metadata.name}{"\n"}{end}' \
    | grep -E 'svc$|admission' | head -1 || true)"
  if [[ -z "${ADM_SVC}" ]]; then
    echo "N4 FAIL: could not find Kyverno admission Service" >&2
    kubectl -n kyverno get svc >&2 || true
    exit 1
  fi
  # Snapshot Fail webhooks BEFORE scale-down. Kyverno deletes its
  # Mutating/ValidatingWebhookConfigurations when admission goes down
  # (IsGoingDown cleanup), which would make scale-to-0 look open instead of
  # fail-closed. We re-apply the snapshot after endpoints are empty so the
  # API server still has failurePolicy=Fail pointing at kyverno-svc.
  python3 - "${ARTIFACT_DIR}/n4-fail-webhooks.json" "${ADM_SVC}" <<'PY'
import json, subprocess, sys
from pathlib import Path
out_path, svc = sys.argv[1], sys.argv[2]
items = []
for kind in ("mutatingwebhookconfiguration", "validatingwebhookconfiguration"):
    doc = json.loads(subprocess.check_output(
        ["kubectl", "get", kind, "-o", "json"], text=True))
    for it in doc.get("items") or []:
        webs = it.get("webhooks") or []
        keep = False
        for wh in webs:
            if (wh.get("failurePolicy") or "") != "Fail":
                continue
            client = ((wh.get("clientConfig") or {}).get("service") or {})
            if client.get("namespace") == "kyverno" or svc in (client.get("name") or ""):
                keep = True
                break
            # Also keep named Kyverno Fail hooks (mutate.kyverno.svc-fail).
            if "kyverno" in (wh.get("name") or "") and "fail" in (wh.get("name") or "").lower():
                keep = True
                break
        if not keep:
            # Keep any Fail webhook that mentions kyverno in the object name.
            if "kyverno" in (it.get("metadata") or {}).get("name", "") and any(
                (w.get("failurePolicy") or "") == "Fail" for w in webs
            ):
                keep = True
        if not keep:
            continue
        meta = it.setdefault("metadata", {})
        for k in ("resourceVersion", "uid", "creationTimestamp", "generation",
                  "managedFields", "selfLink"):
            meta.pop(k, None)
        it.pop("status", None)
        items.append(it)
if not items:
    raise SystemExit("N4 FAIL: no Kyverno failurePolicy=Fail webhooks to snapshot")
Path(out_path).write_text(json.dumps({"apiVersion": "v1", "kind": "List", "items": items}))
print(f"N4 snapshot: {len(items)} Fail webhook config(s)")
PY

  kubectl -n kyverno scale "${ADM_DEPLOY}" --replicas=0
  # Force-delete terminating admission pods so Endpoints clear; readyReplicas==0 alone races.
  kubectl -n kyverno delete pods \
    -l 'app.kubernetes.io/component in (admission-controller,admission)' \
    --force --grace-period=0 --ignore-not-found >/dev/null 2>&1 || true
  while read -r pod; do
    [[ -z "${pod}" ]] && continue
    kubectl -n kyverno delete "${pod}" --force --grace-period=0 --ignore-not-found >/dev/null 2>&1 || true
  done < <(kubectl -n kyverno get pods -o name 2>/dev/null | grep -E 'admission' || true)
  ENDPOINTS_CLEARED=0
  for _ in $(seq 1 90); do
    ready="$(kubectl -n kyverno get "${ADM_DEPLOY}" -o jsonpath='{.status.readyReplicas}' 2>/dev/null || true)"
    addrs="$(python3 - "${ADM_SVC}" <<'PY'
import json, subprocess, sys
svc = sys.argv[1]
n = 0
try:
    slices = json.loads(subprocess.check_output(
        ["kubectl", "-n", "kyverno", "get", "endpointslices",
         "-l", f"kubernetes.io/service-name={svc}", "-o", "json"],
        stderr=subprocess.DEVNULL, text=True))
    items = slices.get("items") or []
    if items:
        for it in items:
            for ep in it.get("endpoints") or []:
                cond = ep.get("conditions") or {}
                if cond.get("ready", True) is False:
                    continue
                n += 1
        print(n)
        raise SystemExit
except Exception:
    pass
try:
    ep = json.loads(subprocess.check_output(
        ["kubectl", "-n", "kyverno", "get", "endpoints", svc, "-o", "json"],
        stderr=subprocess.DEVNULL, text=True))
    for s in ep.get("subsets") or []:
        n += len(s.get("addresses") or [])
except Exception:
    n = 1
print(n)
PY
)"
    if [[ -z "${ready}" || "${ready}" == "0" ]] && [[ "${addrs}" == "0" ]]; then
      ENDPOINTS_CLEARED=1
      echo "Kyverno admission down: readyReplicas=0 endpoints=${ADM_SVC}=0"
      break
    fi
    sleep 2
  done
  if [[ "${ENDPOINTS_CLEARED}" != "1" ]]; then
    echo "N4 FAIL: Kyverno admission Service ${ADM_SVC} still has endpoints after scale to 0" >&2
    kubectl -n kyverno get "${ADM_DEPLOY}" -o wide >&2 || true
    kubectl -n kyverno get endpoints "${ADM_SVC}" -o yaml >&2 || true
    kubectl -n kyverno get pods -o wide >&2 || true
    kubectl -n kyverno scale "${ADM_DEPLOY}" --replicas=1 || true
    exit 1
  fi
  # Re-install Fail webhooks so API server still fail-closes with no endpoints.
  kubectl apply -f "${ARTIFACT_DIR}/n4-fail-webhooks.json"
  if ! kubectl get mutatingwebhookconfiguration,validatingwebhookconfiguration -o yaml 2>/dev/null \
    | grep -Eiq 'failurePolicy:\s*Fail'; then
    echo "N4 FAIL: Fail webhooks missing after re-apply" >&2
    kubectl -n kyverno scale "${ADM_DEPLOY}" --replicas=1 || true
    exit 1
  fi
  fi # FAULT_OFF != N4
  set +e
  N4_OUT="$(run_signed_probe_pod clawql-n4-failclosed 2>&1)"
  N4_RC=$?
  set -e
  echo "${N4_OUT}" | tee "${ARTIFACT_DIR}/n4-failclosed.txt"
  if [[ -n "${ADM_DEPLOY}" ]]; then
    kubectl -n kyverno scale "${ADM_DEPLOY}" --replicas=1
    kubectl -n kyverno rollout status "${ADM_DEPLOY}" --timeout=180s
    wait_cosign_policy "${REAL_SUBJECT}" || true
  fi
  if [[ "${N4_RC}" -eq 0 ]]; then
    echo "N4 FAIL: pod admitted while Kyverno admission was scaled to 0 (not fail-closed)" >&2
    kubectl -n "${NS}" delete pod clawql-n4-failclosed --ignore-not-found || true
    exit 1
  fi
  if ! echo "${N4_OUT}" | grep -Eiq "${WEBHOOK_DENY_RE}"; then
    echo "N4 FAIL: deny was not a webhook call failure (failurePolicy=Fail)" >&2
    exit 1
  fi
  echo "N4 OK: failurePolicy=Fail denied create with admission down (webhook error)"

  echo "regulated-kind SIGNED OK: N1–N4 Cosign matrix + N5 (K1–K7, K2, K4-neg, in-cluster wire) green"
  echo "SUMMARY: Kata remains disabled on kind (not runtime-isolation evidence)."
  echo "SUMMARY: inference.enabled=false on regulated — row 10 stays process-level (D1 wire)."
else
  echo "regulated-kind OK: K1–K7 + K2 + K4-neg + in-cluster wire rows 5/6/7/7b/8/9/11/12 green"
  echo "SUMMARY: Kata remains disabled on kind (not runtime-isolation evidence)."
  echo "SUMMARY: inference.enabled=false on regulated — row 10 stays process-level (D1 wire)."
fi
