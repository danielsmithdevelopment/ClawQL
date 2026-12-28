# Runbook: Vault Sealed

## Alerts Covered

- `ClawQLVaultDownOrSealed` (`severity: critical`)
- `ClawQLChatFailing` (`severity: critical`)

## Symptoms

- `clawql_dependency_up{dependency="vault"} == 0`.
- `GET $VAULT_ADDR/v1/sys/health` returns HTTP `503` (sealed), `501` (uninitialized), or times out.
- Console and gateway fail closed when resolving customer provider keys / OAuth connection secrets (`org-connection-secrets.ts` refuses to serve unverified or stale bundles on Vault/Postgres failure).

## Immediate Triage (First 5 Minutes)

1. Check Vault seal and HA status:
   ```bash
   kubectl -n vault exec vault-0 -- vault status
   curl -sS -i "$VAULT_ADDR/v1/sys/health" | head -n 15
   ```
2. Determine why Vault sealed:
   - Check recent Vault pod restarts, node preemptions, or KMS auto-unseal permission errors:
   ```bash
   kubectl -n vault logs vault-0 --tail=150 | grep -iE "seal|kms|unseal|raft|error"
   ```
3. Verify KMS auto-unseal key accessibility (AWS KMS / GCP Cloud KMS / Azure Key Vault IAM role & network egress).
4. Update the independent Status Page (**Chat**, **Gateway**) to **Degraded Performance** or **Major Outage** if Vault remains sealed for more than 2 minutes.

## Mitigation and Recovery

- **Case A: Auto-unseal (KMS) transient failure**
  1. Restore IAM / KMS network reachability or key policy.
  2. Restart the sealed standby/active Vault pod one pod at a time so auto-unseal runs cleanly:
     ```bash
     kubectl -n vault delete pod vault-0
     kubectl -n vault exec vault-0 -- vault status
     ```
- **Case B: Shamir manual unseal required**
  1. Coordinate quorum key holders (never paste unseal keys into chat, tickets, or logs).
  2. Each key holder enters their unseal share interactively on the Vault pod until `Sealed: false`:
     ```bash
     kubectl -n vault exec -it vault-0 -- vault operator unseal
     ```
  3. Repeat on standby Vault replicas (`vault-1`, `vault-2`).
- **Case C: Kubernetes auth mount / gateway Vault login failure**
  1. Verify Kubernetes auth role `clawql-gateway` (`gatewayVault.kubernetesAuth`) and ServiceAccount JWT audience:
     ```bash
     kubectl -n vault exec vault-0 -- vault read auth/kubernetes/role/clawql-gateway
     ```
  2. Verify External Secrets Operator (ESO) `SecretStore` / `ExternalSecret` sync status (`kubectl -n clawql get externalsecrets`).

## Verification

1. Confirm `vault status` shows `Initialized: true` and `Sealed: false` across all Vault pods.
2. Confirm `GET $VAULT_ADDR/v1/sys/health` returns `200` (active) / `429` (standby).
3. Confirm `clawql_dependency_up{dependency="vault"} == 1` on both gateway `/metrics` and console `/api/metrics`.
4. Confirm a canary connection-secret resolution and chat turn succeed, then set Status Page back to **Operational**.

## Post-Incident Follow-Up

- Audit why Vault sealed and confirm automated daily Raft snapshots (`scripts/ops/backup-daily-job.sh`) are green.
