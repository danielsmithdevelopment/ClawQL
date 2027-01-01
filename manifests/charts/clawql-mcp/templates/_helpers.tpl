{{- define "clawql-mcp.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "clawql-mcp.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name (include "clawql-mcp.name" .) | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}

{{- define "clawql-mcp.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "clawql-mcp.labels" -}}
helm.sh/chart: {{ include "clawql-mcp.chart" . }}
{{ include "clawql-mcp.selectorLabels" . }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{- define "clawql-mcp.selectorLabels" -}}
app.kubernetes.io/name: {{ include "clawql-mcp.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{- define "clawql-mcp.serviceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- default (include "clawql-mcp.fullname" .) .Values.serviceAccount.name }}
{{- else }}
{{- default "default" .Values.serviceAccount.name }}
{{- end }}
{{- end }}

{{- define "clawql-mcp.dashboardServiceAccountName" -}}
{{- $sa := (.Values.dashboard.serviceAccount | default dict) -}}
{{- if ($sa.create | default true) }}
{{- default (include "clawql-mcp.dashboardName" .) $sa.name }}
{{- else }}
{{- default (include "clawql-mcp.dashboardName" .) $sa.name }}
{{- end }}
{{- end }}

{{- define "clawql-mcp.workflowNamespaceList" -}}
{{- if .Values.workflow.namespaceAllowlist -}}
{{- .Values.workflow.namespaceAllowlist | join "," -}}
{{- else -}}
{{- .Release.Namespace -}}
{{- end -}}
{{- end }}

{{- define "clawql-mcp.workflowDefaultNamespace" -}}
{{- if .Values.workflow.defaultNamespace -}}
{{- .Values.workflow.defaultNamespace -}}
{{- else if .Values.workflow.namespaceAllowlist -}}
{{- index .Values.workflow.namespaceAllowlist 0 -}}
{{- else -}}
{{- .Release.Namespace -}}
{{- end -}}
{{- end }}

{{- define "clawql-mcp.argocdNamespaceList" -}}
{{- if .Values.argocd.namespaceAllowlist -}}
{{- .Values.argocd.namespaceAllowlist | join "," -}}
{{- else -}}
argocd
{{- end -}}
{{- end }}

{{- define "clawql-mcp.argocdDefaultNamespace" -}}
{{- if .Values.argocd.defaultNamespace -}}
{{- .Values.argocd.defaultNamespace -}}
{{- else if .Values.argocd.namespaceAllowlist -}}
{{- index .Values.argocd.namespaceAllowlist 0 -}}
{{- else -}}
argocd
{{- end -}}
{{- end }}

{{- define "clawql-mcp.uiName" -}}
{{- printf "%s-ui" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "clawql-mcp.dashboardName" -}}
{{- printf "%s-dashboard" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "clawql-mcp.ouroborosPostgresName" -}}
{{- printf "%s-ouroboros-postgres" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "clawql-mcp.ouroborosPostgresSecretName" -}}
{{- if .Values.ouroborosPostgres.auth.existingSecret -}}
{{- .Values.ouroborosPostgres.auth.existingSecret | trunc 63 | trimSuffix "-" }}
{{- else -}}
{{- printf "%s-ouroboros-postgres-auth" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end -}}
{{- end }}

{{- define "clawql-mcp.tikaName" -}}
{{- printf "%s-tika" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "clawql-mcp.doclingName" -}}
{{- printf "%s-docling" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "clawql-mcp.classifierName" -}}
{{- printf "%s-classifier" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "clawql-mcp.langextractName" -}}
{{- printf "%s-langextract" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "clawql-mcp.privacyFilterName" -}}
{{- printf "%s-privacy-filter" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "clawql-mcp.gotenbergName" -}}
{{- printf "%s-gotenberg" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "clawql-mcp.stirlingName" -}}
{{- printf "%s-stirling" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "clawql-mcp.paperlessName" -}}
{{- printf "%s-paperless" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "clawql-mcp.nextcloudName" -}}
{{- printf "%s-nextcloud" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "clawql-mcp.coneshareName" -}}
{{- printf "%s-coneshare" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "clawql-mcp.idpCollaborationSecretName" -}}
{{- printf "%s-idp-collaboration" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "clawql-mcp.storesPostgresName" -}}
{{- printf "%s-postgres" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "clawql-mcp.storesDragonflyName" -}}
{{- printf "%s-dragonfly" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/* Istio egress DNS name for MCP provider allowlist (#275). */}}
{{- define "clawql-mcp.istioEgressGatewayFqdn" -}}
{{- printf "%s.%s.svc.cluster.local" .Values.istio.egressAllowlist.egressGatewayServiceName .Values.istio.egressAllowlist.egressGatewayNamespace }}
{{- end }}

{{- define "clawql-mcp.flinkName" -}}
{{- printf "%s-flink" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "clawql-mcp.openclawDeploymentName" -}}
{{- printf "%s-openclaw" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "clawql-mcp.openclawSecretName" -}}
{{- if .Values.openclaw.existingSecret }}
{{- .Values.openclaw.existingSecret | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-openclaw-secrets" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}

{{- define "clawql-mcp.openclawConfigMapName" -}}
{{- printf "%s-openclaw-config" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "clawql-mcp.openclawPvcName" -}}
{{- printf "%s-openclaw-home" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "clawql-mcp.openclawLabels" -}}
{{ include "clawql-mcp.labels" . }}
app.kubernetes.io/component: openclaw
{{- end }}

{{- define "clawql-mcp.openclawSelectorLabels" -}}
{{ include "clawql-mcp.selectorLabels" . }}
app.kubernetes.io/component: openclaw
{{- end }}

{{/* In-cluster Streamable HTTP MCP URL for OpenClaw (mcp.servers). Honors mcpProxy when enabled. */}}
{{- define "clawql-mcp.openclawClawqlMcpUrl" -}}
{{- if .Values.openclaw.clawqlMcp.url -}}
{{- .Values.openclaw.clawqlMcp.url -}}
{{- else if .Values.mcpProxy.enabled -}}
{{- printf "http://%s.%s.svc.cluster.local:%v%s" (include "clawql-mcp.mcpProxyName" .) .Release.Namespace (.Values.mcpProxy.service.http.port | int) .Values.mcpPath -}}
{{- else -}}
{{- printf "http://%s.%s.svc.cluster.local:%v%s" (include "clawql-mcp.fullname" .) .Release.Namespace (.Values.service.http.port | int) .Values.mcpPath -}}
{{- end -}}
{{- end }}

{{/* Dashboard Agent Chat → OpenClaw chat-bridge HTTP endpoint (POST /v1/chat). */}}
{{- define "clawql-mcp.openclawChatBridgeUrl" -}}
{{- printf "http://%s.%s.svc.cluster.local:%v/v1/chat" (include "clawql-mcp.openclawDeploymentName" .) .Release.Namespace (.Values.openclaw.chatBridge.port | int) -}}
{{- end }}

{{/* In-cluster ClawQL MCP URL for Goose (CLAWQL_MCP_URL). */}}
{{- define "clawql-mcp.gooseClawqlMcpUrl" -}}
{{- if .Values.goose.clawqlMcp.url -}}
{{- .Values.goose.clawqlMcp.url -}}
{{- else if .Values.mcpProxy.enabled -}}
{{- printf "http://%s.%s.svc.cluster.local:%v%s" (include "clawql-mcp.mcpProxyName" .) .Release.Namespace (.Values.mcpProxy.service.http.port | int) .Values.mcpPath -}}
{{- else -}}
{{- printf "http://%s.%s.svc.cluster.local:%v%s" (include "clawql-mcp.fullname" .) .Release.Namespace (.Values.service.http.port | int) .Values.mcpPath -}}
{{- end -}}
{{- end }}

{{- define "clawql-mcp.gooseDeploymentName" -}}
{{- printf "%s-goose" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
  Image reference helper: pin with digest when set (repo:tag@sha256:…).
  Pass the image map: {{ include "clawql-mcp.imageRef" .Values.webSearch.searxng.image }}
*/ -}}
{{- define "clawql-mcp.imageRef" -}}
{{- $img := . -}}
{{- $tag := $img.tag | default "latest" -}}
{{- if and $img.digest (ne $img.digest "") -}}
{{- printf "%s:%s@%s" $img.repository $tag $img.digest -}}
{{- else -}}
{{- printf "%s:%s" $img.repository $tag -}}
{{- end -}}
{{- end }}

{{- define "clawql-mcp.gooseSecretName" -}}
{{- if .Values.goose.existingSecret }}
{{- .Values.goose.existingSecret | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-goose-secrets" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}

{{- define "clawql-mcp.goosePvcName" -}}
{{- printf "%s-goose-state" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "clawql-mcp.gooseLabels" -}}
{{ include "clawql-mcp.labels" . }}
app.kubernetes.io/component: goose
{{- end }}

{{- define "clawql-mcp.gooseSelectorLabels" -}}
{{ include "clawql-mcp.selectorLabels" . }}
app.kubernetes.io/component: goose
{{- end }}

{{/* Resolved dashboard OpenClaw chat URL: explicit value or auto from openclaw chat bridge. */}}
{{- define "clawql-mcp.dashboardOpenclawChatUrl" -}}
{{- if .Values.dashboard.openclawChatUrl -}}
{{- .Values.dashboard.openclawChatUrl -}}
{{- else if and .Values.openclaw.enabled .Values.openclaw.chatBridge.enabled -}}
{{- include "clawql-mcp.openclawChatBridgeUrl" . -}}
{{- end -}}
{{- end }}

{{- define "clawql-mcp.flinkJobManagerName" -}}
{{- printf "%s-jobmanager" (include "clawql-mcp.flinkName" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "clawql-mcp.flinkTaskManagerName" -}}
{{- printf "%s-taskmanager" (include "clawql-mcp.flinkName" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "clawql-mcp.flinkConnectorSecretName" -}}
{{- if .Values.flink.connectorSecret -}}
{{- .Values.flink.connectorSecret | trunc 63 | trimSuffix "-" }}
{{- else -}}
{{- printf "%s-connectors" (include "clawql-mcp.flinkName" .) | trunc 63 | trimSuffix "-" }}
{{- end -}}
{{- end }}

{{- define "clawql-mcp.natsName" -}}
{{- printf "%s-nats" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "clawql-mcp.natsConfigName" -}}
{{- printf "%s-config" (include "clawql-mcp.natsName" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "clawql-mcp.natsWorkerName" -}}
{{- printf "%s-nats-worker" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "clawql-mcp.natsAgentBridgeName" -}}
{{- printf "%s-nats-agent-bridge" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "clawql-mcp.natsMonitoringEndpoint" -}}
{{- printf "%s:%d" (include "clawql-mcp.natsName" .) (.Values.nats.service.monitorPort | int) }}
{{- end }}

{{- define "clawql-mcp.natsJetStreamStream" -}}
{{- default "CLAWQL_WORKFLOW" .Values.nats.keda.stream }}
{{- end }}

{{- define "clawql-mcp.natsJetStreamConsumer" -}}
{{- default "clawql-hitl-resume" .Values.nats.keda.consumer }}
{{- end }}

{{- define "clawql-mcp.natsConfigured" -}}
{{- if or .Values.nats.enabled .Values.nats.url }}1{{- end }}
{{- end }}

{{/*
Audit W1: plain nats:// (in-cluster default) requires CLAWQL_NATS_ALLOW_INSECURE=1.
External tls:// / wss:// URLs do not. Override with nats.allowInsecure.
*/}}
{{- define "clawql-mcp.natsAllowInsecure" -}}
{{- if kindIs "bool" .Values.nats.allowInsecure -}}
{{- if .Values.nats.allowInsecure }}1{{- end -}}
{{- else if .Values.nats.url -}}
{{- if or (hasPrefix "nats://" .Values.nats.url) (hasPrefix "ws://" .Values.nats.url) }}1{{- end -}}
{{- else if .Values.nats.enabled -}}
1
{{- end -}}
{{- end }}

{{/* Shared env fragment for NATS clients (MCP / worker / bridge / bootstrap). */}}
{{- define "clawql-mcp.natsClientEnv" -}}
{{- if .Values.nats.url }}
- name: CLAWQL_NATS_URL
  value: {{ .Values.nats.url | quote }}
{{- else if .Values.nats.enabled }}
- name: CLAWQL_NATS_URL
  value: "nats://{{ include "clawql-mcp.natsName" . }}:{{ .Values.nats.service.clientPort }}"
{{- end }}
{{- if eq (include "clawql-mcp.natsAllowInsecure" .) "1" }}
- name: CLAWQL_NATS_ALLOW_INSECURE
  value: "1"
{{- end }}
{{- end }}

{{- define "clawql-mcp.vaultServiceUrl" -}}
{{- printf "http://%s-hashicorpvault.%s.svc.cluster.local:8200" .Release.Name .Release.Namespace }}
{{- end }}

{{- define "clawql-mcp.envFromSecretRefs" -}}
{{- if or .Values.envFromSecret (gt (len .Values.envFromSecrets) 0) }}
envFrom:
  {{- if .Values.envFromSecret }}
  - secretRef:
      name: {{ .Values.envFromSecret }}
  {{- end }}
  {{- range .Values.envFromSecrets }}
  - secretRef:
      name: {{ . | quote }}
  {{- end }}
{{- end }}
{{- end }}

{{- define "clawql-mcp.onyxName" -}}
{{- printf "%s-onyx" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "clawql-mcp.onyxPostgresName" -}}
{{- printf "%s-onyx-postgres" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "clawql-mcp.onyxPostgresSecretName" -}}
{{- if .Values.onyx.postgres.auth.existingSecret -}}
{{- .Values.onyx.postgres.auth.existingSecret | trunc 63 | trimSuffix "-" }}
{{- else -}}
{{- printf "%s-onyx-postgres-auth" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end -}}
{{- end }}

{{- define "clawql-mcp.onyxDragonflyName" -}}
{{- printf "%s-onyx-dragonfly" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "clawql-mcp.onyxOpenSearchName" -}}
{{- printf "%s-onyx-opensearch" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "clawql-mcp.onyxOpenSearchSecretName" -}}
{{- if .Values.onyx.opensearch.auth.existingSecret -}}
{{- .Values.onyx.opensearch.auth.existingSecret | trunc 63 | trimSuffix "-" }}
{{- else -}}
{{- printf "%s-onyx-opensearch-auth" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end -}}
{{- end }}

{{- define "clawql-mcp.onyxVespaName" -}}
{{- printf "%s-onyx-vespa" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "clawql-mcp.onyxMinioName" -}}
{{- printf "%s-onyx-minio" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "clawql-mcp.onyxMinioSecretName" -}}
{{- if .Values.onyx.minio.auth.existingSecret -}}
{{- .Values.onyx.minio.auth.existingSecret | trunc 63 | trimSuffix "-" }}
{{- else -}}
{{- printf "%s-onyx-minio-auth" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end -}}
{{- end }}

{{- define "clawql-mcp.onyxInferenceModelName" -}}
{{- printf "%s-onyx-model-infer" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "clawql-mcp.onyxIndexingModelName" -}}
{{- printf "%s-onyx-model-index" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "clawql-mcp.onyxBackgroundName" -}}
{{- printf "%s-onyx-background" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "clawql-mcp.storesPostgresSecretName" -}}
{{- if .Values.stores.postgres.auth.existingSecret -}}
{{- .Values.stores.postgres.auth.existingSecret | trunc 63 | trimSuffix "-" }}
{{- else -}}
{{- printf "%s-postgres-auth" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end -}}
{{- end }}

{{- define "clawql-mcp.documentPipelineSecretName" -}}
{{- if .Values.documentPipeline.paperless.auth.existingSecret -}}
{{- .Values.documentPipeline.paperless.auth.existingSecret | trunc 63 | trimSuffix "-" }}
{{- else if .Values.documentPipeline.stirling.auth.existingSecret -}}
{{- .Values.documentPipeline.stirling.auth.existingSecret | trunc 63 | trimSuffix "-" }}
{{- else -}}
{{- printf "%s-doc-pipeline-auth" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end -}}
{{- end }}

{{/* Optional MCP proxy / chokepoint (nginx or custom gateway) in front of the main MCP Service. */}}
{{- define "clawql-mcp.mcpProxyName" -}}
{{- printf "%s-proxy" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/* Optional clawql-inference Deployment/Service (OpenAI-compatible /v1). */}}
{{- define "clawql-mcp.inferenceName" -}}
{{- printf "%s-inference" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/* ClawQL Streams celld fleet node (self-hosted DO runtime, v0.4.0 baseline). */}}
{{- define "clawql-mcp.celldName" -}}
{{- printf "%s-celld" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "clawql-mcp.celldHeadlessName" -}}
{{- printf "%s-celld-headless" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "clawql-mcp.celldLabels" -}}
{{ include "clawql-mcp.labels" . }}
app.kubernetes.io/component: streams-celld
{{- end }}

{{- define "clawql-mcp.celldSelectorLabels" -}}
{{ include "clawql-mcp.selectorLabels" . }}
app.kubernetes.io/component: streams-celld
{{- end }}

{{- define "clawql-mcp.celldCredentialsSecret" -}}
{{- if .Values.streams.celld.credentialsSecret -}}
{{- .Values.streams.celld.credentialsSecret | trunc 63 | trimSuffix "-" -}}
{{- else if .Values.envFromSecret -}}
{{- .Values.envFromSecret | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-celld-credentials" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end }}

{{- define "clawql-mcp.celldInferenceUrl" -}}
{{- if .Values.streams.celld.inferenceUrl -}}
{{- .Values.streams.celld.inferenceUrl -}}
{{- else if .Values.inference.enabled -}}
{{- printf "http://%s.%s.svc.cluster.local:%v" (include "clawql-mcp.inferenceName" .) .Release.Namespace (.Values.inference.service.http.port | int) -}}
{{- else -}}
{{- "" -}}
{{- end -}}
{{- end }}

{{/* In-cluster ClawQL MCP Streamable HTTP URL for celld Workers (CLAWQL_MCP_URL). */}}
{{- define "clawql-mcp.celldMcpUrl" -}}
{{- if .Values.streams.celld.mcpUrl -}}
{{- .Values.streams.celld.mcpUrl -}}
{{- else if .Values.mcpProxy.enabled -}}
{{- printf "http://%s.%s.svc.cluster.local:%v%s" (include "clawql-mcp.mcpProxyName" .) .Release.Namespace (.Values.mcpProxy.service.http.port | int) .Values.mcpPath -}}
{{- else -}}
{{- printf "http://%s.%s.svc.cluster.local:%v%s" (include "clawql-mcp.fullname" .) .Release.Namespace (.Values.service.http.port | int) .Values.mcpPath -}}
{{- end -}}
{{- end }}

{{/* Optional mcp-api-adapter REST origin for celld Workers (CLAWQL_MCP_ADAPTER_URL). */}}
{{- define "clawql-mcp.celldAdapterUrl" -}}
{{- if .Values.streams.celld.adapterUrl -}}
{{- .Values.streams.celld.adapterUrl -}}
{{- else -}}
{{- "" -}}
{{- end -}}
{{- end }}

{{/* Optional Managed Edge Gateway nginx (one hostname for /mcp + /v1). */}}
{{- define "clawql-mcp.managedGatewayName" -}}
{{- printf "%s-managed-gateway" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/* Optional annotations under each Onyx stack Pod template.metadata (e.g. Istio ambient: disable legacy sidecar injection). */}}
{{- define "clawql-mcp.onyxPodTemplateAnnotations" -}}
{{- with .Values.onyx.podAnnotations }}
annotations:
{{- toYaml . | nindent 2 }}
{{- end }}
{{- end }}

{{/*
ClawQLInstance-shaped config (authoritative for MCP plugin + provider composition).
Helm enable* / providers values map here — not CLAWQL_ENABLE_* for horizontal plugins.
*/}}
{{- define "clawql-mcp.instanceSpecJson" -}}
{{- $tier := .Values.pluginTier.tier | default "standard" -}}
{{- $providers := .Values.providers | default (dict "pack" "none") -}}
{{- $coneshareOn := and .Values.idpCollaboration.enabled (or .Values.idpCollaboration.coneshare.enabled .Values.idpCollaboration.coneshare.externalUrl) -}}
{{- $spec := dict
  "tier" $tier
  "providers" $providers
  "memory" (dict "enabled" (.Values.enableMemory | default true))
  "documents" (dict
    "enabled" (.Values.enableDocuments | default true)
    "onyx" (dict "enabled" (.Values.enableOnyx | default false))
    "idpPipeline" (dict "enabled" (.Values.enableIdpPipeline | default false))
    "idpClassifier" (dict "enabled" (.Values.enableIdpClassifier | default false))
    "langextract" (dict "enabled" (.Values.enableLangextract | default false))
    "pdfInspector" (dict "enabled" (.Values.enablePdfInspector | default false))
    "anydoc" (dict "enabled" (.Values.enableAnydoc | default false))
    "coneshare" (dict "enabled" $coneshareOn)
  )
  "automation" (dict
    "schedule" (dict "enabled" (.Values.enableSchedule | default false))
    "notify" (dict "enabled" (.Values.enableNotify | default false))
    "workflow" (dict "enabled" (.Values.enableWorkflow | default false))
    "argocd" (dict "enabled" (.Values.enableArgoCd | default false))
    "hitlLabelStudio" (dict "enabled" (.Values.enableHitlLabelStudio | default false))
  )
  "sandbox" (dict "enabled" (.Values.enableSandbox | default false))
  "data" (dict "enabled" (.Values.enableData | default false))
  "web" (dict "enabled" (.Values.enableWeb | default false))
  "ouroboros" (dict
    "enabled" (.Values.enableOuroboros | default false)
    "langfuseEval" (dict "enabled" (.Values.enableLangfuseEval | default false))
  )
 -}}
{{- $spec | toJson -}}
{{- end }}

{{/*
Merge Values.extraEnv with Values.extraEnvAppend by env name.
Append wins on collision (host overlays override regulated placeholders).
Drops CLAWQL_TIER — the Deployment already sets it from pluginTiers.tier;
a second entry breaks Kubernetes server-side apply (duplicate env key).
*/}}
{{- define "clawql-mcp.mergedExtraEnv" -}}
{{- $overrideNames := dict -}}
{{- range (.Values.extraEnvAppend | default list) -}}
{{- $_ := set $overrideNames .name true -}}
{{- end -}}
{{- $out := list -}}
{{- range (.Values.extraEnv | default list) -}}
{{- if and (ne .name "CLAWQL_TIER") (not (hasKey $overrideNames .name)) -}}
{{- $out = append $out . -}}
{{- end -}}
{{- end -}}
{{- range (.Values.extraEnvAppend | default list) -}}
{{- if ne .name "CLAWQL_TIER" -}}
{{- $out = append $out . -}}
{{- end -}}
{{- end -}}
{{- if $out -}}
{{- toYaml $out -}}
{{- end -}}
{{- end }}

{{- define "clawql-mcp.uptimeKumaName" -}}
{{- printf "%s-uptime-kuma" (include "clawql-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "clawql-mcp.uptimeKumaPvcName" -}}
{{- printf "%s-data" (include "clawql-mcp.uptimeKumaName" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "clawql-mcp.uptimeKumaLabels" -}}
{{ include "clawql-mcp.labels" . }}
app.kubernetes.io/component: uptime-kuma
{{- end }}

{{- define "clawql-mcp.uptimeKumaSelectorLabels" -}}
{{ include "clawql-mcp.selectorLabels" . }}
app.kubernetes.io/component: uptime-kuma
{{- end }}

{{/*
Shared CLAWQL_WORM_POSTGRES_URL env fragment (T35-5 follow-up).
Injected identically into BOTH gateway (deployment.yaml) and console (dashboard-deployment.yaml)
from the single top-level Values.wormPostgresUrlExistingSecret so the console lost-key check
always sees the exact same Postgres worm_entries store as the gateway.
*/}}
{{- define "clawql-mcp.wormPostgresUrlEnv" -}}
{{- $wormPgSecret := .Values.wormPostgresUrlExistingSecret | default dict -}}
{{- if trim ($wormPgSecret.name | default "") -}}
- name: CLAWQL_WORM_POSTGRES_URL
  valueFrom:
    secretKeyRef:
      name: {{ $wormPgSecret.name | quote }}
      key: {{ $wormPgSecret.key | default "wormPostgresUrl" | quote }}
{{- end -}}
{{- end }}

{{/*
CLAWQL_CONNECTION_SECRETS_KEY for the managed profile. The console encrypts saved
connections (model keys, provider tokens) with it and the gateway decrypts them, so
both Deployments render this one fragment.
*/}}
{{- define "clawql-mcp.connectionSecretsKeyEnv" -}}
{{- $connSecret := (.Values.dashboard.managed | default dict).connectionSecretsKeyExistingSecret | default dict -}}
- name: CLAWQL_CONNECTION_SECRETS_KEY
  valueFrom:
    secretKeyRef:
      name: {{ $connSecret.name | quote }}
      key: {{ $connSecret.key | default "connectionSecretsKey" | quote }}
{{- end }}

{{/*
CLAWQL_MCP_OAUTH_SIGNING_SECRET for the managed profile. The console signs the per-turn
token it hands a coding agent, and the gateway checks that token, so both Deployments
render this one fragment and read the same Secret key.
*/}}
{{- define "clawql-mcp.mcpOAuthSigningSecretEnv" -}}
{{- $signSecret := (.Values.dashboard.managed | default dict).mcpOAuthSigningSecretExistingSecret | default dict -}}
- name: CLAWQL_MCP_OAUTH_SIGNING_SECRET
  valueFrom:
    secretKeyRef:
      name: {{ $signSecret.name | quote }}
      key: {{ trim (($signSecret.key | default "mcpOAuthSigningSecret") | toString) | quote }}
{{- end }}

{{/*
Optional managed secretKeyRef. Renders nothing when the Secret name is empty,
so an operator can leave a feature off. A set name with an empty key is refused
by the dashboard managed profile before this runs.
*/}}
{{- define "clawql-mcp.managedOptionalSecretEnv" -}}
{{- $secret := .secret | default dict -}}
{{- $secretName := trim ($secret.name | default "") -}}
{{- if $secretName }}
- name: {{ .envName }}
  valueFrom:
    secretKeyRef:
      name: {{ $secretName | quote }}
      key: {{ trim (($secret.key | default .defaultKey) | toString) | quote }}
{{- end -}}
{{- end }}

{{/*
Google, Slack and Microsoft OAuth client id and secret. The console uses them
to start a connection sign-in. The gateway uses them to refresh an expired
connection. Both Deployments read the same Secrets. Empty names render nothing.
*/}}
{{- define "clawql-mcp.managedOAuthClientEnv" -}}
{{- $managed := .Values.dashboard.managed | default dict -}}
{{- include "clawql-mcp.managedOptionalSecretEnv" (dict "secret" ($managed.oauthGoogleClientIdExistingSecret | default dict) "envName" "CLAWQL_OAUTH_GOOGLE_CLIENT_ID" "defaultKey" "oauthGoogleClientId") }}
{{- include "clawql-mcp.managedOptionalSecretEnv" (dict "secret" ($managed.oauthGoogleClientSecretExistingSecret | default dict) "envName" "CLAWQL_OAUTH_GOOGLE_CLIENT_SECRET" "defaultKey" "oauthGoogleClientSecret") }}
{{- include "clawql-mcp.managedOptionalSecretEnv" (dict "secret" ($managed.oauthSlackClientIdExistingSecret | default dict) "envName" "CLAWQL_OAUTH_SLACK_CLIENT_ID" "defaultKey" "oauthSlackClientId") }}
{{- include "clawql-mcp.managedOptionalSecretEnv" (dict "secret" ($managed.oauthSlackClientSecretExistingSecret | default dict) "envName" "CLAWQL_OAUTH_SLACK_CLIENT_SECRET" "defaultKey" "oauthSlackClientSecret") }}
{{- include "clawql-mcp.managedOptionalSecretEnv" (dict "secret" ($managed.oauthMicrosoftClientIdExistingSecret | default dict) "envName" "CLAWQL_OAUTH_MICROSOFT_CLIENT_ID" "defaultKey" "oauthMicrosoftClientId") }}
{{- include "clawql-mcp.managedOptionalSecretEnv" (dict "secret" ($managed.oauthMicrosoftClientSecretExistingSecret | default dict) "envName" "CLAWQL_OAUTH_MICROSOFT_CLIENT_SECRET" "defaultKey" "oauthMicrosoftClientSecret") }}
{{- end }}

{{/*
Locked audit copy for the managed profile. Both the console and the gateway
write WORM entries, so both Deployments render this fragment when
dashboard.managed.wormRemote is set.
*/}}
{{- define "clawql-mcp.managedWormRemoteEnv" -}}
{{- $managed := .Values.dashboard.managed | default dict -}}
{{- $remote := trim ($managed.wormRemote | default "") | lower -}}
{{- if $remote }}
- name: CLAWQL_WORM_REMOTE
  value: {{ $remote | quote }}
{{- if eq $remote "s3" }}
- name: CLAWQL_WORM_S3_BUCKET
  value: {{ trim ($managed.wormS3Bucket | default "") | quote }}
{{- $endpoint := trim ($managed.wormS3Endpoint | default "") }}
{{- if $endpoint }}
- name: CLAWQL_WORM_S3_ENDPOINT
  value: {{ $endpoint | quote }}
{{- end }}
{{- $region := trim ($managed.wormS3Region | default "") }}
{{- if $region }}
- name: CLAWQL_WORM_S3_REGION
  value: {{ $region | quote }}
{{- end }}
{{- $lock := trim ($managed.wormS3ObjectLock | default "compliance") }}
- name: CLAWQL_WORM_S3_OBJECT_LOCK
  value: {{ $lock | quote }}
- name: CLAWQL_WORM_S3_OBJECT_LOCK_DAYS
  value: {{ (trim (($managed.wormS3ObjectLockDays | default 365) | toString)) | quote }}
{{- $forcePath := $managed.wormS3ForcePathStyle | default false }}
{{- if or (eq ($forcePath | toString) "true") (eq ($forcePath | toString) "1") }}
- name: CLAWQL_WORM_S3_FORCE_PATH_STYLE
  value: "1"
{{- end }}
{{- $lockOn := not (has (lower $lock) (list "0" "off" "false" "none" "")) }}
{{- $verifyRaw := $managed.wormS3VerifyObjectLock }}
{{- $verifyOff := or (eq ($verifyRaw | toString) "false") (eq ($verifyRaw | toString) "0") }}
{{- if and $lockOn (not $verifyOff) }}
- name: CLAWQL_WORM_S3_VERIFY_OBJECT_LOCK
  value: "1"
{{- else if and (not $lockOn) (or (eq ($verifyRaw | toString) "true") (eq ($verifyRaw | toString) "1")) }}
- name: CLAWQL_WORM_S3_VERIFY_OBJECT_LOCK
  value: "1"
{{- end }}
{{ include "clawql-mcp.managedOptionalSecretEnv" (dict "secret" ($managed.wormS3AccessKeyIdExistingSecret | default dict) "envName" "CLAWQL_WORM_S3_ACCESS_KEY_ID" "defaultKey" "wormS3AccessKeyId") }}
{{ include "clawql-mcp.managedOptionalSecretEnv" (dict "secret" ($managed.wormS3SecretAccessKeyExistingSecret | default dict) "envName" "CLAWQL_WORM_S3_SECRET_ACCESS_KEY" "defaultKey" "wormS3SecretAccessKey") }}
{{- end }}
{{- end }}
{{- end }}

{{/* Hosted console Vault address. Empty managed.vaultAddr uses the in-cluster Vault service. */}}
{{- define "clawql-mcp.dashboardManagedVaultAddr" -}}
{{- $managed := .Values.dashboard.managed | default dict -}}
{{- $addr := trim ($managed.vaultAddr | default "") -}}
{{- if not $addr -}}
{{- $addr = include "clawql-mcp.vaultServiceUrl" . -}}
{{- end -}}
{{- $addr -}}
{{- end }}

{{- define "clawql-mcp.dashboardManagedVaultPort" -}}
{{- $parsed := urlParse (include "clawql-mcp.dashboardManagedVaultAddr" .) -}}
{{- $port := 8200 -}}
{{- if $parsed.port -}}
{{- $port = $parsed.port | int -}}
{{- else if eq ($parsed.scheme | default "") "https" -}}
{{- $port = 443 -}}
{{- end -}}
{{- $port -}}
{{- end }}

{{/*
Annotations of a public ingress (console, gateway), with dashboard.managed.cloudflareIngress
added. Call with (dict "root" $ "ingress" <values of the ingress> "name" <its values path>).
*/}}
{{- define "clawql-mcp.publicIngressAnnotations" -}}
{{- $annotations := deepCopy (.ingress.annotations | default dict) }}
{{- $managed := .root.Values.dashboard.managed | default dict }}
{{- $cloudflare := $managed.cloudflareIngress | default dict }}
{{- $originPull := $cloudflare.originPull | default dict }}
{{- $caSecret := trim ($originPull.caSecret | default "") }}
{{- $mode := $originPull.mode | default "" }}
{{- $added := dict }}
{{- if $cloudflare.allowlist }}
{{- $ranges := list }}
{{- range .root.Files.Lines "files/cloudflare-ip-ranges.txt" }}
{{- $line := trim . }}
{{- if and $line (not (hasPrefix "#" $line)) }}
{{- $ranges = append $ranges $line }}
{{- end }}
{{- end }}
{{- if not $ranges }}
{{- fail "files/cloudflare-ip-ranges.txt has no address ranges" }}
{{- end }}
{{- $_ := set $added "nginx.ingress.kubernetes.io/whitelist-source-range" (join "," $ranges) }}
{{- end }}
{{- if or $caSecret $mode }}
{{- if not (and $caSecret (has $mode (list "check" "enforce"))) }}
{{- fail "dashboard.managed.cloudflareIngress.originPull needs caSecret, and mode check or enforce" }}
{{- end }}
{{- if not .ingress.tls }}
{{- fail (printf "dashboard.managed.cloudflareIngress.originPull needs %s.tls: a client certificate is only checked on TLS connections" .name) }}
{{- end }}
{{- $_ := set $added "nginx.ingress.kubernetes.io/auth-tls-secret" (contains "/" $caSecret | ternary $caSecret (printf "%s/%s" .root.Release.Namespace $caSecret)) }}
{{- $_ := set $added "nginx.ingress.kubernetes.io/auth-tls-verify-client" (eq $mode "enforce" | ternary "on" "optional_no_ca") }}
{{- /* Plain HTTP has no client certificate, so it must never reach the pods, whatever the controller's default is. */}}
{{- $_ := set $added "nginx.ingress.kubernetes.io/force-ssl-redirect" "true" }}
{{- end }}
{{- if $added }}
{{- /* Settings that protect nothing must not look as if they did. */}}
{{- if not $managed.enabled }}
{{- fail "dashboard.managed.cloudflareIngress needs dashboard.managed.enabled=true" }}
{{- end }}
{{- if not (contains "nginx" (.ingress.className | default "")) }}
{{- fail (printf "dashboard.managed.cloudflareIngress only works with ingress-nginx, but %s.className is %q" .name (.ingress.className | default "")) }}
{{- end }}
{{- range $key, $_ := $added }}
{{- if hasKey $annotations $key }}
{{- fail (printf "%s is set by dashboard.managed.cloudflareIngress; remove it from the ingress annotations" $key) }}
{{- end }}
{{- end }}
{{- end }}
{{- with merge $added $annotations }}
{{- toYaml . }}
{{- end }}
{{- end -}}
