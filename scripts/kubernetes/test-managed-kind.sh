#!/usr/bin/env bash
# T30: install the real chart in managed multi-tenant mode on a throwaway kind
# cluster, sign in, and answer one Agent Chat turn.
#
# Values: values-managed-production.yaml + ci/values-managed-kind.yaml.
# Images: built from this checkout (apps/dashboard/Dockerfile, docker/Dockerfile).
# Outside services (Postgres, NATS, Supabase Auth, fake model provider, TLS edge)
# run in the clawql-fixtures namespace. Vault is the one the chart installs.
# Every secret is generated here, kept in a private temp directory, and stored in
# Kubernetes Secrets. The cluster and the directory are deleted on exit.
#
# Requires Docker, openssl, jq and node. Options:
#   CLAWQL_MANAGED_KIND_ARTIFACTS   where logs and results go
#   CLAWQL_MANAGED_KIND_SKIP_BUILD=1  use the images that are already built
#   CLAWQL_MANAGED_KIND_KEEP=1      keep the cluster, for debugging on your machine
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "${ROOT}"

for flag in CLAWQL_E2E_HARNESS CLAWQL_MANAGED_AUTH_MOCK CLAWQL_DESKTOP_MANAGED_FIXTURE; do
  if [[ -n "${!flag:-}" ]]; then
    echo "refusing to run with ${flag} set" >&2
    exit 1
  fi
done

CLUSTER="${CLAWQL_MANAGED_KIND_CLUSTER:-clawql-managed}"
NS=clawql
FX=clawql-fixtures
REL=clawql
CHART="${ROOT}/manifests/charts/clawql-mcp"
FILES="${ROOT}/scripts/kubernetes/managed-kind"
CONSOLE_IMAGE=clawql-dashboard:managed-kind
GATEWAY_IMAGE=clawql-mcp:managed-kind
CONSOLE_DEPLOY=clawql-mcp-http-dashboard
GATEWAY_DEPLOY=clawql-mcp-http
VAULT_POD=clawql-hashicorpvault-0
CONSOLE_ORIGIN=https://console.clawql-kind.test
AUTH_HOST=supabase-auth.${FX}.svc.cluster.local

# Pins match test-regulated-kind.sh. Bump them together.
KIND_VERSION=v0.27.0
KIND_SHA256=a6875aaea358acf0ac07786b1a6755d08fd640f4c79b7a2e46681cc13f49a04b
KUBECTL_VERSION=v1.32.2
KUBECTL_SHA256=4f6a959dcc5b702135f8354cc7109b542a2933c46b808b248a214c1f69f817ea
KIND_NODE_IMAGE=kindest/node:v1.32.2@sha256:142f543559cc55d64e1ab9341df08e5ced84bd2e893736da8f51320f26f5950b
CALICO_VERSION=v3.29.2
CALICO_SHA256=999fe49427009aa1e6cc627061f9d54142c0d9dbe764350a70b4a5ac23c16afc

ARTIFACTS="${CLAWQL_MANAGED_KIND_ARTIFACTS:-/tmp/clawql-managed-kind-artifacts}"
mkdir -p "${ARTIFACTS}"
ARTIFACTS="$(cd "${ARTIFACTS}" && pwd)"
WORK="$(mktemp -d)"
chmod 700 "${WORK}"
mkdir -p "${WORK}/bin"
export PATH="${WORK}/bin:${PATH}"
export KUBECONFIG="${WORK}/kubeconfig"
SECRET_VALUES="${WORK}/secret-values.txt"
: >"${SECRET_VALUES}"
CLUSTER_CREATED=0
FORWARD_PIDS=()

log() { echo "==> $*"; }
fail() {
  echo "FAIL: $*" >&2
  exit 1
}

collect_logs() {
  kubectl get nodes,all,pv,pvc,netpol,sa -A -o wide >"${ARTIFACTS}/resources.txt" 2>&1 || true
  kubectl get events -A --sort-by=.lastTimestamp >"${ARTIFACTS}/events.txt" 2>&1 || true
  helm get manifest "${REL}" -n "${NS}" >"${ARTIFACTS}/rendered-manifests.yaml" 2>&1 || true
  local ns pod
  for ns in "${NS}" "${FX}"; do
    kubectl describe pods -n "${ns}" >"${ARTIFACTS}/describe-${ns}.txt" 2>&1 || true
    for pod in $(kubectl get pods -n "${ns}" -o name 2>/dev/null); do
      kubectl logs -n "${ns}" "${pod}" --all-containers --tail=2000 \
        >"${ARTIFACTS}/log-${ns}-${pod#pod/}.txt" 2>&1 || true
      kubectl logs -n "${ns}" "${pod}" --all-containers --tail=500 --previous \
        >"${ARTIFACTS}/log-${ns}-${pod#pod/}-previous.txt" 2>/dev/null \
        || rm -f "${ARTIFACTS}/log-${ns}-${pod#pod/}-previous.txt"
    done
  done
}

# Artifacts are public on a public repository, so remove any file that holds a
# generated secret before the workflow uploads the directory.
scrub_artifacts() {
  local leaked
  leaked="$(grep -rlF -f "${SECRET_VALUES}" "${ARTIFACTS}" 2>/dev/null || true)"
  [[ -s "${SECRET_VALUES}" && -n "${leaked}" ]] || return 0
  echo "FAIL: generated secrets found in these log files (removed):" >&2
  while IFS= read -r file; do
    echo "  ${file#"${ARTIFACTS}"/}" >&2
    rm -f "${file}"
  done <<<"${leaked}"
  return 1
}

cleanup() {
  local rc=$?
  trap - EXIT
  set +e
  if [[ "${CLUSTER_CREATED}" == 1 ]]; then
    log "Collect logs into ${ARTIFACTS}"
    collect_logs
  fi
  scrub_artifacts || rc=1
  local pid
  for pid in "${FORWARD_PIDS[@]}"; do kill "${pid}" 2>/dev/null; done
  if [[ "${CLAWQL_MANAGED_KIND_KEEP:-}" == 1 ]]; then
    echo "Kept cluster ${CLUSTER} and ${WORK} (it holds this run's secrets). KUBECONFIG=${KUBECONFIG}"
  else
    log "Delete cluster ${CLUSTER}"
    kind delete cluster --name "${CLUSTER}"
    rm -rf "${WORK}"
  fi
  if [[ "${rc}" == 0 ]]; then
    echo "managed-kind OK: the chart installs, signs in, answers a chat and adds a teammate"
  else
    echo "managed-kind FAILED (exit ${rc}). Logs: ${ARTIFACTS}" >&2
  fi
  exit "${rc}"
}
trap cleanup EXIT

# secret [prefix]: make a random value and remember it for the leak check.
secret() {
  local value
  value="${1:-}$(openssl rand -hex 24)"
  echo "${value}" >>"${SECRET_VALUES}"
  printf '%s' "${value}"
}

# create_secret <namespace> <name> <<< "KEY=value lines"
create_secret() {
  local file="${WORK}/$2.env"
  cat >"${file}"
  kubectl -n "$1" create secret generic "$2" --from-env-file="${file}"
}

# forward <namespace> <service> <remote port>: sets FORWARD_PORT
forward() {
  local out="${WORK}/forward-$2-$3.log"
  kubectl -n "$1" port-forward --address 127.0.0.1 "svc/$2" ":$3" >"${out}" 2>&1 &
  FORWARD_PIDS+=("$!")
  for _ in $(seq 1 60); do
    FORWARD_PORT="$(sed -nE 's/^Forwarding from 127\.0\.0\.1:([0-9]+) .*/\1/p' "${out}" | head -1)"
    [[ -n "${FORWARD_PORT}" ]] && return 0
    sleep 0.5
  done
  cat "${out}" >&2
  fail "port-forward to $2:$3 did not start"
}

install_tool() {
  local name="$1" url="$2" sha="$3"
  if command -v "${name}" >/dev/null && sha256sum "$(command -v "${name}")" | grep -q "^${sha} "; then
    return 0
  fi
  curl -fsSL "${url}" -o "${WORK}/bin/${name}"
  echo "${sha}  ${WORK}/bin/${name}" | sha256sum -c - >/dev/null
  chmod +x "${WORK}/bin/${name}"
}

log "Tools: kind ${KIND_VERSION}, kubectl ${KUBECTL_VERSION}"
install_tool kind "https://github.com/kubernetes-sigs/kind/releases/download/${KIND_VERSION}/kind-linux-amd64" "${KIND_SHA256}"
install_tool kubectl "https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/amd64/kubectl" "${KUBECTL_SHA256}"
for cmd in docker helm openssl jq node curl; do
  command -v "${cmd}" >/dev/null || fail "missing required command: ${cmd}"
done

# ---------------------------------------------------------------------------
log "The chart refuses to render without each required hosted setting"
render() {
  helm template "${REL}" "${CHART}" -n "${NS}" \
    -f "${CHART}/values-managed-production.yaml" -f "${CHART}/ci/values-managed-kind.yaml" "$@"
}
render >/dev/null
while read -r value setting; do
  if out="$(render --set "${value}=" 2>&1)"; then
    fail "the chart rendered without ${setting}"
  fi
  grep -q "refuses to start.*${setting}" <<<"${out}" || fail "unexpected error without ${setting}: ${out}"
  echo "OK: no ${setting}, no render"
done <<'EOF'
dashboard.managed.multiTenant CLAWQL_MANAGED_MULTI_TENANT
dashboard.managed.consoleOrigin CLAWQL_CONSOLE_ORIGIN
dashboard.managed.passkeyRpId CLAWQL_PASSKEY_RP_ID
dashboard.managed.rateLimitHmacSecretExistingSecret.name CLAWQL_RATE_LIMIT_HMAC_SECRET
dashboard.managed.connectionSecretsKeyExistingSecret.name CLAWQL_CONNECTION_SECRETS_KEY
dashboard.managed.supabaseServiceRoleKeyExistingSecret.name CLAWQL_SUPABASE_SERVICE_ROLE_KEY
EOF

# ---------------------------------------------------------------------------
if [[ "${CLAWQL_MANAGED_KIND_SKIP_BUILD:-}" != 1 ]]; then
  log "Build the console and gateway images"
  docker build -f apps/dashboard/Dockerfile -t "${CONSOLE_IMAGE}" .
  docker build -f docker/Dockerfile --target runtime -t "${GATEWAY_IMAGE}" .
  # The build cache is larger than the images, and a hosted runner is short of disk.
  if [[ "${GITHUB_ACTIONS:-}" == true ]]; then docker builder prune -af >/dev/null; fi
fi

log "Create the kind cluster with Calico, which enforces network policies"
kind delete cluster --name "${CLUSTER}" 2>/dev/null || true
cat >"${WORK}/kind.yaml" <<EOF
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
networking:
  disableDefaultCNI: true
  kubeProxyMode: nftables
  podSubnet: "192.168.0.0/16"
nodes:
  - role: control-plane
    image: ${KIND_NODE_IMAGE}
EOF
CLUSTER_CREATED=1
kind create cluster --name "${CLUSTER}" --config "${WORK}/kind.yaml" --wait 0s
# Calico in nftables mode needs no ip_set or ipip kernel module, so this also runs
# on machines with a minimal kernel. One node needs no tunnel between nodes.
curl -fsSL "https://raw.githubusercontent.com/projectcalico/calico/${CALICO_VERSION}/manifests/calico.yaml" -o "${WORK}/calico.yaml"
echo "${CALICO_SHA256}  ${WORK}/calico.yaml" | sha256sum -c - >/dev/null
sed -i -e '/name: CALICO_IPV4POOL_IPIP/{n;s/Always/Never/}' \
  -e 's/^\( *\)- name: FELIX_IPV6SUPPORT/\1- name: FELIX_NFTABLESMODE\n\1  value: "Enabled"\n&/' "${WORK}/calico.yaml"
grep -q FELIX_NFTABLESMODE "${WORK}/calico.yaml" || fail "could not switch Calico to nftables mode"
kubectl apply -f "${WORK}/calico.yaml" >/dev/null
kubectl -n kube-system rollout status daemonset/calico-node --timeout=300s
kubectl wait --for=condition=Ready nodes --all --timeout=180s
kind load docker-image "${CONSOLE_IMAGE}" "${GATEWAY_IMAGE}" --name "${CLUSTER}"

kubectl create namespace "${NS}"
kubectl create namespace "${FX}"

# ---------------------------------------------------------------------------
log "Generate this run's certificates and secrets"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=clawql kind test CA" \
  -keyout "${WORK}/ca.key" -out "${WORK}/ca.crt" 2>/dev/null
openssl req -newkey rsa:2048 -nodes -subj "/CN=clawql-fixtures" \
  -keyout "${WORK}/tls.key" -out "${WORK}/tls.csr" 2>/dev/null
openssl x509 -req -in "${WORK}/tls.csr" -CA "${WORK}/ca.crt" -CAkey "${WORK}/ca.key" \
  -CAcreateserial -days 2 -out "${WORK}/tls.crt" 2>/dev/null -extfile <(
    echo "subjectAltName=DNS:console.clawql-kind.test,DNS:${AUTH_HOST},DNS:model-provider.${FX}.svc.cluster.local,DNS:nats.${FX}.svc.cluster.local"
  )
kubectl -n "${FX}" create secret tls fixtures-tls --cert="${WORK}/tls.crt" --key="${WORK}/tls.key"

STATE_ADMIN_PW="$(secret)"
STATE_APP_PW="$(secret)"
STATE_SYSTEM_PW="$(secret)"
WORM_PW="$(secret)"
PENDING_PW="$(secret)"
AUTH_PW="$(secret)"
NATS_PASS="$(secret p)" # a leading digit could make NATS read it as a number
JWT_SECRET="$(secret)"
CONNECTION_KEY="$(openssl rand -hex 32)" # AES-256
echo "${CONNECTION_KEY}" >>"${SECRET_VALUES}"

# Supabase API keys are JWTs signed with the project's JWT secret.
api_key() {
  local token
  # shellcheck disable=SC2016  # JavaScript, not shell
  token="$(JWT_SECRET="${JWT_SECRET}" node -e '
    const { createHmac } = require("node:crypto");
    const enc = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
    const now = Math.floor(Date.now() / 1000);
    const body = `${enc({ alg: "HS256", typ: "JWT" })}.${enc({ role: process.argv[1], iss: "supabase", iat: now, exp: now + 86400 })}`;
    process.stdout.write(`${body}.${createHmac("sha256", process.env.JWT_SECRET).update(body).digest("base64url")}`);
  ' "$1")"
  echo "${token}" >>"${SECRET_VALUES}"
  printf '%s' "${token}"
}
ANON_KEY="$(api_key anon)"
SERVICE_ROLE_KEY="$(api_key service_role)"

create_secret "${FX}" postgres-passwords <<EOF
POSTGRES_PASSWORD=$(secret)
STATE_ADMIN_PW=${STATE_ADMIN_PW}
STATE_APP_PW=${STATE_APP_PW}
STATE_SYSTEM_PW=${STATE_SYSTEM_PW}
WORM_PW=${WORM_PW}
PENDING_PW=${PENDING_PW}
AUTH_PW=${AUTH_PW}
EOF
create_secret "${FX}" nats-login <<EOF
NATS_USER=clawql
NATS_PASS=${NATS_PASS}
EOF
create_secret "${FX}" gotrue-secrets <<EOF
GOTRUE_DB_DATABASE_URL=postgres://supabase_auth_admin:${AUTH_PW}@postgres:5432/supabase_auth?search_path=auth
GOTRUE_JWT_SECRET=${JWT_SECRET}
EOF

PG="postgres.${FX}.svc.cluster.local:5432"
create_secret "${NS}" clawql-hosted <<EOF
stateDatabaseUrl=postgresql://clawql_state_app:${STATE_APP_PW}@${PG}/clawql_state
stateSystemDatabaseUrl=postgresql://clawql_state_system_login:${STATE_SYSTEM_PW}@${PG}/clawql_state
pendingDatabaseUrl=postgresql://clawql_pending_app:${PENDING_PW}@${PG}/clawql_pending
wormPostgresUrl=postgresql://clawql_worm_app:${WORM_PW}@${PG}/clawql_worm
supabaseAnonKey=${ANON_KEY}
supabaseJwtSecret=${JWT_SECRET}
rateLimitHmacSecret=$(secret)
connectionSecretsKey=${CONNECTION_KEY}
natsUser=clawql
natsPass=${NATS_PASS}
EOF
create_secret "${NS}" clawql-supabase-service-role <<EOF
supabaseServiceRoleKey=${SERVICE_ROLE_KEY}
EOF
create_secret "${NS}" clawql-gateway-auth <<EOF
api-key=$(secret)
EOF
# The chart's default envFromSecret. Nothing in this test needs a provider token.
kubectl -n "${NS}" create secret generic clawql-provider-env

# ---------------------------------------------------------------------------
log "Start the outside services"
JOURNEY_FAKES="${ROOT}/apps/dashboard/e2e-cloud/journey/fakes"
kubectl -n "${FX}" create configmap fake-model \
  --from-file="${JOURNEY_FAKES}/model-provider.mjs" --from-file="${JOURNEY_FAKES}/record.mjs"
kubectl -n "${FX}" apply -f "${FILES}/fixtures.yaml"
for name in postgres nats fake-model gotrue edge; do
  kubectl -n "${FX}" rollout status "deployment/${name}" --timeout=240s
done

log "Create the shared volumes"
# kind's default storage class has no ReadWriteMany. A "local" volume on this
# one node does, and unlike hostPath the kubelet applies the pod's fsGroup to it.
NODE="$(kubectl get nodes -o jsonpath='{.items[0].metadata.name}')"
for volume in home tombstones; do
  docker exec "${NODE}" mkdir -p "/var/local/clawql-${volume}"
  kubectl apply -f - <<EOF
apiVersion: v1
kind: PersistentVolume
metadata:
  name: clawql-${volume}
spec:
  capacity: { storage: 1Gi }
  accessModes: [ReadWriteMany]
  storageClassName: ""
  claimRef: { namespace: ${NS}, name: clawql-${volume} }
  local: { path: /var/local/clawql-${volume} }
  nodeAffinity:
    required:
      nodeSelectorTerms:
        - matchExpressions:
            - { key: kubernetes.io/hostname, operator: In, values: ["${NODE}"] }
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: clawql-${volume}
  namespace: ${NS}
spec:
  accessModes: [ReadWriteMany]
  storageClassName: ""
  volumeName: clawql-${volume}
  resources: { requests: { storage: 1Gi } }
EOF
done
docker exec -i "${NODE}" sh -c 'cat >/var/local/clawql-home/kind-test-ca.crt' <"${WORK}/ca.crt"

log "Create the clawql_state tables as the database admin"
forward "${FX}" postgres 5432
PG_PORT="${FORWARD_PORT}"
echo "CLAWQL_STATE_DATABASE_ADMIN_URL=postgresql://clawql_state_admin:${STATE_ADMIN_PW}@127.0.0.1:${PG_PORT}/clawql_state" \
  >"${WORK}/state-admin.env"
docker run --rm --network host --env-file "${WORK}/state-admin.env" "${CONSOLE_IMAGE}" \
  node --input-type=module -e 'import { bootstrapStateSchemaAsAdmin } from "/packages/clawql-core/dist/index.js"; await bootstrapStateSchemaAsAdmin();'

# ---------------------------------------------------------------------------
log "Install the chart"
helm upgrade --install "${REL}" "${CHART}" -n "${NS}" \
  -f "${CHART}/values-managed-production.yaml" -f "${CHART}/ci/values-managed-kind.yaml"

log "Unseal the chart's Vault and bind the console and gateway policies"
for _ in $(seq 1 120); do
  [[ "$(kubectl -n "${NS}" get pod "${VAULT_POD}" -o jsonpath='{.status.phase}' 2>/dev/null)" == Running ]] && break
  sleep 2
done
for _ in $(seq 1 30); do
  if kubectl -n "${NS}" exec "${VAULT_POD}" -c vault -- vault operator init \
    -key-shares=1 -key-threshold=1 -format=json >"${WORK}/vault-init.json" 2>"${WORK}/vault-init.err"; then
    break
  fi
  sleep 2
done
[[ -s "${WORK}/vault-init.json" ]] || {
  cat "${WORK}/vault-init.err" >&2
  fail "Vault did not initialize"
}
jq -r '.root_token, .unseal_keys_b64[], .unseal_keys_hex[]' "${WORK}/vault-init.json" >>"${SECRET_VALUES}"
# The commands and keys go over stdin, so they stay out of process arguments.
{
  echo "set -e"
  echo "vault operator unseal '$(jq -r '.unseal_keys_b64[0]' "${WORK}/vault-init.json")' >/dev/null"
  echo "export VAULT_TOKEN='$(jq -r '.root_token' "${WORK}/vault-init.json")'"
  echo "vault secrets enable -path=secret kv-v2"
  echo "vault auth enable kubernetes"
  echo "vault write auth/kubernetes/config kubernetes_host=https://kubernetes.default.svc:443"
  for app in console gateway; do
    account="${GATEWAY_DEPLOY}"
    [[ "${app}" == console ]] && account="${CONSOLE_DEPLOY}"
    echo "vault policy write clawql-${app} - <<'HCL'"
    cat "${ROOT}/manifests/vault/policies/clawql-${app}.hcl"
    echo "HCL"
    echo "vault write auth/kubernetes/role/clawql-${app} bound_service_account_names=${account} bound_service_account_namespaces=${NS} audience=https://kubernetes.default.svc.cluster.local policies=clawql-${app} ttl=1h"
  done
} | kubectl -n "${NS}" exec -i "${VAULT_POD}" -c vault -- sh

log "Wait for the console and the gateway"
kubectl -n "${NS}" rollout status "deployment/${GATEWAY_DEPLOY}" --timeout=8m
kubectl -n "${NS}" rollout status "deployment/${CONSOLE_DEPLOY}" --timeout=8m

# ---------------------------------------------------------------------------
log "Check the live security settings"
kubectl -n "${NS}" get deploy "${CONSOLE_DEPLOY}" "${GATEWAY_DEPLOY}" -o json >"${ARTIFACTS}/deployments.json"
jq '
  [.items[] | .metadata.name as $name | .spec.template.spec as $pod | $pod.containers[]
   | (.securityContext // {}) as $sec
   | {
       name: $name,
       runAsUser: $sec.runAsUser,
       runAsNonRoot: ($sec.runAsNonRoot // $pod.securityContext.runAsNonRoot),
       readOnlyRootFilesystem: $sec.readOnlyRootFilesystem,
       allowPrivilegeEscalation: $sec.allowPrivilegeEscalation,
       dropsAll: (($sec.capabilities.drop // []) | index("ALL") != null),
       seccomp: $pod.securityContext.seccompProfile.type,
       probes: [has("startupProbe", "readinessProbe", "livenessProbe")],
       harnessFlags: [.env[].name | select(IN("CLAWQL_E2E_HARNESS", "CLAWQL_MANAGED_AUTH_MOCK", "CLAWQL_DESKTOP_MANAGED_FIXTURE", "CLAWQL_NATS_ALLOW_INSECURE"))]
     }]
' "${ARTIFACTS}/deployments.json" >"${ARTIFACTS}/security.json"
jq -c '.[]' "${ARTIFACTS}/security.json"
jq -e 'length == 2 and all(.[]; .runAsUser == 1000 and .runAsNonRoot and .readOnlyRootFilesystem
  and .allowPrivilegeEscalation == false and .dropsAll and .seccomp == "RuntimeDefault"
  and (.probes | all) and (.harnessFlags | length == 0))
' "${ARTIFACTS}/security.json" >/dev/null || fail "a security setting is weaker than the chart's defaults"
kubectl -n "${NS}" get pods -o json | jq -e --arg console "${CONSOLE_DEPLOY}" '
  [.items[] | select([.spec | .. | strings | select(test("service-?role|SERVICE_ROLE"; "i"))] | length > 0)
   | .metadata.labels.app] == [$console]
' >/dev/null || fail "a pod other than the console refers to the Supabase service role key"
if kubectl -n "${NS}" exec "deploy/${CONSOLE_DEPLOY}" -- \
  node -e 'require("node:fs").writeFileSync("/app/write-test", "x")' >/dev/null 2>&1; then
  fail "the console can write to its root file system"
fi
echo "OK: non-root, read-only root file system, no capabilities, probes on, service role key on the console only"

log "Check that the console's network policy is enforced"
probe() {
  kubectl -n "$1" exec "deploy/$2" -- node -e '
    const s = require("node:net").connect({ host: process.argv[1], port: Number(process.argv[2]), timeout: 5000 });
    s.on("connect", () => process.exit(0)).on("timeout", () => process.exit(7)).on("error", () => process.exit(8));
  ' "$3" "$4" >/dev/null 2>&1
}
FAKE_MODEL="fake-model.${FX}.svc.cluster.local"
probe "${FX}" fake-model "${FAKE_MODEL}" 8081 || fail "control: port 8081 is not reachable from another pod"
probe "${NS}" "${CONSOLE_DEPLOY}" "model-provider.${FX}.svc.cluster.local" 443 || fail "the console cannot reach port 443"
if probe "${NS}" "${CONSOLE_DEPLOY}" "${FAKE_MODEL}" 8081; then
  fail "the console reached port 8081, which its network policy does not allow"
fi
echo "OK: 443 allowed, 8081 blocked for the console and open for another pod"

# ---------------------------------------------------------------------------
log "Create a test org on the internal plan"
# create-test-internal-org.mjs refuses to run in Kubernetes and refuses any
# address that is not loopback. So it runs here, outside the cluster, in a plain
# container, and reaches the test cluster through loopback port-forwards.
forward "${FX}" edge 9999
AUTH_PORT="${FORWARD_PORT}"
TEST_EMAIL="kind-$(openssl rand -hex 4)@clawql-kind.test"
TEST_PASSWORD="$(secret)"
TEST_ORG_ID="org_kind_$(openssl rand -hex 4)"
cat >"${WORK}/create-org.env" <<EOF
NODE_ENV=test
CLAWQL_ALLOW_TEST_INTERNAL_ORG=1
CLAWQL_SUPABASE_URL=http://127.0.0.1:${AUTH_PORT}
CLAWQL_SUPABASE_SERVICE_ROLE_KEY=${SERVICE_ROLE_KEY}
CLAWQL_STATE_DATABASE_URL=postgresql://clawql_state_app:${STATE_APP_PW}@127.0.0.1:${PG_PORT}/clawql_state
CLAWQL_STATE_SYSTEM_DATABASE_URL=postgresql://clawql_state_system_login:${STATE_SYSTEM_PW}@127.0.0.1:${PG_PORT}/clawql_state
CLAWQL_TEST_ORG_PASSWORD=${TEST_PASSWORD}
EOF
docker run --rm --network host --env-file "${WORK}/create-org.env" \
  -v "${ROOT}/scripts/ops/create-test-internal-org.mjs:/tmp/create-test-internal-org.mjs:ro" \
  "${CONSOLE_IMAGE}" node /tmp/create-test-internal-org.mjs \
  --org-id "${TEST_ORG_ID}" --org-name "Kind test org" --email "${TEST_EMAIL}"

log "Sign in, answer a chat, and invite a second person"
forward "${FX}" edge 443
MANAGED_KIND_CONSOLE_ORIGIN="${CONSOLE_ORIGIN}" \
  MANAGED_KIND_EDGE_PORT="${FORWARD_PORT}" \
  MANAGED_KIND_CA_FILE="${WORK}/ca.crt" \
  MANAGED_KIND_EMAIL="${TEST_EMAIL}" \
  MANAGED_KIND_PASSWORD="${TEST_PASSWORD}" \
  MANAGED_KIND_ORG_ID="${TEST_ORG_ID}" \
  MANAGED_KIND_MODEL_KEY="$(secret sk-journey-)" \
  MANAGED_KIND_AUTH_HOST="${AUTH_HOST}" \
  MANAGED_KIND_ANON_KEY="${ANON_KEY}" \
  MANAGED_KIND_MEMBER_PASSWORD="$(secret)" \
  MANAGED_KIND_RESULTS="${ARTIFACTS}/results.json" \
  node "${FILES}/signin-chat.mjs"

# ---------------------------------------------------------------------------
# Copy the live console Deployment, remove one setting, and require the copy to
# refuse. The copy has its own labels, so the console's Service ignores it. A
# refusing console logs the reason and answers 500 to every request, so its
# startup probe fails and it never becomes ready.
log "The console refuses to start without each required hosted setting"
kubectl -n "${NS}" get deploy "${CONSOLE_DEPLOY}" -o json >"${WORK}/console.json"
expect_refusal() {
  local setting="$1" name pod_logs ready
  name="refuse-$(tr '[:upper:]_' '[:lower:]-' <<<"${setting#CLAWQL_}")"
  jq --arg name "${name}" --arg setting "${setting}" '
    del(.status) | .metadata = { name: $name, labels: { app: $name } }
    | .spec.selector.matchLabels = { app: $name }
    | .spec.template.metadata.labels = { app: $name }
    | .spec.template.spec.terminationGracePeriodSeconds = 1
    | .spec.template.spec.containers[0].env |= map(select(.name != $setting))
  ' "${WORK}/console.json" | kubectl -n "${NS}" apply -f - >/dev/null
  for _ in $(seq 1 60); do
    pod_logs="$(kubectl -n "${NS}" logs -l "app=${name}" --tail=200 2>/dev/null || true)"
    grep -q "${setting}.*Refusing to start" <<<"${pod_logs}" && break
    sleep 2
  done
  grep -q "${setting}.*Refusing to start" <<<"${pod_logs}" \
    || fail "the console did not refuse to start without ${setting}: ${pod_logs}"
  # Longer than one readiness period, so a server that logged the error and then
  # carried on serving would be caught.
  for _ in $(seq 1 10); do
    ready="$(kubectl -n "${NS}" get deploy "${name}" -o jsonpath='{.status.readyReplicas}')"
    [[ -z "${ready}" || "${ready}" == 0 ]] || fail "the console became ready without ${setting}"
    sleep 2
  done
  echo "OK: no ${setting}: $(grep -o "${setting}.*Refusing to start" <<<"${pod_logs}" | head -1 | cut -c1-160)"
  kubectl -n "${NS}" delete deploy "${name}" --wait=false >/dev/null
}
expect_refusal CLAWQL_RATE_LIMIT_HMAC_SECRET
expect_refusal CLAWQL_SUPABASE_SERVICE_ROLE_KEY
expect_refusal CLAWQL_CONSOLE_ORIGIN
expect_refusal CLAWQL_PASSKEY_RP_ID
kubectl -n "${NS}" rollout status "deployment/${CONSOLE_DEPLOY}" --timeout=30s
