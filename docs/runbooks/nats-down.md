# Runbook: NATS Down

## Alerts Covered

- `ClawQLNatsDown` (`severity: critical`)
- `ClawQLDocumentQueueStalled` (`severity: warning`)

## Symptoms

- `clawql_dependency_up{dependency="nats"} == 0`.
- Background intelligent document processing (IDP) event ingestion, NATS JetStream consumers (`nats-worker`, `nats-agent-bridge`), or webhook-triggered inbox processing stops advancing.
- `clawql_document_jobs_oldest_waiting_age_seconds` rises above 600 seconds (10 minutes).

## Immediate Triage (First 5 Minutes)

1. Check NATS pod / cluster status and JetStream monitoring endpoint:
   ```bash
   kubectl -n clawql get pods -l app.kubernetes.io/component=nats
   kubectl -n clawql logs -l app.kubernetes.io/component=nats --tail=100
   ```
2. Check NATS TLS endpoint reachability (`CLAWQL_NATS_URL` must use `tls://` or `wss://` in hosted production) and credentials secret (`dashboard.managed.natsExistingSecret`).
3. Check NATS JetStream disk utilization and stream health:
   ```bash
   nats --server "$CLAWQL_NATS_URL" server check jetstream
   nats --server "$CLAWQL_NATS_URL" stream ls
   nats --server "$CLAWQL_NATS_URL" consumer ls
   ```
4. Check worker pods (`nats-worker`, `nats-agent-bridge`) and KEDA autoscaler status if queues are growing while NATS itself is reachable.

## Mitigation and Recovery

- **Case A: NATS server crashed or lost quorum**
  1. Check PVC free space (`clawql_disk_usage_ratio`) — JetStream halts writes if its filestore disk fills. Expand the PVC if usage > 80%.
  2. Restart failed NATS replica(s) one at a time to restore RAFT quorum:
     ```bash
     kubectl -n clawql rollout status statefulset/clawql-mcp-nats
     ```
- **Case B: TLS certificate or NATS auth credential expired**
  1. Check `clawql_tls_cert_expiry_seconds` and renew the NATS TLS secret via cert-manager / Vault PKI.
  2. Rotate NATS credentials in Vault/ESO if auth errors appear in worker logs, then restart consumer deployments.
- **Case C: Consumer wedged / redelivery storm**
  1. Inspect consumer `Ack Pending` and `Num Redelivered`:
     ```bash
     nats --server "$CLAWQL_NATS_URL" consumer info <STREAM> <CONSUMER>
     ```
  2. Restart `nats-worker` / `nats-agent-bridge` deployments:
     ```bash
     kubectl -n clawql rollout restart deploy/clawql-mcp-nats-worker deploy/clawql-mcp-nats-agent-bridge
     ```
  3. Confirm idempotency / once-only event deduplication (EVT-06) prevents duplicate side effects during replay.

## Verification

1. Confirm `clawql_dependency_up{dependency="nats"} == 1`.
2. Confirm `clawql_document_jobs_waiting` drains and `clawql_document_jobs_oldest_waiting_age_seconds < 600`.
3. Confirm `ClawQLNatsDown` and `ClawQLDocumentQueueStalled` clear in Alertmanager.

## Post-Incident Follow-Up

- Verify JetStream consumer `max_deliver` and dead-letter handling captured any poison messages without dropping valid jobs.
