# Runbook: Leaked Key

## Alerts Covered

- Manual security report / secret scanner hit (trufflehog / gitleaks)
- `ClawQLCrossOrgRefusalDetected` (`severity: critical`) when paired with unexpected API key traffic

## Scope

Covers compromise or suspected exposure of ANY of the following:

- Customer-issued Ontologiql API keys (`Auth/api-keys.json` in `clawql_state`)
- Customer provider secrets / OAuth tokens (HashiCorp Vault KV v2)
- Runner pairing tokens (`runners.json`)
- Platform signing / encryption secrets (`CLAWQL_CONNECTION_SECRETS_KEY`, `CLAWQL_SUPABASE_JWT_SECRET`, `STRIPE_WEBHOOK_SECRET`, `CLAWQL_BACKUP_ENCRYPTION_KEY`, `CLAWQL_ERASURE_TOMBSTONES_KEY`, `CLAWQL_METRICS_SCRAPE_TOKEN`)

## Immediate Containment (First 10 Minutes — Do NOT Paste Secrets in Tickets or Logs)

1. **Identify key type and blast radius** using only key IDs / hashes / prefixes (never raw key material).
2. **Revoke immediately:**
   - **Customer API key:** Revoke in Console **API Keys** (or via Postgres `clawql_state` `Auth/api-keys.json` through the management API). Every gateway replica reloads `Auth/api-keys.json` immediately on next check.
   - **Customer provider secret / OAuth token:** Rotate or delete in Console **Connections** (or Vault KV v2). Deletion/rotation atomically bumps `Connections/secrets-generation.json` in Postgres, immediately invalidating in-memory `cache` and `vaultSecrets` on **every** console and gateway replica without waiting for TTL expiry. Also revoke the leaked credential directly at the upstream provider (GitHub, OpenAI, Anthropic, Stripe, Google, etc.).
   - **Runner token:** Revoke the affected runner in Console **Runners** (`DELETE /api/managed/runners`); all subsequent `/api/runner/v1/*` calls return `401` immediately across all replicas.
   - **Platform secret (JWT secret, webhook secret, scrape token):**
     1. Generate a new 32-byte random secret in Vault.
     2. Sync via External Secrets Operator (`kubectl -n clawql annotate externalsecret <name> force-sync=$(date +%s) --overwrite`).
     3. Rolling-restart console and gateway deployments (`kubectl -n clawql rollout restart deploy/clawql-mcp-dashboard deploy/clawql-mcp`).
   - **Encryption key (`CLAWQL_CONNECTION_SECRETS_KEY` / `CLAWQL_BACKUP_ENCRYPTION_KEY`):**
     1. Rotate via key-versioned re-encryption procedure; do NOT overwrite the old key before re-encrypting dependent ciphertexts, and invalidate all derived sessions/tokens.
3. **Preserve forensic evidence:**
   - Query `clawql_audit_chain` (append-only, hash-chained) for the compromised key ID / actor window to determine every action taken while the key was exposed.
   - Verify chain integrity (`verifyManagedAuditChainEffect` / `clawql_audit_chain_check_ok == 1`).

## Verification

1. Attempt an authenticated call with the revoked key/token (from an isolated test client) and confirm `401` / `403` on **both** console and gateway replicas.
2. Confirm `Connections/secrets-generation.json` incremented if a connection secret was rotated.
3. Confirm no leaked key remains in git history, CI logs, container images, or environment dumps (`gitleaks` / `trufflehog` clean).

## Post-Incident Follow-Up

- Notify affected organization owners with exact UTC timestamps and audit trail summary (if customer key or tenant data was accessed).
- If unauthorized tenant data access occurred or cannot be ruled out, escalate immediately to [`docs/runbooks/suspected-data-leak.md`](./suspected-data-leak.md).
