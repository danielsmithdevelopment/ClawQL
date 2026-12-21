# ClawQL IDP Helm (umbrella chart)

**Tracking:** [#255](https://github.com/danielsmithdevelopment/ClawQL/issues/255)

Install a **k3s-friendly** intelligent document processing stack without forking the lean [`manifests/charts/clawql-mcp`](../../manifests/charts/clawql-mcp) chart.

## When to use which chart

| Chart            | Footprint            | Use case                                                  |
| ---------------- | -------------------- | --------------------------------------------------------- |
| **`clawql-mcp`** | Minimal → custom     | Production Agentic Gateway, pick your own optional stacks |
| **`clawql-idp`** | Opinionated full lab | Local IDP + OpenClaw + document pipeline + Argo MCP hooks |

The umbrella chart is a **values wrapper** — all Kubernetes objects still render from `clawql-mcp` templates.

## Quick install (full profile)

```bash
helm dependency update manifests/charts/clawql-idp

helm upgrade --install clawql-idp manifests/charts/clawql-idp \
  -f manifests/charts/clawql-idp/values-idp-full.yaml \
  --namespace clawql --create-namespace \
  --set clawql-mcp.envFromSecret=clawql-provider-env
```

Create `clawql-provider-env` with tokens your profile needs (`PAPERLESS_API_TOKEN`, `CLAWQL_SLACK_TOKEN`, etc.) — see [configuration](../readme/configuration.md).

## Node sizing (MS-A2 class)

| Profile                       | RAM       | CPU | Notes                                                                               |
| ----------------------------- | --------- | --- | ----------------------------------------------------------------------------------- |
| Lean (`values.yaml`)          | 4 GiB     | 2   | MCP + vault only                                                                    |
| Full (`values-idp-full.yaml`) | 12–16 GiB | 4+  | Onyx + Flink + document pipeline; use `deploymentStrategy: Recreate` on single-node |

## What the full profile enables

Under `clawql-mcp:` in `values-idp-full.yaml`:

- **Document pipeline** — native archive + Docling (layout, sole default converter). Paperless and Nextcloud stay off unless an operator opts in. The full profile still re-enables Tika/Gotenberg/Stirling for lab coverage (upstream default is off — see [purge inventory spec](../releases/8.0.0-purge-inventory-spec-v0.1.md))
- **OpenClaw + dashboard** — Agent Chat bridge
- **Workflow + Argo CD MCP** — `enableWorkflow`, `enableArgoCd` (RBAC only; controllers are BYO)
- **NATS JetStream** + **document workers** — publish + `nats.worker.idpPipeline` / `coneshareFollowup` (see [nats-idp-e2e.md](../runbooks/nats-idp-e2e.md))
- **Ouroboros Postgres**
- **Prometheus** — `metrics.serviceMonitor` for kube-prometheus-stack

## BYO (install separately)

| Component              | ClawQL integration         | Docs                                                                                                   |
| ---------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------ |
| Argo Workflows ≥ 3.4.0 | `workflow` MCP tool        | [`infra/gitops/argo-workflows/README.md`](../../infra/gitops/argo-workflows/README.md)                 |
| Argo CD                | `argocd` MCP tool          | [`docs/mcp/argocd-tool.md`](../mcp/argocd-tool.md)                                                     |
| Langfuse               | Agent/LLM traces (sidecar) | [`docs/observability/idp-trace-and-metrics-guide.md`](../observability/idp-trace-and-metrics-guide.md) |
| Label Studio           | HITL MCP + webhook         | [`docs/mcp/hitl-label-studio.md`](../mcp/hitl-label-studio.md)                                         |
| kube-prometheus-stack  | Scrapes `/metrics`         | [`docs/observability/README.md`](../observability/README.md)                                           |

## Observability smoke

After install:

1. `kubectl port-forward svc/clawql-mcp-http 8080:8080 -n clawql`
2. `curl -s localhost:8080/metrics | head`
3. Import [`docs/grafana/clawql-idp-observability.json`](../grafana/clawql-idp-observability.json) into Grafana

## Related

- [NATS IDP e2e enablement](../runbooks/nats-idp-e2e.md)
- [OpenClaw IDP skill profile](../openclaw/openclaw-idp-skill-profile.md)
- [ClawQL-Agent IDP NATS contract](../openclaw/clawql-agent-idp-nats.md) ([#128](https://github.com/danielsmithdevelopment/ClawQL/issues/128))
- [Slack-first IDP runbook](../openclaw/slack-first-idp-runbook.md) ([#256](https://github.com/danielsmithdevelopment/ClawQL/issues/256))
- [Agent → PR → Argo CD](../gitops/agent-pr-argocd-pipeline.md) ([#258](https://github.com/danielsmithdevelopment/ClawQL/issues/258))
