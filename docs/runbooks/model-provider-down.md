# Runbook: Model Provider Down

## Alerts Covered

- `ClawQLChatFailing` (`severity: critical`)

## Symptoms

- Elevated failure rate on `clawql_agent_turns_total{outcome=~"error|timeout"}` (especially `turn_type="cloud_model"` or `turn_type="stream"`).
- Users see stalled or failed chat replies across multiple organizations.

## Immediate Triage (First 5 Minutes)

1. Identify which `turn_type` is failing from Prometheus:
   ```promql
   sum by (turn_type, outcome) (rate(clawql_agent_turns_total[5m]))
   ```
2. Determine whether the outage is isolated to one upstream model provider (OpenAI, Anthropic, Google) or affects all chat turns:
   - Check upstream provider status pages.
   - Check console logs for upstream HTTP `429` / `500` / `502` / `503` / `529` status codes (remember: customer prompts and replies are never logged).
   ```bash
   kubectl -n clawql logs -l app.kubernetes.io/component=dashboard --tail=150 | grep -E "inference|cloud_model|upstream|timeout"
   ```
3. Check whether Vault secret resolution is failing (customers bring their own AI keys stored in Vault; if Vault is sealed, all cloud-model turns fail together — see [`docs/runbooks/vault-sealed.md`](./vault-sealed.md)).
4. Check egress NetworkPolicy / DNS / NAT gateway from console pods if all external model hosts time out simultaneously.

## Mitigation and Recovery

- **Case A: Single upstream model provider outage**
  1. Update the independent Status Page under **Chat** to **Degraded Performance** naming the affected upstream provider.
  2. Advise affected customers that they can switch their thread model to another configured provider or local runner model while the upstream provider recovers.
  3. Verify circuit breakers / timeouts fail fast so console worker pools and streaming slots do not exhaust memory.
- **Case B: Vault or connection-secret prefetch failure**
  1. Check `clawql_dependency_up{dependency="vault"}`. If `0`, execute [`docs/runbooks/vault-sealed.md`](./vault-sealed.md).
  2. Check Postgres `Connections/secrets-generation.json` reachability (`clawql_dependency_up{dependency="postgres"}`).
- **Case C: Console or gateway regression**
  1. Compare error rate against last deploy timestamp. If correlated, execute [`docs/runbooks/bad-deploy.md`](./bad-deploy.md).

## Verification

1. Run a synthetic chat turn on the staging/ops canary org and confirm streaming SSE completes with `outcome="ok"`.
2. Confirm `rate(clawql_agent_turns_total{outcome=~"error|timeout"}[5m]) / rate(clawql_agent_turns_total[5m])` drops below threshold and `ClawQLChatFailing` clears.
3. Return **Chat** on the independent Status Page to **Operational**.

## Post-Incident Follow-Up

- Verify no partial/stuck turns remained in `working` state past timeout reconciliation (`reconcileOrphanAgentChatSessionsEffect`).
