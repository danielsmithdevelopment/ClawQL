# Helm chart (`manifests/charts/clawql-mcp`)

The repository ships a **Helm 3** chart that deploys the same workload as Kustomize (**`clawql-mcp-http`**): Streamable HTTP MCP (and optional gRPC) behind a Kubernetes **Service**. The chart can also deploy a UI workload and expose it through a host-based Ingress.

**Optional Falco alerting:** a separate chart **[`manifests/charts/clawql-falco`](../../manifests/charts/clawql-falco)** ships **`PrometheusRule`** resources (**`ClawQLFalco*`** names) for upstream **`falcosecurity/falco`** metrics; install Falco first, then the rules chart — see **[`manifests/charts/clawql-falco/README.md`](../../manifests/charts/clawql-falco/README.md)** ([#209](https://github.com/danielsmithdevelopment/ClawQL/issues/209)).

Use this when you prefer **`helm install` / `helm upgrade`** over **`kubectl apply -k`** (see also [`deploy-k8s.md`](deploy-k8s.md) for Kustomize).

## Umbrella chart: full IDP profile (`manifests/charts/clawql-idp`)

For a **single install** that wraps **`clawql-mcp`** with the document pipeline, collaboration (Nextcloud / Coneshare), optional Docling, observability hooks, and related values presets, use the umbrella chart:

```bash
helm upgrade --install clawql-idp ./manifests/charts/clawql-idp \
  --namespace clawql \
  --create-namespace \
  -f manifests/charts/clawql-idp/values-idp-full.yaml
```

**Operator guide:** [`clawql-idp-helm.md`](clawql-idp-helm.md) · **Chart README:** [`manifests/charts/clawql-idp/README.md`](../../manifests/charts/clawql-idp/README.md) · **Observability import:** [`observability/README.md`](../observability/README.md)

The umbrella chart is the recommended path for **full-stack IDP** labs and production overlays; **`manifests/charts/clawql-mcp`** remains the base chart for minimal or custom compositions.

**Feature tiers** (Core vs default-on opt-out vs opt-in): **[`docs/readme/configuration.md` § Feature tiers](../readme/configuration.md#feature-tiers-architecture-diagram)**. **ClawQL Core** (`search`, `execute`, `audit`, `cache`) has **no** chart toggles. Keys **`enableMemory`** and **`enableDocuments`** inject **`CLAWQL_ENABLE_MEMORY=0`** or **`CLAWQL_ENABLE_DOCUMENTS=0`** when **`false`**. **`enableSandbox`** (default **`false`**) injects **`CLAWQL_ENABLE_SANDBOX=1`** when **`true`** (MCP **`sandbox_exec`**); configure bridge URL + token and/or **`CLAWQL_SANDBOX_BACKEND`** via **`extraEnv`** / Secret.

## Obsidian memory storage vs HashiCorp Vault (`vault` values)

The chart key **`vault`** (and **`vault.hostPath`**) mounts **Obsidian** Markdown for **`memory_ingest`** / **`memory_recall`** at **`obsidianVaultPath`** (default **`/vault`**). It is **not** [HashiCorp Vault](https://www.vaultproject.io/) and does not install a secrets manager.

## HashiCorp Vault is bundled (mandatory dependency)

`manifests/charts/clawql-mcp/Chart.yaml` always includes the official **`hashicorp/vault`** chart (alias **`hashicorpvault`**). There is **no** Helm dependency **`condition`** to skip it under defense-in-depth. Setting **`hashicorpvault.enabled: false`** in values is **unsupported** — render fails (**`templates/zzz-defense-in-depth-secrets-policies.yaml`**).

For **cluster secrets** (tokens for Slack, Onyx, GitHub, cloud APIs, and so on), use the same paths ClawQL already supports: Kubernetes **`Secret`** objects referenced from **`envFromSecret`** or **`extraEnv`**, optionally populated by **External Secrets Operator**, **Vault Agent Injector**, **Secrets Store CSI**, or GitOps-sealed patterns. A future chart **major** version may rename **`vault`** to avoid operator confusion — tracked in [#161](https://github.com/danielsmithdevelopment/ClawQL/issues/161).

### Recommended pattern: HashiCorp Vault -> Kubernetes Secret -> Deployment env

For production, use **HashiCorp Vault** as source-of-truth and sync selected keys into namespaced Kubernetes Secrets. Then reference those Secrets from this chart with **`envFromSecret`** / **`envFromSecrets`**.

**Default (7.0.x+):** **`envFromSecret: clawql-provider-env`** — see **[vault-provider-secrets.md](vault-provider-secrets.md)** ([#241](https://github.com/danielsmithdevelopment/ClawQL/issues/241)) for the full provider KV catalog and Helm **`secretSourcing.externalSecrets`** option.

### Recommended auth method

Use **Vault Kubernetes auth** (ServiceAccount JWT) for in-cluster secret sync controllers. It is the best default for this stack because it avoids long-lived static credentials in-cluster and ties Vault access to Kubernetes workload identity.

Prefer this order:

1. **Kubernetes auth** (recommended) — External Secrets / Vault Secrets Operator in-cluster
2. **AppRole** — acceptable for non-Kubernetes clients or bootstrap edge cases
3. **Static token** — avoid for normal operations; reserve for temporary break-glass only

The MCP gateway reads org connection secrets from Vault. Chart values **`gatewayVault.kubernetesAuth`** default on: the pod uses its ServiceAccount JWT (`VAULT_KUBERNETES_ROLE`, default `clawql-gateway`) and does not need a static `VAULT_TOKEN`. Bind that role to the gateway ServiceAccount and grant read/write on `secret/data/clawql/orgs/+/connection-secrets`. Local and throwaway runs may still set `VAULT_TOKEN` when no Kubernetes role is configured.

Hardening notes from the defense-in-depth baseline:

- Bind Vault policies to a dedicated sync-controller ServiceAccount with least privilege (`read` only on required KV paths).
- Keep short TTL / frequent renewal for Vault-issued credentials and define revocation runbooks.
- When Istio is enabled, apply `AuthorizationPolicy` so only expected ServiceAccounts can reach the Vault Service.

Typical flow:

1. Store provider keys in Vault KV (for example `secret/data/clawql/providers`).
2. Use a sync controller (External Secrets Operator or Vault Secrets Operator) to materialize a Kubernetes Secret in the release namespace.
3. Point Helm values at that Secret:
   - `envFromSecret: clawql-provider-env`, or
   - `envFromSecrets: ["clawql-provider-env", "clawql-onyx-env"]`

This keeps provider API keys out of `.env` files and avoids ad hoc "script -> kubectl create secret" drift.

### `.env` posture (explicit)

Do **not** manage production provider secrets via repo-local `.env` files plus one-off scripts. This chart defaults to **Vault-backed secret sourcing** via:

- bundled HashiCorp Vault dependency (`hashicorpvault.*`)
- `envFromSecret` / `envFromSecrets` references to synced Kubernetes Secrets
- `secretSourcing.requireVaultBackedSecrets: true` (default), which fails render when no Secret refs are set

Current UX: the bundled ClawQL dashboard (`dashboard.*` values) can read/write Vault keys from a form UI and trigger a rollout restart of `clawql-mcp-http` so updated secrets are picked up consistently.

## Prerequisites

- Kubernetes 1.24+ (typical for `networking.k8s.io/v1` Ingress)
- [Helm 3](https://helm.sh/)
- **External Secrets Operator** (recommended for Vault → **`Secret`** sync): **[`external-secrets-operator-install.md`](external-secrets-operator-install.md)** (`external-secrets` chart **2.4.1** pinned there).
- **[Kyverno](https://kyverno.io/)** installed in the cluster (CRDs + controller) if you use the chart default **`kyverno.imageSignaturePolicy.enabled: true`** — otherwise **`helm install`** applies a **`ClusterPolicy`** the API server cannot store until Kyverno is present. Clusters without Kyverno: **`--set kyverno.imageSignaturePolicy.enabled=false`**. Context: **[`docs/security/golden-image-pipeline.md`](../security/golden-image-pipeline.md)** and **[`docs/security/image-signature-enforcement.md`](../security/image-signature-enforcement.md)**.
- An image your cluster can pull (default: **`ghcr.io/danielsmithdevelopment/clawql-mcp`**, multi-arch **amd64** / **arm64** when published from CI)

Private GHCR: create a pull secret and set **`imagePullSecrets`** (see [values](../../manifests/charts/clawql-mcp/values.yaml)).

### Kyverno image signatures (default on)

The chart **renders a `ClusterPolicy`** (**`verifyImages`**, Cosign keyless) for default **`ghcr.io/.../clawql-mcp*`**, **`clawql-panguard-mcp-bridge*`**, **`clawql-website*`**, and **`clawql-dashboard*`** when **`kyverno.imageSignaturePolicy.enabled`** is **`true`** (the **default** in [`values.yaml`](../../manifests/charts/clawql-mcp/values.yaml)). Install **Kyverno** before upgrading ClawQL, or opt out:

```bash
helm upgrade --install clawql ./manifests/charts/clawql-mcp -n clawql --create-namespace \
 --set kyverno.imageSignaturePolicy.enabled=false
```

Forks and custom registries: override **`kyverno.imageSignaturePolicy.imageReferences`** and **`kyverno.imageSignaturePolicy.cosign`** regexes in values or an overlay. **`make local-k8s-up`** installs Kyverno for Docker Desktop. **CI → admission story:** **[`docs/security/golden-image-pipeline.md`](../security/golden-image-pipeline.md)**; policy fields and caveats: **[`docs/security/image-signature-enforcement.md`](../security/image-signature-enforcement.md)**.

### Kyverno RuntimeClass + MCP pod Kata (opt-in, issue [#274](https://github.com/danielsmithdevelopment/ClawQL/issues/274))

For **VM-level containment** of MCP / sandbox namespaces, use:

- **`security.kata.*`** — sets **`spec.runtimeClassName`** on the chart’s MCP **`Deployment`** when enabled.
- **`kyverno.runtimeClassPolicy.*`** — optional **`ClusterPolicy`** that requires a specific **`runtimeClassName`** per namespace list (separate **Kata** vs **gVisor** tiers).

Both default **off**. Enabling them without installing matching [**`RuntimeClass`**](https://kubernetes.io/docs/concepts/containers/runtime-class/) objects (and Kata/gVisor runtimes on nodes) will **break scheduling or admission**. Tradeoffs, namespace layout, and examples: **[`docs/security/runtime-class-containment.md`](../security/runtime-class-containment.md)**.

### Istio egress gateway + ServiceEntry allowlist ([#275](https://github.com/danielsmithdevelopment/ClawQL/issues/275))

When Istio is on the cluster ([#155](https://github.com/danielsmithdevelopment/ClawQL/issues/155)), you can force **HTTPS provider** traffic through **`istio-egressgateway`** and lock destinations with **`ServiceEntry`** resources aligned to the APIs you enable (GraphQL/OpenAPI/Discovery hosts — same idea as **`.env.example`** / bundled vendors).

**Helm chart (`manifests/charts/clawql-mcp`):**

- **`istio.egressAllowlist.enabled: true`** — renders the same allowlist **ServiceEntry** objects into the **release namespace**.
- **`istio.egressAllowlist.throughEgressGateway: true`** (default when enabled) — also renders **Gateway** + **VirtualService** objects (TLS passthrough) in **`istio.egressAllowlist.egressGatewayNamespace`** (default **`istio-system`**). Install **`istio/gateway`** as **`istio-egressgateway`** with selector **`istio: egressgateway`** first (see **`docker/istio/docker-desktop/istio-clawql-egress-gateway-values-*.yaml`**).
- **`istio.egressAllowlist.throughEgressGateway: false`** — **ServiceEntry** only (good **REGISTRY_ONLY** baseline with **ambient** mesh when you are not routing via a gateway).

```bash
helm upgrade --install clawql ./manifests/charts/clawql-mcp -n clawql --create-namespace \
 --set istio.egressAllowlist.enabled=true \
 --set istio.egressAllowlist.throughEgressGateway=true
```

**Raw manifests (`docker/istio/docker-desktop/`):**

- **`clawql-mcp-egress-allowlist.yaml`** — **ServiceEntry** + **Gateway** + **VirtualService** chain (TLS passthrough).
- **`clawql-mcp-egress-serviceentries-only.yaml`** — **ServiceEntry** only (pair with **`meshConfig.outboundTrafficPolicy.mode=REGISTRY_ONLY`**).
- **`istio-clawql-egress-gateway-values-sidecar.yaml`** / **`istio-clawql-egress-gateway-values-ambient.yaml`** — **`istio/gateway`** values for **`istio-egressgateway`** by dataplane mode.

**Local install:** **`CLAWQL_ISTIO_INSTALL_EGRESS_ALLOWLIST=1`** with **`scripts/kubernetes/install-istio-docker-desktop.sh`** installs **`istio-egressgateway`** using values that match **`CLAWQL_LOCAL_K8S_ISTIO_MODE`** (**sidecar** or **ambient**) and applies **`clawql-mcp-egress-allowlist.yaml`**. Use **`CLAWQL_ISTIO_EGRESS_ALLOWLIST_MODE=serviceentries`** to apply **`clawql-mcp-egress-serviceentries-only.yaml`** instead (no egress gateway Helm release).

**Optional hardening:** configure **istiod** with **`meshConfig.outboundTrafficPolicy.mode=REGISTRY_ONLY`** so workloads cannot reach arbitrary external hosts—only those registered via **ServiceEntry** (then gaps fail closed instead of open).

**Quarterly STRIDE + ServiceEntry review** (control narrative: **[`docs/security/clawql-security-defense-in-depth.md`](../security/clawql-security-defense-in-depth.md)**):

- Diff **ServiceEntry** / **Gateway** `hosts` against the **merged provider set** you run (Helm **`provider`** / **`CLAWQL_BUNDLED_PROVIDERS`** / GraphQL sources).
- Remove unused FQDNs; add entries **before** enabling a new integration in production.
- Reconcile with **Kiali** / mesh telemetry for unexpected egress.
- Record the review with your STRIDE artifact (same cadence as the defense-in-depth doc).

**Mesh operator guide:** **[`docs/deployment/docker-desktop-istio-observability.md`](docker-desktop-istio-observability.md)** (Istio install context); **`docker/README.md`** lists **`CLAWQL_ISTIO_INSTALL_EGRESS_ALLOWLIST`** and **`CLAWQL_ISTIO_EGRESS_ALLOWLIST_MODE`**.

## Install from a repo clone

From the **repository root**:

```bash
helm upgrade --install clawql ./manifests/charts/clawql-mcp \
 --namespace clawql \
 --create-namespace \
 --set envFromSecret=clawql-provider-env \
 --wait
```

Defaults use **`fullnameOverride: clawql-mcp-http`** so resource names match the Kustomize docs (**`kubectl -n clawql get deploy clawql-mcp-http`**).

**Default posture:** **`secretSourcing.requireVaultBackedSecrets`** is **`true`** in **`values.yaml`**. Set **`false`** only in lab overlays that accept non-Vault env sourcing (not recommended for production). When **`true`**, Helm must receive **`envFromSecret`** / **`envFromSecrets`** referencing _existing_ Kubernetes Secrets (normally synced from Vault — see **`external-secrets-operator-install.md`**).

### Examples

**ClusterIP** (in-cluster only, no cloud LoadBalancer cost):

```bash
helm upgrade --install clawql ./manifests/charts/clawql-mcp -n clawql --create-namespace \
 --set service.type=ClusterIP \
 --set service.http.port=8080 \
 --set envFromSecret=clawql-provider-env
```

**Enable gRPC** (port **50051** on the Service; HTTP unchanged):

```bash
helm upgrade --install clawql ./manifests/charts/clawql-mcp -n clawql --create-namespace \
 --set enableGrpc=true \
 --set envFromSecret=clawql-provider-env
```

**Image tag** (pin a digest or release tag):

```bash
helm upgrade --install clawql ./manifests/charts/clawql-mcp -n clawql --create-namespace \
 --set image.tag=sha-abc1234 \
 --set envFromSecret=clawql-provider-env
```

**Tokens via existing Secret** (keys become env vars in the pod):

```bash
kubectl -n clawql create secret generic clawql-provider-env --from-literal=CLAWQL_GITHUB_TOKEN='set-from-vault-sync'
helm upgrade --install clawql ./manifests/charts/clawql-mcp -n clawql \
 --set envFromSecret=clawql-provider-env
```

**HashiCorp Vault-backed tokens via ExternalSecret** (recommended): install **[External Secrets Operator](external-secrets-operator-install.md)** and apply manifests:

```bash
kubectl apply -f docs/deployment/external-secrets-vault-cluster-secret-store.yaml
kubectl apply -f docs/deployment/vault-external-secrets-kubernetes-auth.yaml
```

Verify sync, then upgrade ClawQL:

```bash
kubectl -n clawql get externalsecret clawql-provider-env
kubectl -n clawql get secret clawql-provider-env
kubectl rollout restart deployment/clawql-mcp-http -n clawql || true

helm upgrade --install clawql ./manifests/charts/clawql-mcp -n clawql --create-namespace \
 --set envFromSecret=clawql-provider-env \
 --wait
```

Full Kubernetes-auth manifests live in-repo as **`external-secrets-vault-cluster-secret-store.yaml`** + **`vault-external-secrets-kubernetes-auth.yaml`** (wired to **`ClusterSecretStore clawql-vault-kv`**).

Istio `AuthorizationPolicy` example (allow Vault access only from secret-sync + ClawQL service accounts):

```bash
kubectl apply -f docs/deployment/vault-istio-authorizationpolicy.yaml
```

Adjust principal names in that manifest to match your ServiceAccount names and namespace. If your ClawQL deployment runs as the namespace default ServiceAccount, replace `.../sa/clawql-mcp-http` with `.../sa/default`.

Ambient + waypoint-oriented variant (`targetRefs` on Vault Service):

```bash
kubectl apply -f docs/deployment/vault-istio-authorizationpolicy-ambient-waypoint.yaml
```

Use this variant when running ambient policy attachment patterns and prefer binding policy to the Vault `Service` object instead of workload labels.

### Verify policy enforcement

Confirm policy objects exist:

```bash
kubectl -n clawql get authorizationpolicy | rg vault
kubectl -n clawql describe authorizationpolicy vault-allow-clawql-and-secret-sync
```

Confirm only approved principals are listed:

```bash
kubectl -n clawql get authorizationpolicy vault-allow-clawql-and-secret-sync -o yaml | rg "principals|external-secrets|clawql-mcp-http"
```

If using ambient `targetRefs`, verify service attachment:

```bash
kubectl -n clawql get authorizationpolicy vault-allow-clawql-and-secret-sync-ambient -o yaml | rg "targetRefs|clawql-hashicorpvault"
```

Mesh-level sanity check (if `istioctl` is available):

```bash
istioctl x describe pod -n clawql deploy/clawql-mcp-http
```

Expected outcome:

- `cluster.local/ns/external-secrets/sa/external-secrets` (ESO) and optionally `cluster.local/ns/clawql/sa/clawql-mcp-http` can reach Vault — adjust principals to match your mesh identity strings.
- Other service accounts in the namespace receive denied traffic to Vault (HTTP 403 / RBAC deny in mesh logs).

One-shot check (after policies are applied):

```bash
make verify-vault-policy
```

Optional: `CLAWQL_VAULT_POLICY_NS=my-ns make verify-vault-policy`

**Optional OpenClaw gateway** (containerized [`openclaw`](https://docs.openclaw.ai/install/kubernetes) workload — not the npm CLI): set **`openclaw.enabled=true`**, provide **`openclaw.gatewayToken`** (unless **`openclaw.existingSecret`** names a Secret that already has **`OPENCLAW_GATEWAY_TOKEN`**), and optionally provider keys under **`openclaw.*ApiKey`**. Default image is **`ghcr.io/danielsmithdevelopment/openclaw-vendor:slim`** (daily mirror + Trivy gate + Cosign in **[`.github/workflows/container-mirror.yml`](../../.github/workflows/container-mirror.yml)**); use **`openclaw.image.repository=ghcr.io/openclaw/openclaw`** if you prefer upstream before the mirror exists. Loopback bind in-pod, **`ClusterIP`** Service on **18789**. Access with **`kubectl port-forward svc/<fullname>-openclaw 18789:18789`** (see post-install **`NOTES`**).

When **`openclaw.clawqlMcp.enabled`** is **`true`** (default), the chart renders **`mcp.servers.clawql`** in **`openclaw.json`** pointing at in-cluster Streamable HTTP MCP (`http://<mcp-service>.<ns>.svc.cluster.local:<port>/mcp`; uses **`mcpProxy`** Service when **`mcpProxy.enabled`**). Override with **`openclaw.clawqlMcp.url`**. For JWT-gated MCP, set **`openclaw.clawqlMcp.bearerToken`** or **`openclaw.clawqlMcp.bearerTokenSecret`** (injected as **`CLAWQL_MCP_BEARER_TOKEN`** for OpenClaw header interpolation).

```bash
helm upgrade --install clawql ./manifests/charts/clawql-mcp -n clawql --create-namespace \
  --set openclaw.enabled=true \
  --set-string openclaw.gatewayToken="$(openssl rand -hex 24)"
```

Docker Desktop **`make local-k8s-up`** opt-in: **`CLAWQL_ENABLE_OPENCLAW=1`** and **`OPENCLAW_GATEWAY_TOKEN=...`** (see **`scripts/kubernetes/local-k8s-docker-desktop.sh`**).

**Dashboard Agent Chat → OpenClaw:** when **`openclaw.chatBridge.enabled`** (default **`true`**) and **`dashboard.openclawChatUrl`** is empty, the chart injects **`CLAWQL_DASHBOARD_OPENCLAW_CHAT_URL`** pointing at the in-pod chat-bridge sidecar (`POST /v1/chat` and **`/v1/chat/stream`** on port **8787**). The bridge runs **`openclaw agent`** per request and enriches responses from session tool audit ([`openclaw-chat-enrich.mjs`](../../apps/dashboard/scripts/openclaw-chat-enrich.mjs); chart copy under **`manifests/charts/clawql-mcp/files/`**). **`dashboard.chatStream`** (default **`true`**) sets **`CLAWQL_DASHBOARD_CHAT_STREAM=1`** for SSE in the UI. Full reference: **[`docs/dashboard/agent-chat.md`](../dashboard/agent-chat.md)**. Disable bridge with **`openclaw.chatBridge.enabled=false`** or override **`dashboard.openclawChatUrl`**.

**Dashboard chat history on the Obsidian vault:** when **`dashboard.enabled=true`**, the Deployment sets **`CLAWQL_OBSIDIAN_VAULT_PATH`** (same as MCP **`obsidianVaultPath`**, default **`/vault`**) and mounts the **obsidian-vault** volume (PVC, **`vault.hostPath`**, or **`emptyDir`** — same precedence as the MCP pod). Agent Chat threads persist under **`Dashboard/chats/`** (`index.json`, per-thread **`meta.json`**, **`messages.jsonl`**, **`activity.jsonl`**); API logs append to **`Dashboard/logs/agent-chat.jsonl`**. Local dev default without env: **`~/.ClawQL`**. See **[`docs/dashboard/agent-chat.md`](../dashboard/agent-chat.md)**, **[`dashboard/README.md`](../../apps/dashboard/README.md)**, and **[memory-obsidian.md](../memory/memory-obsidian.md)** § Dashboard data.

**Optional Goose agent pool** ([`block/goose`](https://github.com/block/goose)): **`goose.enabled=true`**, set **`goose.replicaCount`** (start at **0**, scale on demand), provider keys via **`goose.*ApiKey`** or **`goose.existingSecret`**. Injects **`CLAWQL_MCP_URL`** when **`goose.clawqlMcp.enabled`**. Stateful PVC at **`goose.persistence.mountPath`** (default **`/opt/clawql/goose`**). Idle **`sleep infinity`** until AgentRuntime task API ships.

**Hermes (NL ops, planned):** **`hermes.enabled`** defaults **false** (not shipped). When enabled later, it sets **`CLAWQL_DASHBOARD_HERMES_OPS=1`** on the dashboard Deployment (reserved for **`@hermes`** routing — see deployment ops guide). No separate container.

```bash
helm upgrade --install clawql ./manifests/charts/clawql-mcp -n clawql --create-namespace \
  --set openclaw.enabled=true \
  --set dashboard.enabled=true \
  --set-string openclaw.gatewayToken="$(openssl rand -hex 24)"
```

**Persistent Obsidian memory** (`memory_ingest` / `memory_recall` survive pod restarts; PVC at **`/vault`**, not secrets manager):

```bash
helm upgrade --install clawql ./manifests/charts/clawql-mcp -n clawql --create-namespace \
 --set persistence.enabled=true \
 --set persistence.size=20Gi
```

**Durable Ouroboros lineage with in-cluster Postgres (single-tenant self-hosted only):**

```bash
helm upgrade --install clawql ./manifests/charts/clawql-mcp -n clawql --create-namespace \
 --set enableOuroboros=true \
 --set ouroborosPostgres.enabled=true \
 --set ouroborosPostgres.auth.password='replace-me'
```

(`enableOuroboros` defaults to **`false`** as of 8.0. **Hosted multi-tenant mode** with **`CLAWQL_MANAGED_MULTI_TENANT=1`** **MUST NOT** enable Ouroboros or set **`ouroborosDatabaseUrlExistingSecret`**, **`ouroborosDatabaseUrl`**, or **`ouroborosPostgres.enabled=true`** — hosted console and gateway servers refuse to start with Ouroboros configured until multi-tenant **`org_id`** isolation lands for **`clawql_ouroboros_events`**.)
**Disable document pipeline + backing stores** (if you want a minimal ClawQL-only install):

```bash
helm upgrade --install clawql ./manifests/charts/clawql-mcp -n clawql --create-namespace \
 --set documentPipeline.enabled=false \
 --set stores.postgres.enabled=false \
 --set stores.dragonfly.enabled=false
```

**Enable in-cluster Flink for Onyx sync** (internal service, no public ingress by default):

```bash
kubectl -n clawql create secret generic onyx-connector-env \
 --from-literal=ONYX_API_TOKEN='replace-me'

helm upgrade --install clawql ./manifests/charts/clawql-mcp -n clawql --create-namespace \
 --set flink.enabled=true \
 --set flink.connectorSecret=onyx-connector-env
```

**Enable in-cluster NATS JetStream event backbone** (Ouroboros + agent + edge sync):

```bash
helm upgrade --install clawql ./manifests/charts/clawql-mcp -n clawql --create-namespace \
 --set nats.enabled=true \
 --set nats.persistence.enabled=true \
 --set nats.persistence.size=20Gi
```

## NATS JetStream deep dive

The chart-level NATS integration is intentionally conservative: one in-cluster NATS server with JetStream enabled, optional persistence, and automatic env injection into `clawql-mcp-http`.

### What Helm deploys

With `nats.enabled=true`, templates render:

- `ConfigMap/<release>-nats-config` with `nats-server.conf`
- `Service/<release>-nats` exposing client (`4222`), cluster (`6222`), monitor (`8222`)
- `Deployment/<release>-nats` (single replica)
- Optional `PersistentVolumeClaim/<release>-nats-data` when `nats.persistence.enabled=true`

### App wiring behavior

`clawql-mcp-http` receives:

- `CLAWQL_NATS_URL` from:
- `nats.url` if provided (external cluster), otherwise
- in-cluster DNS (`nats://<release>-nats:<clientPort>`) when enabled
- `CLAWQL_NATS_JETSTREAM=1` when `nats.jetStream.enabled=true`
- `CLAWQL_NATS_ENABLE_PUBLISH=1` when `nats.appIntegration.publish=true` ([#254](https://github.com/danielsmithdevelopment/ClawQL/issues/254))
- Embedded consumer env on MCP only when `nats.appIntegration.embeddedConsumer=true` and `nats.worker.enabled=false`

Optional **KEDA-scaled NATS worker** ([#257](https://github.com/danielsmithdevelopment/ClawQL/issues/257)): set `nats.worker.enabled=true` and `nats.keda.enabled=true` (requires KEDA in cluster). See **[nats-keda-worker.md](nats-keda-worker.md)**.

This means you can switch between in-cluster and external NATS by value changes alone, without editing deployment templates.

### Recommended rollout profiles

**Local/smoke profile:**

```bash
helm upgrade --install clawql ./manifests/charts/clawql-mcp -n clawql --create-namespace \
 --set nats.enabled=true
```

**Durable baseline profile:**

```bash
helm upgrade --install clawql ./manifests/charts/clawql-mcp -n clawql --create-namespace \
 --set nats.enabled=true \
 --set nats.persistence.enabled=true \
 --set nats.persistence.size=50Gi \
 --set nats.jetStream.maxMemoryStore=512Mi \
 --set nats.jetStream.maxFileStore=40Gi
```

**External managed NATS profile:**

```bash
helm upgrade --install clawql ./manifests/charts/clawql-mcp -n clawql --create-namespace \
 --set nats.enabled=false \
 --set-string nats.url='nats://nats.shared.svc.cluster.local:4222'
```

### Operational guardrails

- Keep `nats.service.type=ClusterIP` for internal-only traffic.
- Treat `nats.persistence.enabled=false` as ephemeral mode only.
- Set `nats.jetStream.maxFileStore` lower than PVC size (leave filesystem headroom).
- Restrict monitor port (`8222`) to trusted internal networks.
- Document stream retention/consumer ack policy in the app layer so storage growth is predictable.

### Subject naming (deck-aligned)

Issue [#127](https://github.com/danielsmithdevelopment/ClawQL/issues/127) tracks Helm + docs for this convention.

Helm deploys **only** the NATS server. **JetStream streams and consumers** are created by workers (Ouroboros, agents, edge jobs), not by chart templates — standardize **subject roots** early:

| Root                | Use                                                                                                                            |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `clawql.workflow.>` | Ouroboros phases, workflow checkpoints, structured loops ([#110](https://github.com/danielsmithdevelopment/ClawQL/issues/110)) |
| `clawql.agent.>`    | Agent coordination, LangGraph-related handoff ([ClawQL-Agent](https://github.com/danielsmithdevelopment/ClawQL-Agent))         |
| `clawql.document.>` | Document pipeline hops (Nextcloud → Tika → Gotenberg → Stirling → Paperless → Onyx → Coneshare), provenance                    |
| `clawql.edge.>`     | Edge worker join/leave/status ([#129](https://github.com/danielsmithdevelopment/ClawQL/issues/129))                            |

Defaults live in chart **`values.yaml`** as **`nats.subjectConvention`** (`workflow` / `agent` / `document` / `edge` keys) for operators and downstream charts.

**Related in-repo tracks:** Cuckoo/Merkle and audit publications ([#114](https://github.com/danielsmithdevelopment/ClawQL/issues/114), [#115](https://github.com/danielsmithdevelopment/ClawQL/issues/115), [#89](https://github.com/danielsmithdevelopment/ClawQL/issues/89)); full-stack service map ([#113](https://github.com/danielsmithdevelopment/ClawQL/issues/113)).

**Retention / consumers:** choose per stream — for example **limits** retention with **`max_age`** for workflow telemetry vs **interest** for task queues. Set **ACK** policies explicitly on pull consumers so replay behavior matches compliance expectations. Configure streams in application init or GitOps — not in the NATS `ConfigMap` here.

**Prometheus / Grafana:** the broker monitor port exposes **JSON** (`/healthz`, `/jsz`, `/varz`), not OpenMetrics. Use **[NATS Prometheus exporter](https://github.com/nats-io/prometheus-nats-exporter)** sidecar or HTTP probes for uptime; wire dashboards separately from ClawQL’s **`GET /metrics`** ([#210](https://github.com/danielsmithdevelopment/ClawQL/issues/210)).

**Out of scope for v1:** multi-cluster NATS federation (deck “FUTURE”) — track when single-cluster JetStream is stable.

### Validate before/after deploy

Template check:

```bash
helm template test manifests/charts/clawql-mcp -n clawql --set nats.enabled=true | rg "nats|jetstream"
```

Post-deploy checks:

```bash
kubectl -n clawql get deploy,svc,pvc | rg nats
kubectl -n clawql logs deploy/clawql-mcp-http-nats
kubectl -n clawql port-forward svc/clawql-mcp-http-nats 8222:8222
curl -s http://127.0.0.1:8222/healthz
curl -s http://127.0.0.1:8222/jsz | head -c 800
kubectl -n clawql get deploy clawql-mcp-http -o yaml | rg "CLAWQL_NATS_URL|CLAWQL_NATS_JETSTREAM" -n
```

**Ingress** (optional): set **`ingress.enabled=true`** and edit **`ingress.hosts`** / **`ingress.tls`** in a small values file; backend targets the HTTP **`service.http.port`**.

**Docs UI + Ingress** (optional): set **`ui.enabled=true`** and **`ui.ingress.enabled=true`** to deploy the docs UI (`website`) Deployment/Service and route a host (default: **`docs.localhost`**) to it.

**Dashboard + Ingress** (optional): set **`dashboard.enabled=true`** and **`dashboard.ingress.enabled=true`** to deploy the Vault-first dashboard Deployment/Service and route a host (default: **`clawql.localhost`**) to it.

**Hosted console (production):** use **[`values-managed-production.yaml`](../../manifests/charts/clawql-mcp/values-managed-production.yaml)** with **`dashboard.managed.enabled=true`**. The chart then sets `CLAWQL_CONSOLE_SURFACE=managed`, `CLAWQL_MANAGED_MULTI_TENANT=1`, `CLAWQL_HOSTED_BILLING=1`, `CLAWQL_HOME`, `CLAWQL_CONSOLE_ORIGIN`, gateway URLs, `CLAWQL_CLIENT_IP_SOURCE`, the Supabase address, `CLAWQL_PASSKEY_RP_ID`, and NATS. The gateway gets `CLAWQL_MANAGED_MULTI_TENANT=1` and the same `CLAWQL_HOME` volume as the console. That volume must be mountable by the console and gateway pods at the same time. Stores stay mode `0600`, so managed render runs both pods with the same `runAsUser`, `runAsGroup`, and `fsGroup`, and refuses to render if they differ. `CLAWQL_STATE_DATABASE_URL` stays optional until T29b; when it is set, `CLAWQL_STATE_SYSTEM_DATABASE_URL` is required on the console and the gateway, both from `secretKeyRef`. NATS must be `tls://` or `wss://` with credentials. Managed render refuses `CLAWQL_NATS_ALLOW_INSECURE` on the gateway, including from chart `extraEnv`, `extraEnvAppend`, `nats.allowInsecure`, or an enabled in-cluster `nats://` listener. The Vault address must not be loopback. In managed mode the gateway gets that same Vault address and a Kubernetes login, and render refuses without them. Database URLs, the Supabase anon key, NATS credentials, and later T17 push keys come from `secretKeyRef` only. Render refuses to start the managed profile when `CLAWQL_MANAGED_MULTI_TENANT`, `CLAWQL_CONSOLE_ORIGIN`, or `CLAWQL_PASSKEY_RP_ID` is missing, when `dashboard.home.existingClaim` is empty, and when `dashboard.extraEnv` overrides the locked hosted settings. Production sets **`dashboard.allowSync=false`** and **`dashboard.replicaCount=1`** until T29b and T31. The dashboard pod runs as non-root with a read-only root filesystem, a NetworkPolicy, and **120s** `terminationGracePeriodSeconds` so runner long polls (25s) and Agent Chat streams (120s) can finish. The disruption budget renders only with 2 or more copies, so production leaves it off. With the managed profile and NetworkPolicy on, the chart allows TCP **5432**, NATS **4222**, and the Vault port. Use **`dashboard.networkPolicy.extraEgress`** only to add tighter CIDR rules. Database passwords stay in Secrets, never in values files. Validate with `bash scripts/kubernetes/test-helm-dashboard-templates.sh` (needs `helm` and `kubeconform`). Do not deploy from this overlay in T30a.

### Bundled dashboard quick config

Minimal enablement (generic cluster):

```yaml
dashboard:
  enabled: true
  ingress:
    enabled: true
    className: nginx
    hosts:
      - host: clawql.localhost
        paths:
          - path: /
            pathType: Prefix
```

Common tuning knobs:

```yaml
dashboard:
  image:
    repository: ghcr.io/danielsmithdevelopment/clawql-dashboard
    tag: latest
    pullPolicy: IfNotPresent
  allowSync: true
  k8s:
    namespace: clawql
    secretName: clawql-provider-env
    deploymentName: clawql-mcp-http
  vault:
    namespace: clawql
    pod: clawql-vault-0
    addr: http://127.0.0.1:8200
    mount: secret
    path: clawql/providers
```

Console deploy checklist:

- `dashboard.vault.*` should target your Vault pod/mount/path for the environment data model used by ClawQL.
- `dashboard.k8s.deploymentName` is the rollout target after Vault updates (defaults to `clawql-mcp-http`).
- Set **`VAULT_KUBERNETES_ROLE`** on the console deployment for cluster Vault login. The chart sets it from **`gatewayVault.kubernetesAuth.role`** when Kubernetes auth is enabled. Bind that Vault role to the console pod ServiceAccount, and do not rely on a static `VAULT_TOKEN` in cluster.
- For Docker Desktop, these are already preconfigured in `values-docker-desktop.yaml` with host `clawql.localhost`.

### Rancher / in-cluster OpenClaw (Agent Chat)

For **SUSE Rancher**, **RKE2**, or other Helm-driven clusters, use the checked-in overlay **[`values-rancher.example.yaml`](../../manifests/charts/clawql-mcp/values-rancher.example.yaml)**: **`dashboard.enabled`**, **`dashboard.openclawChatUrl`**, **`dashboard.ingress`** (editable host + TLS stubs), **`imagePullSecrets`** notes, and a commented **`envFromSecret`** line for **`secretSourcing.requireVaultBackedSecrets`**.

Install:

```bash
helm upgrade --install clawql ./manifests/charts/clawql-mcp -n clawql --create-namespace --wait \
  -f manifests/charts/clawql-mcp/values-rancher.example.yaml
```

Point **`openclawChatUrl`** at the workload that exposes **`POST /v1/chat`** (`{ reply }` JSON) and optionally **`POST /v1/chat/stream`** (SSE). See **`docs/openclaw/using-openclaw-with-clawql.md`** and **`docs/dashboard/agent-chat.md`** for OpenClaw, streaming, and the agent JSON contract.

Verify the dashboard pod received the proxy URL:

```bash
kubectl -n clawql get deploy clawql-mcp-http-dashboard -o yaml | rg "CLAWQL_DASHBOARD_OPENCLAW_CHAT_URL" -n
```

### Dashboard incident runbook (quick checks)

Use this when `http://clawql.localhost` is failing, dashboard sync appears stuck, or Vault updates do not land in `clawql-mcp-http`.

1. Dashboard health:

```bash
curl -sS http://clawql.localhost/api/healthz
```

2. Dashboard workload objects:

```bash
kubectl -n clawql get deploy,svc,ingress | rg dashboard
kubectl -n clawql get pods -l app.kubernetes.io/component=dashboard
```

3. Dashboard env wiring (Vault + rollout target):

```bash
kubectl -n clawql get deploy clawql-mcp-http-dashboard -o yaml | rg "CLAWQL_DASHBOARD_(VAULT|K8S|OPENCLAW)_" -n
```

4. Rollout target health:

```bash
kubectl -n clawql get deploy clawql-mcp-http
kubectl -n clawql rollout status deploy/clawql-mcp-http --timeout=180s
```

5. Vault read-back verification:

```bash
kubectl -n clawql exec clawql-vault-0 -- sh -lc 'VAULT_ADDR=http://127.0.0.1:8200 VAULT_TOKEN="${VAULT_DEV_ROOT_TOKEN_ID:-root}" vault kv get -field=ONYX_BASE_URL secret/provider/env'
```

If checks pass but UI is stale, restart dashboard and retry one save:

```bash
kubectl -n clawql rollout restart deploy/clawql-mcp-http-dashboard
kubectl -n clawql rollout status deploy/clawql-mcp-http-dashboard --timeout=180s
```

## Production hardening (default full-stack install)

The chart now enables document pipeline + stores by default, including in-cluster Postgres for Paperless. Before production use:

- Replace the default **`stores.postgres.auth.password`** immediately.
- Prefer **`stores.postgres.auth.existingSecret`** over inline values.
- If you do not need in-cluster stores/pipeline, disable them explicitly (`documentPipeline.enabled=false`, `stores.postgres.enabled=false`, `stores.dragonfly.enabled=false`).

## Access bundled docs locally (Docker Desktop)

When you use the local Helm flow (`make local-k8s-up`), the chart deploys both the `website` docs UI and `dashboard` UI and exposes them through ingress-nginx (or Istio Gateway+VirtualService when enabled).

- Dashboard UI: **`http://clawql.localhost`**
- Docs UI: **`http://docs.localhost`**
- MCP endpoint (local Helm + **`values-docker-desktop.yaml`**): **`http://clawql-mcp.localhost/mcp`** (**Ingress**); for **Service LoadBalancer** URLs use **`kubectl get svc`**; **Compose** / **`npm run start:http`**: **`http://localhost:8080/mcp`**

Quick verify:

```bash
curl -s http://clawql.localhost/api/healthz
curl -s http://docs.localhost/api/health
```

Expected responses include **`{"status":"ok"}`**.

## Optional Istio and observability (Docker Desktop)

**Not part of the Helm chart:** when you set **`CLAWQL_LOCAL_K8S_ISTIO=ambient`** or **`sidecar`** for **`make local-k8s-up`**, a separate script installs **Istio**, optional **ingress gateway** manifests, and **sample addons** in **`istio-system`** (Prometheus, Kiali, Grafana), plus **Helm Grafana Tempo**, optional **Helm Loki**, and ClawQL’s **OpenTelemetry Collector** manifest. Use this for **local mesh mTLS** and a **full observability lab** on one machine.

- **Beginner-oriented guide** (what each tool is, first session, port-forwards, OTLP env for MCP): **[`docker-desktop-istio-observability.md`](docker-desktop-istio-observability.md)**
- **Env toggles and MCP URLs:** [`docker/README.md`](../../docker/README.md)
- **OTLP from `clawql-mcp-http`:** set **`extraEnv`** (see commented example in **`manifests/charts/clawql-mcp/values-docker-desktop.yaml`**) for **`CLAWQL_ENABLE_OTEL_TRACING`** and **`OTEL_EXPORTER_OTLP_ENDPOINT`**.
- **MCP `/metrics` in Istio’s Prometheus:** the chart defaults **`metrics.prometheusScrapeAnnotations.enabled: true`**, which annotates **`svc/clawql-mcp-http`** so **Istio sample addons** (job **`kubernetes-service-endpoints`**) scrape **`GET /metrics`** automatically. Set **`metrics.prometheusScrapeAnnotations.enabled: false`** to opt out. For **Prometheus Operator**, set **`metrics.serviceMonitor.enabled: true`** (requires **`monitoring.coreos.com/v1`** **ServiceMonitor** CRD) — see **[`manifests/charts/clawql-mcp/README.md`](../../manifests/charts/clawql-mcp/README.md)** ([#210](https://github.com/danielsmithdevelopment/ClawQL/issues/210)).

## Values

See **[`manifests/charts/clawql-mcp/values.yaml`](../../manifests/charts/clawql-mcp/values.yaml)**. Common keys:

| Key                                                                               | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `image.repository`, `image.tag`, `image.pullPolicy`                               | Container image                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `service.type`, `service.http.port`                                               | `LoadBalancer` vs `ClusterIP`, front port                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `provider`                                                                        | **`CLAWQL_PROVIDER`** (default **`default`** — npm parity; use **`all-providers`** for full IDP merge; e.g. **`google`**) — for custom id lists, set container env **`CLAWQL_BUNDLED_PROVIDERS`**.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `enableGrpc` / `enableGrpcReflection`                                             | gRPC listener on **50051**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `enableMemory`                                                                    | When **`false`**, sets **`CLAWQL_ENABLE_MEMORY=0`** (hides vault tools). Default **`true`**. See [memory-obsidian.md](../memory/memory-obsidian.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `enableDocuments`                                                                 | When **`false`**, sets **`CLAWQL_ENABLE_DOCUMENTS=0`** (omits **docling**, **tika**, **gotenberg**, **paperless**, **stirling**, **onyx**, **nextcloud**, **coneshare** from **`all-providers`**; hides document MCP tools). Default **`true`** — [mcp-tools.md](../mcp/mcp-tools.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `enablePdfInspector`                                                              | When **`true`**, sets **`CLAWQL_ENABLE_PDF_INSPECTOR=1`** (MCP **`inspect_pdf`** — in-process Firecrawl pdf-inspector; no sidecar). Default **`false`** — [pdf-inspector-onboarding.md](../providers/pdf-inspector-onboarding.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `enableAnydoc`                                                                    | When **`true`**, sets **`CLAWQL_ENABLE_ANYDOC=1`** (MCP **`convert_document`** — in-process Firecrawl anydoc; no sidecar). Default **`false`** — [anydoc-onboarding.md](../providers/anydoc-onboarding.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `enableIdpClassifier` / `enableLangextract` / `enableIdpPipeline`                 | When **`true`**, set **`CLAWQL_ENABLE_IDP_CLASSIFIER=1`**, **`CLAWQL_ENABLE_LANGEXTRACT=1`**, **`CLAWQL_ENABLE_IDP_PIPELINE=1`**. Default **`false`**. Pair with **`documentPipeline.classifier`** / **`documentPipeline.langextract`** for sidecars.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `enableNotify`                                                                    | **`CLAWQL_ENABLE_NOTIFY=1`** — MCP **`notify`** (Slack **`chat.postMessage`**; default **false**; [#77](https://github.com/danielsmithdevelopment/ClawQL/issues/77)); set **`CLAWQL_SLACK_TOKEN`** via **`extraEnv`** / Secret — **[notify-tool.md](../mcp/notify-tool.md)**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `enableHitlLabelStudio`                                                           | **`CLAWQL_ENABLE_HITL_LABEL_STUDIO=1`** — MCP **`hitl_enqueue_label_studio`** + **`POST /hitl/label-studio/webhook`** (default **false**; [#228](https://github.com/danielsmithdevelopment/ClawQL/issues/228)); set **`CLAWQL_LABEL_STUDIO_*`** / **`CLAWQL_HITL_WEBHOOK_TOKEN`** via **`extraEnv`** / Secret — **[hitl-label-studio.md](../mcp/hitl-label-studio.md)** (RBAC matrix + CE two-person pattern: [#249](https://github.com/danielsmithdevelopment/ClawQL/issues/249))                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `enableOnyx` / `onyxBaseUrl`                                                      | **`CLAWQL_ENABLE_ONYX=1`** — MCP **`knowledge_search_onyx`** (default **false**; [#118](https://github.com/danielsmithdevelopment/ClawQL/issues/118)); **`onyxBaseUrl`** sets **`ONYX_BASE_URL`**. Supply **`ONYX_API_TOKEN`** (Bearer) via **`extraEnv`** / Secret — **[onyx-knowledge-tool.md](../mcp/onyx-knowledge-tool.md)**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `enableOuroboros` / `ouroborosDatabaseUrl` / `ouroborosDatabaseUrlExistingSecret` | Opt-in in **single-tenant self-hosted** deployments only (`enableOuroboros` defaults to **`false`** as of 8.0). **Hosted multi-tenant mode (`CLAWQL_MANAGED_MULTI_TENANT=1`) MUST NOT** set **`enableOuroboros: true`**, **`ouroborosDatabaseUrlExistingSecret`**, or **`ouroborosDatabaseUrl`** — hosted console and gateway servers refuse to start with Ouroboros enabled or configured until multi-tenant **`org_id`** isolation lands for **`clawql_ouroboros_events`**. In single-tenant self-hosted production that opts into durable Postgres lineage, set **`ouroborosDatabaseUrlExistingSecret.name`** + **`key`** (injects **`CLAWQL_OUROBOROS_DATABASE_URL`** via **`secretKeyRef`**); plaintext **`ouroborosDatabaseUrl`** is labs-only (**`devAllowWeakSecrets=true`**) — **[mcp-tools.md](../mcp/mcp-tools.md)** ([#142](https://github.com/danielsmithdevelopment/ClawQL/issues/142)). |
| `pendingDatabaseUrl` / `pendingDatabaseUrlExistingSecret`                         | Multi-replica / managed-gateway mandate store. **Production MUST** set **`pendingDatabaseUrlExistingSecret.name`** + **`key`** (**`CLAWQL_PENDING_DATABASE_URL`** via **`secretKeyRef`**). Plaintext **`pendingDatabaseUrl`** is labs-only (**`devAllowWeakSecrets=true`**). In managed mode the gateway uses **`dashboard.managed.pendingDatabaseUrlExistingSecret`**, the console's Secret, and this top-level value must be empty or match it.                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `ouroborosPostgres.*`                                                             | Optional in-cluster Postgres workload for durable Ouroboros events in **single-tenant self-hosted** installs only ([#142](https://github.com/danielsmithdevelopment/ClawQL/issues/142)). **MUST NOT** be enabled in hosted multi-tenant mode (`CLAWQL_MANAGED_MULTI_TENANT=1`), where hosted servers refuse to start if **`CLAWQL_OUROBOROS_DB_*`** is set. When enabled in single-tenant mode, the chart wires **`CLAWQL_OUROBOROS_DB_*`** env vars from Service + Secret into `clawql-mcp` (no credential-in-URL required).                                                                                                                                                                                                                                                                                                                                                                          |
| `documentPipeline.*`                                                              | Full-stack document pipeline workloads (**Docling** / **classifier** / **LangExtract** opt-in via **`documentPipeline.docling`**, **`.classifier`**, **`.langextract`**; **Tika**, **Gotenberg**, **Stirling**, **Paperless**) with in-cluster base URLs injected into ClawQL. Enabled by default; disable explicitly for minimal installs ([#113](https://github.com/danielsmithdevelopment/ClawQL/issues/113)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `enableWorkflow` / `workflow.*`                                                   | **`CLAWQL_ENABLE_WORKFLOW=1`** — Argo Workflows MCP tool + RBAC ([#243](https://github.com/danielsmithdevelopment/ClawQL/issues/243))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `argocd.*`                                                                        | **`CLAWQL_ENABLE_ARGO_CD=1`** — Argo CD Application observe/sync ([#244](https://github.com/danielsmithdevelopment/ClawQL/issues/244))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `stores.*`                                                                        | In-cluster backing stores for full-stack topology (**Postgres**, **Dragonfly** for Celery / queues — RESP via **`redis://`** URLs only; Redis OSS is not deployed). Enabled by default; required when `documentPipeline.paperless.enabled=true`. Tune **`stores.dragonfly.image`** / **`stores.dragonfly.args`**.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `flink.*`                                                                         | Optional in-cluster Apache Flink topology for real-time Onyx connector sync ([#119](https://github.com/danielsmithdevelopment/ClawQL/issues/119)). Deploys JobManager + TaskManagers + internal Service (ClusterIP default). Use `flink.connectorSecret` to scope connector credentials to Flink pods only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `nats.*`                                                                          | Optional in-cluster NATS JetStream deployment for durable event streaming across Ouroboros, agent orchestration, and edge worker sync ([#127](https://github.com/danielsmithdevelopment/ClawQL/issues/127)). Injects `CLAWQL_NATS_URL` into `clawql-mcp` when enabled (or from `nats.url` for external NATS).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `terminationGracePeriodSeconds`                                                   | Time the gateway has to stop (default **30**). See [Stopping the gateway](#stopping-the-gateway)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `extraEnv`                                                                        | Additional container env entries                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `envFromSecret`                                                                   | **`envFrom`** from one existing Secret                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `envFromSecrets`                                                                  | **`envFrom`** from multiple existing Secrets (ordered list; useful for Vault-synced secret sets)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `secretSourcing.requireVaultBackedSecrets`                                        | **`true`** (default). Set **`false`** only in lab overlays. When **`true`**, requires **`envFromSecret`** / **`envFromSecrets`**.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `hashicorpvault`                                                                  | Bundled **`hashicorp/vault`** subchart is **always** installed. **`enabled: false`** is **unsupported** (render fails).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `persistence`                                                                     | PVC for **Obsidian memory** at **`/vault`** instead of **`emptyDir`** — not HashiCorp Vault ([#161](https://github.com/danielsmithdevelopment/ClawQL/issues/161))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `vault.hostPath`                                                                  | Host bind for **Obsidian memory** at **`/vault`** (e.g. Docker Desktop; mutually exclusive with **`persistence`**) — same naming caveat ([#161](https://github.com/danielsmithdevelopment/ClawQL/issues/161))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `ingress`                                                                         | Optional HTTP(S) Ingress                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `ui`                                                                              | Optional docs UI (`website`) Deployment/Service/Ingress (defaults for Docker Desktop use `docs.localhost`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `dashboard`                                                                       | Optional Vault-first dashboard Deployment/Service/Ingress (`clawql-dashboard` image; defaults for Docker Desktop use `clawql.localhost`). Hosted profile: **`dashboard.managed.*`** and **[`values-managed-production.yaml`](../../manifests/charts/clawql-mcp/values-managed-production.yaml)**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `dashboard.openclawChatUrl`                                                       | When non-empty, injects **`CLAWQL_DASHBOARD_OPENCLAW_CHAT_URL`** (Agent Chat → in-cluster **`POST /v1/chat`**). Rancher-focused overlay with ingress: **[`manifests/charts/clawql-mcp/values-rancher.example.yaml`](../../manifests/charts/clawql-mcp/values-rancher.example.yaml)**.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `metrics.prometheusScrapeAnnotations`                                             | When **`enabled: true`** (default), adds **`prometheus.io/*`** on the MCP **Service** for Prometheus stacks that honor Service annotations (including **Istio** sample Prometheus). Set **`path`** / **`port`** if your HTTP listen port differs from **`service.http.targetPort`**.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `metrics.serviceMonitor`                                                          | When **`enabled: true`**, renders a **`ServiceMonitor`** (**`monitoring.coreos.com/v1`**) scraping **`/metrics`** on **`port: http`**. Default **`false`**. Optional **`namespace`**, **`labels`**, **`interval`**, **`scrapeTimeout`**. Import dashboards from [`observability/README.md`](../observability/README.md) for IDP-focused panels.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

**Docker Desktop:** **`make local-k8s-up`** installs **Kyverno**, **bundled HashiCorp Vault** (lighter **`hashicorpvault.server.resources`** in the overlay), and **`helm upgrade --install`** with **`values-docker-desktop.yaml`** (LoadBalancer **8080**, **`provider: default`** (npm parity; use **`--set provider=all-providers`** for full IDP lab), **`vault.hostPath.enabled=true`** and **`vault.hostPath.path=$HOME/.ClawQL`** for **Obsidian** memory via script **`--set`** — not HC Vault naming; **`secretSourcing.requireVaultBackedSecrets: true`** + **`envFromSecret: clawql-provider-env`**; dashboard ingress **`clawql.localhost`** and docs ingress **`docs.localhost`**; signed **`ghcr.io/.../clawql-mcp`**, **`clawql-website`**, and **`clawql-dashboard`**, **`kyverno.imageSignaturePolicy`** enabled with **`matchReleaseNamespaceOnly: true`**). **ingress-nginx** installs unless **`CLAWQL_LOCAL_K8S_INSTALL_INGRESS_NGINX=0`**. **Kustomize** for the MCP manifest: **`CLAWQL_LOCAL_K8S_INSTALLER=kustomize`** — Helm is still required for Kyverno and for templating the **ClusterPolicy**. Unsigned local image build env vars are **not** supported (script exits).

## Client address behind an Ingress (self-hosted)

The gateway and the console use the connecting address for their limits per address. Behind an Ingress that is the address of the Ingress, so **all clients share one limit**. When exactly one proxy you control is in front, let the gateway read the address that this proxy adds:

```yaml
extraEnv:
  - name: CLAWQL_CLIENT_IP_SOURCE
    value: xff:1 # number of trusted proxies
```

The gateway then uses the last entry of `X-Forwarded-For`, which the proxy writes. What a client puts there itself is ignored. Do not set this without a proxy in front, because clients could then choose their address. The chart does not set it for self-hosted installs. The hosted profile uses `cloudflare` instead: see [Accept only Cloudflare at the Ingress](./ontologiql-dns-and-cloudflare.md#6-accept-only-cloudflare-at-the-ingress).

## Stopping the gateway

On `SIGTERM` or `SIGINT` the gateway:

1. answers **503** to every new request, including the readiness probe on `/healthz`, and ends open MCP event streams, so clients can reconnect to another pod;
2. lets running requests, gRPC calls and tool calls finish, also a tool call whose client has already hung up;
3. saves what waits in memory: audit entries for the remote store, events that are being sent or held back, and pending vault sync;
4. closes databases and connections, and exits **0**.

`terminationGracePeriodSeconds` (default **30**) sets the time for all of this. The chart passes it to the gateway as `CLAWQL_SHUTDOWN_GRACE_SECONDS`. With 30 seconds, running requests get up to 17 seconds, and the process exits after 25 seconds at the latest. Raise the value when tool calls take longer. A tool call without a client is waited for after the requests, for up to 15 seconds. The exit code is **1** when a tool call was cut off, or something could not be saved or closed in time; the log names it. A second signal exits at once.

Kubernetes sends the signal and removes the pod from the Service at the same time. New requests that still reach the pod in that moment get the 503 with `Retry-After: 1`.

### The console

The console image stops the same way, with `dashboard.terminationGracePeriodSeconds` (default **120**, so running requests get up to 107 seconds). `/api/healthz` answers 503 meanwhile, and thread updates are ended, because the browser reconnects by itself. A turn that runs on the server and is not part of an open request ends with the process, as before. The desktop app and `next dev` keep the behavior of Next.js.

Outside Kubernetes, `docker stop` waits only 10 seconds by default. Use `docker stop -t 30`, or set `CLAWQL_SHUTDOWN_GRACE_SECONDS=10`.

## Lint and template (CI / local)

```bash
make helm-lint
```

Or:

```bash
helm lint manifests/charts/clawql-mcp
helm template test manifests/charts/clawql-mcp --namespace clawql
```

## Uninstall

```bash
helm uninstall clawql -n clawql
```

If you used persistence with a chart-managed PVC, remove the PVC separately if you no longer need the data.

## Relationship to Kustomize

|                    | Kustomize (`manifests/kustomize/`)              | Helm (`manifests/charts/clawql-mcp`)                                       |
| ------------------ | ----------------------------------------------- | -------------------------------------------------------------------------- |
| **Naming**         | Overlays **`dev`**, **`prod`**, **`base`**      | **`values.yaml`** + **`--set`**                                            |
| **Image**          | Rewritten by **`scripts/deploy/deploy-k8s.sh`** | **`image.repository`** / **`image.tag`**                                   |
| **Docker Desktop** | Optional **`overlays/local`**                   | **Default** — **`values-docker-desktop.yaml`** via **`make local-k8s-up`** |

Remote **`dev` / `prod`** flows remain **Kustomize** + **`scripts/deploy/deploy-k8s.sh`**. For Docker Desktop, **Helm** is the default; use **`CLAWQL_LOCAL_K8S_INSTALLER=kustomize`** with **`scripts/kubernetes/local-k8s-docker-desktop.sh`** if you prefer **`kubectl apply -k`**.

## Chart version

**`Chart.version`** in **`Chart.yaml`** is the chart release; **`appVersion`** tracks the app loosely. The running software version is always the **container image** you deploy.
