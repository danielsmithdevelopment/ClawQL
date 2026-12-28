.PHONY: deploy-cloud-run deploy-k8s deploy-docs local-k8s-up operator-install operator-status desktop-dev desktop-dist-mac desktop-dist-win desktop-dist-linux desktop-dist-all desktop-test mobile-dev mobile-test mobile-store-check mobile-local-ready bootstrap-vault-eso local-k8s-mcp-delete local-docker-up helm-lint helm-ui-template-tests helm-dashboard-template-tests helm-workflow-template-tests helm-argocd-template-tests helm-nats-keda-template-tests helm-celld-template-tests helm-vault-secrets-template-tests helm-db-url-secrets-template-tests helm-team-sync-template-tests helm-docling-template-tests helm-idp-template-tests helm-operator-template-tests helm-managed-gateway-template-tests helm-regulated-template-tests compose-lending-config-test compose-vertical-config-test compose-tier1-config-test distribution-npm-pack-test mcp-docker-workspace-test kustomize-local-lint lint-k8s-manifests smoke-grpcurl-istio-gateway-mcp smoke-mcp-http-istio-gateway smoke-localhost-uis smoke-nats-idp-webhooks verify-vault-policy verify-mcp-core-tools-local

# Validate manifests/charts/clawql-mcp (requires helm on PATH)
helm-lint:
	@helm lint manifests/charts/clawql-mcp -f manifests/charts/clawql-mcp/values-lint.yaml
	@helm lint manifests/charts/clawql-falco
	@helm dependency update manifests/charts/clawql-idp >/dev/null
	@helm lint manifests/charts/clawql-idp
	@helm template test manifests/charts/clawql-falco --namespace monitoring >/dev/null
	@helm template test manifests/charts/clawql-mcp --namespace clawql \
		-f manifests/charts/clawql-mcp/values-lint.yaml >/dev/null
	@helm template test manifests/charts/clawql-mcp --namespace clawql \
		-f manifests/charts/clawql-mcp/values-docker-desktop.yaml \
		-f manifests/charts/clawql-mcp/values-lint.yaml >/dev/null
	@helm template test manifests/charts/clawql-mcp --namespace clawql \
		-f manifests/charts/clawql-mcp/values-lint.yaml \
		--set documentPipeline.enabled=true \
		--set stores.postgres.enabled=true \
		--set stores.dragonfly.enabled=true \
		--set stores.postgres.auth.password=devpass >/dev/null
	@helm template test manifests/charts/clawql-mcp --namespace clawql \
		-f manifests/charts/clawql-mcp/values-lint.yaml \
		--set kyverno.imageSignaturePolicy.enabled=false >/dev/null
	@helm template test manifests/charts/clawql-mcp --namespace clawql \
		-f manifests/charts/clawql-mcp/values-mcp-proxy-panguard-bridge.example.yaml \
		-f manifests/charts/clawql-mcp/values-lint.yaml \
		--set kyverno.imageSignaturePolicy.enabled=false >/dev/null
	@helm template test manifests/charts/clawql-mcp --namespace clawql \
		-f manifests/charts/clawql-mcp/test-values-mcp-proxy-custom.yaml \
		-f manifests/charts/clawql-mcp/values-lint.yaml \
		--set kyverno.imageSignaturePolicy.enabled=false >/dev/null
	@helm template test manifests/charts/clawql-mcp --namespace clawql \
		-f manifests/charts/clawql-mcp/values-lint.yaml \
		--set openclaw.enabled=true \
		--set dashboard.enabled=true \
		--set-string openclaw.gatewayToken=helm-lint-test-token \
		--set kyverno.imageSignaturePolicy.enabled=false >/dev/null
	@helm template test manifests/charts/clawql-mcp --namespace clawql \
		-f manifests/charts/clawql-mcp/values-lint.yaml \
		--set goose.enabled=true \
		--set goose.replicaCount=1 \
		--set-string goose.openaiApiKey=helm-lint-test \
		--set kyverno.imageSignaturePolicy.enabled=false >/dev/null
	@helm lint manifests/charts/clawql-mcp \
		-f manifests/charts/clawql-mcp/values-lint.yaml \
		-f manifests/charts/clawql-mcp/values-managed-staging.yaml \
		-f manifests/charts/clawql-mcp/ci/values-dashboard-managed-staging.yaml \
		--set kyverno.imageSignaturePolicy.enabled=false
	@helm template test manifests/charts/clawql-mcp --namespace clawql-staging \
		-f manifests/charts/clawql-mcp/values-lint.yaml \
		-f manifests/charts/clawql-mcp/values-managed-staging.yaml \
		-f manifests/charts/clawql-mcp/ci/values-dashboard-managed-staging.yaml \
		--set kyverno.imageSignaturePolicy.enabled=false >/dev/null
	@helm lint manifests/charts/clawql-mcp \
		-f manifests/charts/clawql-mcp/values-lint.yaml \
		-f manifests/charts/clawql-mcp/values-managed-production.yaml \
		-f manifests/charts/clawql-mcp/ci/values-dashboard-managed.yaml \
		--set kyverno.imageSignaturePolicy.enabled=false
	@helm template test manifests/charts/clawql-mcp --namespace clawql \
		-f manifests/charts/clawql-mcp/values-lint.yaml \
		-f manifests/charts/clawql-mcp/values-managed-production.yaml \
		-f manifests/charts/clawql-mcp/ci/values-dashboard-managed.yaml \
		--set kyverno.imageSignaturePolicy.enabled=false >/dev/null
	@echo "helm-lint OK"

# After applying docs/deployment/vault-istio-authorizationpolicy*.yaml to a live cluster
verify-vault-policy:
	@bash scripts/kubernetes/verify-vault-policy.sh

# Validate manifests/kustomize/overlays/local (requires kubectl; temporary patch for hostPath)
kustomize-local-lint:
	@export VAULT_HOST_PATH=/tmp/clawql-kustomize-test && \
		python3 -c 'import json,os; p=os.environ["VAULT_HOST_PATH"]; print(json.dumps([{"op":"replace","path":"/spec/template/spec/volumes/0","value":{"name":"obsidian-vault","hostPath":{"path":p,"type":"DirectoryOrCreate"}}}]))' \
		> manifests/kustomize/overlays/local/patch-mcp-vault-hostpath.json
	@kubectl kustomize manifests/kustomize/overlays/local >/dev/null
	@rm -f manifests/kustomize/overlays/local/patch-mcp-vault-hostpath.json
	@echo "kustomize-local-lint OK"

helm-ui-template-tests:
	@bash scripts/kubernetes/test-helm-ui-templates.sh

helm-dashboard-template-tests:
	@bash scripts/kubernetes/test-helm-dashboard-templates.sh

helm-workflow-template-tests:
	@bash scripts/kubernetes/test-helm-workflow-templates.sh

helm-argocd-template-tests:
	@bash scripts/kubernetes/test-helm-argocd-templates.sh

helm-nats-keda-template-tests:
	@bash scripts/kubernetes/test-helm-nats-keda-templates.sh

helm-celld-template-tests:
	@bash scripts/kubernetes/test-helm-celld-templates.sh

# Helm-only by default; set CLAWQL_HTTP_BASE + webhook tokens for live HTTP checks.
smoke-nats-idp-webhooks:
	@SMOKE_HELM_ONLY=$${SMOKE_HELM_ONLY:-1} bash scripts/dev/smoke-nats-idp-webhooks.sh

helm-vault-secrets-template-tests:
	@bash scripts/kubernetes/test-helm-vault-secrets-templates.sh

helm-db-url-secrets-template-tests:
	@bash scripts/kubernetes/test-helm-db-url-secrets-templates.sh

helm-team-sync-template-tests:
	@bash scripts/kubernetes/test-helm-team-sync-templates.sh

helm-docling-template-tests:
	@bash scripts/kubernetes/test-helm-docling-templates.sh

helm-idp-template-tests:
	@bash scripts/kubernetes/test-helm-idp-templates.sh

helm-operator-template-tests:
	@bash scripts/kubernetes/test-helm-operator-templates.sh

helm-managed-gateway-template-tests:
	@bash scripts/kubernetes/test-helm-managed-gateway-templates.sh

helm-regulated-template-tests:
	@bash scripts/kubernetes/test-helm-regulated-templates.sh

compose-lending-config-test:
	@bash scripts/dev/test-compose-lending-config.sh

compose-vertical-config-test:
	@bash scripts/dev/test-compose-vertical-config.sh

compose-tier1-config-test:
	@bash docs/examples/clawql-local-docker-compose/tests/compose-config-test.sh

distribution-npm-pack-test:
	@bash scripts/dev/test-npm-pack-install.sh

mcp-docker-workspace-test:
	@bash scripts/dev/test-docker-mcp-workspace-deps.sh

lint-k8s-manifests: helm-lint helm-ui-template-tests helm-dashboard-template-tests helm-workflow-template-tests helm-argocd-template-tests helm-nats-keda-template-tests helm-celld-template-tests helm-vault-secrets-template-tests helm-db-url-secrets-template-tests helm-team-sync-template-tests helm-docling-template-tests helm-idp-template-tests helm-operator-template-tests helm-managed-gateway-template-tests helm-regulated-template-tests compose-lending-config-test compose-vertical-config-test compose-tier1-config-test kustomize-local-lint packer-golden-host-tests pulumi-provision-tests

packer-golden-host-tests:
	@bash scripts/packer/test-golden-host-scripts.sh

pulumi-provision-tests:
	@bash scripts/pulumi/test-provision-unit.sh

# Local desktop k8s: default Helm + Istio ambient + Gateway/VS + heavy observability; CLAWQL_LOCAL_K8S_ISTIO=0 skips mesh
local-k8s-up:
	@bash scripts/kubernetes/local-k8s-docker-desktop.sh

# Install operator CRD + Deployment only (no full stack)
operator-install:
	@bash scripts/kubernetes/install-clawql-operator-local.sh

# List ClawQLInstance CRs and tier-spec ConfigMaps (requires kubeconfig)
operator-status:
	@npx -p clawql-mcp clawql operator status

# ClawQL Desktop (macOS / Windows / Linux) — Electron + dashboard standalone
desktop-dev:
	@cd apps/desktop && npm install && npm run dev

desktop-test:
	@cd apps/desktop && npm install && npm test

# Packaged builds (each runs dashboard standalone prepare + electron-builder)
desktop-dist-mac:
	@cd apps/desktop && npm install && npm run dist:mac

desktop-dist-win:
	@cd apps/desktop && npm install && npm run dist:win

desktop-dist-linux:
	@cd apps/desktop && npm install && npm run dist:linux

desktop-dist-all:
	@cd apps/desktop && npm install && npm run dist:all

# ClawQL mobile (Expo) — fixture mode by default
mobile-dev:
	@cd apps/mobile && npm install && npm start

mobile-test:
	@cd apps/mobile && npm install && npm test && npm run typecheck

mobile-store-check:
	@cd apps/mobile && npm install && npm run store:check

mobile-local-ready:
	@cd apps/mobile && npm install && npm run local:ready

# Verify ClawQL GHCR container packages are **public**
ghcr-packages-public:
	@bash scripts/github/set-clawql-ghcr-packages-public.sh

# After local-k8s-up: install External Secrets (if needed), bootstrap dev Vault policy/auth/KV, apply ESO manifests
bootstrap-vault-eso:
	@bash scripts/kubernetes/bootstrap-local-vault-and-eso.sh

# After local-k8s-up with Istio + gateway: grpcurl grpc.health.v1.Health/Check on localhost:50051
smoke-grpcurl-istio-gateway-mcp:
	@bash scripts/kubernetes/smoke-grpcurl-istio-gateway-mcp.sh

# Streamable HTTP POST /mcp initialize via Istio :80 (matches Cursor; default URL 127.0.0.1)
smoke-mcp-http-istio-gateway:
	@bash scripts/kubernetes/smoke-mcp-http-istio-gateway.sh

# After local-k8s-up: assert tools/list includes ClawQL Core audit+cache (catches stale :latest digest — rollout restart MCP)
verify-mcp-core-tools-local:
	@npx tsx scripts/dev/verify-mcp-streamable-core-tools.ts

# Localhost ingress UI smoke checks (docs, mcp, flink, onyx, paperless, tika, gotenberg, nats)
smoke-localhost-uis:
	@bash scripts/kubernetes/smoke-localhost-uis.sh

# Remove MCP deployment+Service (e.g. before Helm after kubectl apply / Kustomize)
local-k8s-mcp-delete:
	@bash scripts/kubernetes/local-k8s-mcp-delete.sh

# Docker Compose: MCP :8080 + GraphQL :4000, restart unless-stopped
local-docker-up:
	@docker compose -f docker/docker-compose.yml up -d --build

# Optional exports for MCP-only features (memory / sandbox): CLAWQL_OBSIDIAN_VAULT_PATH,
# CLAWQL_SANDBOX_BRIDGE_URL, CLAWQL_CLOUDFLARE_SANDBOX_API_TOKEN — see docs/deployment/deploy-cloud-run.md
deploy-cloud-run:
	@if [ -z "$$PROJECT_ID" ]; then echo "PROJECT_ID is required"; echo "Example: PROJECT_ID=my-proj REGION=us-central1 make deploy-cloud-run"; exit 1; fi
	@REGION="$${REGION:-us-central1}" bash scripts/deploy/deploy-cloud-run.sh

deploy-k8s:
	@if [ -z "$$IMAGE" ] || [ -z "$$TAG" ]; then echo "IMAGE and TAG are required"; echo "Example: ENV=dev IMAGE=us-central1-docker.pkg.dev/<project>/<repo>/clawql-mcp TAG=abc123 make deploy-k8s"; exit 1; fi
	@ENV="$${ENV:-dev}" DRY_RUN="$${DRY_RUN:-false}" IMAGE="$$IMAGE" TAG="$$TAG" bash scripts/deploy/deploy-k8s.sh

# Docs site (apps/docs-astro/) → Cloudflare Pages project clawql-docs-astro.
# Production hostname uses Pages + clawql-docs-pages-proxy; OpenNext Worker clawql-docs stays deployed for rollback.
# Requires CLAWQL_CLOUDFLARE_API_TOKEN or CLOUDFLARE_API_TOKEN. Loads ./.env when present.
deploy-docs:
	@bash -c 'set -a; [ -f .env ] && . ./.env; set +a; exec bash scripts/deploy/deploy-docs-astro-to-pages.sh'
