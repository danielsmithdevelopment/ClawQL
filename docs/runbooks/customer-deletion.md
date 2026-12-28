# Runbook: Customer Deletion Request

## Alerts Covered

- Operational SOP triggered by a customer organization owner requesting account/data erasure (GDPR / CCPA / contractual deletion) or automated 90-day post-cancellation retention expiry (T33 / T35).

## Core Invariants (T32 & T35)

1. **Deleted customers must stay deleted** — even after a disaster-recovery restore from an older backup.
2. Every deletion MUST record an encrypted out-of-band erasure tombstone at `CLAWQL_ERASURE_TOMBSTONES_PATH` (mounted on the dedicated RWX PVC outside `CLAWQL_HOME`, encrypted with `CLAWQL_ERASURE_TOMBSTONES_KEY`) AND mirror a snapshot to the backup bucket.
3. Customer data must be erased across **every** store listed in the data store registry (Postgres `clawql_state`, `clawql_document_jobs`, `clawql_document_staging`, `clawql_preview_frames`, `CLAWQL_HOME/orgs/<orgId>/{Memory,Documents}`, Vault KV v2 customer secrets, runner tokens, and API keys).

## Step-by-Step Procedure

1. **Authenticate and verify requester authority:**
   - Confirm the request comes from a verified organization owner (fresh sign-in / out-of-band verification if submitted via support ticket).
   - Confirm whether the customer needs a final data export first (Console **Data Export**, valid 24 hours).
2. **Initiate deletion through the managed deletion workflow:**
   - Have the owner trigger **Delete Organization** in Console settings (or run the authorized org-deletion job via `clawql-payments` / `org-delete`).
   - Verify the deletion job records progress across all stores:
     - Revokes all issued API keys (`Auth/api-keys.json`) and runner tokens (`runners.json`)
     - Deletes customer provider secrets from HashiCorp Vault KV v2 and bumps `Connections/secrets-generation.json` so all replicas immediately purge in-memory caches
     - Deletes Postgres rows for `org_id` in `clawql_state`, `clawql_document_jobs`, `clawql_document_staging`, and `clawql_preview_frames`
     - Deletes `orgs/<orgId>/Memory`, `orgs/<orgId>/Documents`, and temporary `.exports`
     - Writes the erasure tombstone entry to `CLAWQL_ERASURE_TOMBSTONES_PATH` and `clawql_erasure_tombstones`
3. **Verify zero residual customer data:**
   ```sql
   SELECT COUNT(*) FROM clawql_state WHERE org_id = '<orgId>';
   SELECT COUNT(*) FROM clawql_document_jobs WHERE org_id = '<orgId>';
   SELECT COUNT(*) FROM clawql_document_staging WHERE org_id = '<orgId>';
   SELECT COUNT(*) FROM clawql_preview_frames WHERE org_id = '<orgId>';
   ```
   All four queries must return `0`.
   Confirm Vault path for `<orgId>` returns `404` / empty metadata.
4. **Verify tombstone persistence & backup replay readiness:**
   - Confirm the tombstone entry exists in `CLAWQL_ERASURE_TOMBSTONES_PATH` and run a dry-run/verify check:
     ```bash
     npx tsx scripts/ops/apply-erasure-tombstones.ts --dry-run
     ```
   - Trigger or verify the next daily backup (`scripts/ops/backup-daily-job.sh`) mirrors `tombstones/snapshots/tombstones-*.json` to the backup bucket.
5. **Confirm completion to the customer:**
   - Send written confirmation with the UTC completion timestamp and deletion job ID (no customer content or secrets in the email).

## Backup & Restore Guarantee

- Existing immutable backups (35-day Object Lock) age out on schedule; if a disaster recovery restore EVER replays a snapshot taken prior to this deletion, `scripts/ops/backup-restore-from-bucket.sh` automatically runs `scripts/ops/apply-erasure-tombstones.ts` before services open to traffic, ensuring the deleted org stays deleted.

## Post-Completion Audit

- Retain only the legally required deletion receipt / tombstone ID and non-content audit record proving erasure completed.
