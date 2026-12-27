# Restore drill (managed / self-hosted — T32)

**Status:** Operator runbook & automated weekly CI verification — 2026-12-26  
**T32 completion gate:** T32 stays **open** until a restore drill restores a real nightly backup from the operator-configured production `backups.destination` bucket (this PR verifies the end-to-end backup, encryption, restore, audit-chain, and tombstone-replay machinery in CI and ships the Helm CronJob templates off by default).  
**Pairs with:** [Disaster recovery curriculum §28](../security/security-best-practices-series/28-disaster-recovery-business-continuity.md), [Quarterly security checklist](../security/security-best-practices-series/25-quarterly-security-review-checklist.md), [SOC 2 Type II readiness packaging](../security/soc2-type2-readiness-packaging.md) (A1 availability evidence), [`docs/ops/backup-restore-drill.md`](../ops/backup-restore-drill.md)

A backup you have never restored is a hope. The end-to-end drill runs automatically **every week in CI** (`.github/workflows/backup-restore-drill.yml`, Mondays 06:00 UTC, plus on PRs modifying backup/erasure paths) and fails loudly on any regression.

## Backup Coverage & Retention Policy (All Launch Stores)

| Store / Artifact                                                                   | Source location / table                                                                                             | Backup cadence & target retention                                          | Encryption & immutability                                                                               |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Postgres state (`clawql_state`, `clawql_document_jobs`, `clawql_document_staging`) | Managed Postgres 16 (roles, owners, ACLs, forced RLS, tenant & system policies)                                     | Continuous WAL archiving (**14-day PITR**) + **daily copy kept 35 days**   | Provider KMS + AES-256-GCM off-host bundle in separate account/region with Object Lock                  |
| Postgres audit chain (`clawql_audit_chain`)                                        | Managed Postgres 16 (forced RLS, tenant policy, `BEFORE UPDATE`/`DELETE` abort triggers)                            | Same continuous **14-day PITR** + **35-day daily** dump (included with DB) | Encrypted at rest; append-only triggers preserved across `pg_dump` / `psql` restore                     |
| Notes & uploaded documents                                                         | `$CLAWQL_HOME/orgs/<id>/Memory/...`, `$CLAWQL_HOME/orgs/<id>/Documents/...`                                         | **Daily copy** (kept 35 days)                                              | AES-256-GCM off-host archive (`backup-bundle-crypto.mjs`) + cross-account/region Object Lock            |
| Vault secrets / Raft snapshot                                                      | HashiCorp Vault (`vault operator raft snapshot save`) or `$CLAWQL_HOME/vault/`                                      | **Daily copy** (kept 35 days)                                              | Encrypted at rest (Vault Raft snapshots are pre-encrypted; file vault encrypted via AES-256-GCM)        |
| NATS JetStream config & streams                                                    | NATS JetStream store (`CLAWQL_DRILL_NATS_STORE_DIR`) / stream manifests                                             | **Daily copy** (kept 35 days)                                              | AES-256-GCM off-host archive                                                                            |
| Console & org settings                                                             | `$CLAWQL_HOME/Dashboard/settings.json`, `orgs/<id>/Dashboard/settings.json`                                         | **Daily copy** (included in Postgres + home bundle)                        | AES-256-GCM off-host archive                                                                            |
| WORM / audit trail & support impersonation JSONL                                   | `clawql-audit` backends / S3 Object Lock, `support-impersonation-audit.jsonl`                                       | Continuous WORM / daily sync                                               | S3/R2 Object Lock (COMPLIANCE/GOVERNANCE) + hash-chain verified                                         |
| Out-of-band erasure tombstones (separate from snaps)                               | Postgres `clawql_erasure_tombstones` (shared across replicas) + out-of-band mirror `CLAWQL_ERASURE_TOMBSTONES_PATH` | Recorded **before** erasing org/note (fail closed); mirrored out-of-band   | AES-256-GCM (`clawql-tombstones-enc-v1`); hosted mode refuses to start if unset or inside `CLAWQL_HOME` |

### Cross-Account / Cross-Region & Object Lock Configuration (Operator Provisioned)

The repository provides encryption, restore, verification, and CI drill tooling; **cloud accounts, KMS keys, and immutable backup buckets are provisioned by the operator** (no production cloud backup account is pre-provisioned by CI). Configure your production target as follows before launch:

1. **Managed Postgres (14-day PITR + 35-day daily):**
   - Enable continuous WAL archiving / automated backups with a **14-day PITR window** (e.g., AWS RDS `BackupRetentionPeriod: 35` + PITR continuous WAL shipping, Cloud SQL PITR 14 days + 35 daily backups, or CNPG Barman WAL archive to S3 with 14-day PITR + 35-day base-backup retention).
   - Take daily logical dumps (`pg_dumpall --roles-only --no-role-passwords` verified for all required `clawql_state_*` roles + `pg_dump --format=plain` preserving owners, ACLs, forced RLS, policies, and append-only triggers) using a dedicated **non-superuser** backup role (`NOSUPERUSER BYPASSRLS` + `GRANT pg_read_all_data`, never `postgres` superuser — kept strictly separate from runtime `clawql_state_app` / `clawql_state_system_login`, which remain `NOSUPERUSER NOBYPASSRLS`):
     ```sql
     CREATE ROLE clawql_backup_reader LOGIN PASSWORD '<from-vault>' NOSUPERUSER BYPASSRLS NOCREATEDB NOCREATEROLE;
     GRANT CONNECT ON DATABASE clawql_state TO clawql_backup_reader;
     GRANT USAGE ON SCHEMA public TO clawql_backup_reader;
     REVOKE CREATE ON SCHEMA public FROM clawql_backup_reader;
     GRANT pg_read_all_data TO clawql_backup_reader;
     ```
2. **Separate Account / Region & Deletion Protection:**
   - Replicate encrypted off-host bundles (`*.tar.gz.enc` + `.sha256`) to a **dedicated backup cloud account** in a **secondary region**.
   - Enable **S3 Object Lock** (or equivalent immutable bucket retention lock, 35-day minimum retention) so compromised production credentials cannot delete or overwrite historical backups.
   - Store `CLAWQL_BACKUP_ENCRYPTION_KEY` and `CLAWQL_ERASURE_TOMBSTONES_KEY` in a separate KMS / Vault path outside the backup bucket itself.
3. **Scheduled Helm Backup CronJob (`backups.enabled: false` by default) & Dedicated Signed Backup Image:**
   - `docker/Dockerfile.backup` builds a small dedicated Alpine image (`ghcr.io/danielsmithdevelopment/clawql-backup`) containing `bash`, `postgresql16-client`, Node 22, compiled `clawql-core`, and `scripts/ops/` running as non-root uid `1000`. `.github/workflows/deploy-console.yml` builds, Trivy-scans, pushes, Cosign v2 signs, and deploys it by immutable digest (`backups.image.digest`).
   - `manifests/charts/clawql-mcp/templates/backup-cronjob.yaml` runs `scripts/ops/backup-daily-job.sh`, which checks Postgres PITR (`scripts/ops/check-postgres-pitr.sh`, verifying `wal_level` + `archive_mode`), verifies bucket deletion protection (`scripts/ops/verify-backup-bucket-lock.mjs`, supporting **both** S3 Object Lock `GetObjectLockConfiguration` and Cloudflare R2 bucket lock rules API), builds the AES-256-GCM encrypted bundle, uploads it + `.sha256` to `CLAWQL_BACKUP_BUCKET`, immediately downloads it back, and verifies SHA-256 byte-for-byte.
   - Helm refuses to render `dashboard.managed.enabled=true` or `backups.enabled=true` if `erasureTombstonesExistingClaim` is empty (no `emptyDir` fallback) **or** if `erasureTombstonesClaimAccessMode` is not `ReadWriteMany` (RWX) — console, gateway, and the daily backup CronJob all mount this shared PVC across nodes, so production clusters MUST back it with an RWX storage class (e.g., AWS EFS, GCP Filestore, Azure Files, or CephFS). Both console and gateway Deployments receive `CLAWQL_BACKUPS_ENABLED=1`, `CLAWQL_BACKUP_BUCKET`, credentials `envFrom`, and `CLAWQL_BACKUP_ENCRYPTION_KEY` (`secretKeyRef`) when `backups.enabled=true`, and refuse to start if any required bucket setting is missing.
   - CI job `backup-image-minio-e2e` (`.github/workflows/backup-restore-drill.yml` → `scripts/ops/backup-minio-docker-e2e.sh`) builds the real `docker/Dockerfile.backup` image, backs up Postgres 16 (PITR enabled) using the dedicated **non-superuser** `BYPASSRLS` login (`clawql_backup_reader`, asserting `rolsuper=f, rolbypassrls=t`) to an S3-compatible Object Lock store (`localstack/localstack:4.3.0`, 35-day `GOVERNANCE` retention), destroys the source Postgres container, boots a **second completely empty Postgres 16 server** (0 pre-existing `clawql_*` roles), restores passwordless roles + database + home solely from the bucket, replays tombstones from the bucket, and verifies surviving data/audit chain plus erasure of org, note, `Documents/<sha256>.pdf` original, and `Documents/pages/<sha256>/` page pictures.
4. **Weekly CI Alerting:**
   - Configure the GitHub Actions repository secret `BACKUP_DRILL_ALERT_WEBHOOK_URL` so any failure in `.github/workflows/backup-restore-drill.yml` posts an immediate alert to the on-call channel in addition to failing the workflow status.

## Deleted Customers Must Stay Deleted (Post-Restore Tombstone Replay)

Restoring a backup from time `T2` after a customer org or note was erased at time `T3` would resurrect deleted customer data unless erasures are replayed after restore. Conversely, replaying an older erasure (`T0 < T2`) against a newer backup (`T2`) would delete a live note recreated at `T1`.

1. **Fail-closed pre-erase recording (two-server Postgres + out-of-band mirror):**
   - Org deletions (`packages/clawql-payments/src/provisioning/account-deletion-service.ts`, `apps/dashboard/src/lib/managed/live/org-delete.ts`) and note erasures (`packages/clawql-memory/src/erase/erase.ts`, `apps/dashboard/src/lib/managed/live/memory.ts`) record the tombstone **before** deleting any org or note data, and **fail closed** (aborting the erase and leaving the note intact) if recording fails.
   - When Postgres state is enabled, tombstones are upserted into the shared `clawql_erasure_tombstones` table (so two servers with separate disks share one view) **and** mirrored to the out-of-band encrypted file (`CLAWQL_ERASURE_TOMBSTONES_PATH`, AES-256-GCM when `CLAWQL_ERASURE_TOMBSTONES_KEY` / `CLAWQL_BACKUP_ENCRYPTION_KEY` is set) so a full Postgres + `$CLAWQL_HOME` restore cannot roll back post-backup erasures.
   - **Hosted startup guard:** in Cloud / hosted mode (`CLAWQL_MANAGED_MULTI_TENANT=1` and Helm `dashboard.managed.enabled=true`), the app and Helm chart **refuse to start/render** if `CLAWQL_ERASURE_TOMBSTONES_PATH` is unset or resolves inside `CLAWQL_HOME`.
2. **Timestamp-scoped post-restore replay (`scripts/ops/apply-erasure-tombstones.ts`):**
   - Immediately after restoring `$CLAWQL_HOME` and Postgres into the target environment, pass `--backup-created-at` (or `--backup-manifest` reading `manifest.json`'s `createdAt`):
     ```bash
     CLAWQL_HOME=/path/to/restored-home \
     CLAWQL_STATE_DATABASE_URL=... \
     CLAWQL_STATE_SYSTEM_DATABASE_URL=... \
     CLAWQL_ERASURE_TOMBSTONES_KEY=... \
     npx tsx scripts/ops/apply-erasure-tombstones.ts \
       --home /path/to/restored-home \
       --tombstones /path/to/erasure-tombstones.enc.json \
       --backup-created-at 2026-12-26T03:00:00.000Z
     ```
   - Applies **only** tombstones with `erasedAt > backupCreatedAt`, so a live note recreated after an earlier erasure survives restoring a newer backup while older backups still delete it.
   - Removes resurrected org directories (`orgs/<id>`, `agents/registry/orgs/<id>`, `network/registry/orgs/<id>`), deletes tenant rows in `clawql_state` via `clawql_state_tenant`, removes org-specific system rows and scrubs org references from `Payments/org-credits.json`, `Auth/identities.json`, and `Auth/issued-api-key-orgs.json` via `clawql_state_system`.
   - Removes resurrected erased notes on disk, deletes unreferenced `Documents/<sha256>.<ext>` originals recorded via `originalRelPath` (while keeping originals still referenced by another surviving upload), drops stale rebuildable SQLite index caches (`memory.db`, `catalog.sqlite`), scrubs `Memory/log.md` / `Memory/index.md`, marks `Auth/memory-uploads.json` entries erased, and mirrors tombstones into `Auth/memory-erasure.json` and `.clawql/erasure-tombstones.json`.
   - **Interaction with `clawql_audit_chain`:** `clawql_audit_chain` enforces database-level `BEFORE UPDATE` and `BEFORE DELETE` abort triggers (`clawql_audit_chain_abort_update`, `clawql_audit_chain_abort_delete`) and grants only `SELECT, INSERT` to `clawql_state_tenant`. Tombstone replay **never** runs `DELETE` or `UPDATE` on `clawql_audit_chain`; instead it verifies the forced-RLS policy and both append-only triggers remain intact. `clawql_audit_chain` holds only opaque audit metadata (no customer document text) and follows the T35 90-day / compliance retention policy.

## Drill Steps (Automated & Operator)

### Automated End-to-End Drill (Zero Manual Steps)

```bash
CLAWQL_DRILL_PG_BOOTSTRAP_URL=postgres://clawql:clawql@127.0.0.1:5432/postgres \
bash scripts/ops/backup-restore-drill.sh --e2e --confirm-postgres
```

This command starts from empty throwaway Postgres 16 databases and empty home directories, seeds two orgs (`org_drill_keep` and `org_drill_erase`) with encrypted Agent Chat threads, uploaded notes, original documents, Vault/NATS/settings snapshots, and hash-chained `clawql_audit_chain` entries, takes a real AES-256-GCM encrypted backup, verifies tamper rejection, erases `org_drill_erase` and a doomed note after the backup, restores the pre-erasure backup into a brand-new empty DB and home, replays the out-of-band encrypted tombstones, and verifies:

- Postgres `clawql_state` and `clawql_audit_chain` retain forced RLS, all policies, `clawql_list_state_paths` ownership, and live `UPDATE`/`DELETE` rejection on `clawql_audit_chain`.
- Surviving org's encrypted Agent Chat thread (with document citation), uploaded note, original document, Vault/NATS/settings snapshots, and `verifyManagedAuditChainEffect` all pass.
- Deleted org (`org_drill_erase`) and deleted note (`Memory/uploads/to-be-erased-note.md`) stay deleted across Postgres and disk (zero sentinel hits; idempotent second replay).

### Manual / Production Scratch Drill

1. **Freeze** — note wall-clock; never restore onto production `$CLAWQL_HOME` or production `DATABASE_URL`.
2. **Locate** last successful encrypted backup + PITR target timestamp and current out-of-band `CLAWQL_ERASURE_TOMBSTONES_PATH`.
3. **Restore** into a throwaway scratch DB and scratch home via `scripts/ops/backup-restore-drill.sh --run --with-postgres --confirm-postgres --tombstones <path>`.
4. **Verify** forced RLS, `clawql_audit_chain` triggers + `verifyManagedAuditChainEffect`, sampled org threads/documents, and zero resurrected erased orgs/notes.
5. **Measure** restore duration (RTO) and newest recoverable timestamp (RPO).
6. **Destroy** the throwaway environment and record the measured numbers below.

## Measured Drill Records

| Field                     | 2026-12-26 Local Postgres 16 E2E Drill                                                                                                                      |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Date (UTC)                | 2026-12-26T17:53:21Z – 17:53:35Z                                                                                                                            |
| Environment               | Live Postgres 16.16 (`postgres:16-alpine`), fresh throwaway source & restore DBs, fresh `CLAWQL_HOME`                                                       |
| Backup artifact           | 6,804 bytes AES-256-GCM bundle (`sha256:a6510017e10fa055…`), tamper test rejected                                                                           |
| Backup duration           | **202 ms** (`pg_dumpall --roles-only` + `pg_dump --format=plain` + home `tar.gz` + AES-256-GCM encrypt)                                                     |
| Measured RTO (total E2E)  | **13,980 ms (13.98 s)** total end-to-end including Vite SSR console verification probe                                                                      |
| Measured RTO (breakdown)  | Decrypt + extract **39 ms** · Postgres restore **54 ms** · Home restore **5 ms** · Tombstone replay **99 ms** · Verification **13,781 ms**                  |
| Core data-recovery RTO    | **197 ms** (decrypt + Postgres restore + home restore + tombstone replay, excluding SSR probe boot)                                                         |
| Measured RPO (drill snap) | **202 ms** between last seeded write and completed encrypted backup; managed production target with continuous 14-day PITR WAL shipping: ≤ 5 min (not zero) |
| Audit chain verification  | `verifyManagedAuditChainEffect` **verified** (3 entries, root `63c2aeda7fc23c8c…`); `UPDATE` & `DELETE` on `clawql_audit_chain` blocked                     |
| Tombstone replay result   | **PASSED** — `org_drill_erase` (2 tenant rows + 3 system rows + disk tree) and `Memory/uploads/to-be-erased-note.md` stayed deleted; idempotent             |
| Notes / caveats           | Synthetic small dataset (2 orgs, 6.8 KB encrypted bundle). Larger production datasets scale linearly with DB/disk size and network throughput.              |

## Pass Criteria

- Restore completed into an isolated empty environment with zero silent data loss on surviving orgs.
- `clawql_state` and `clawql_audit_chain` retain forced RLS, policies, role ownership, and append-only triggers.
- `verifyManagedAuditChainEffect` returns `status: "verified"` (never fails open).
- Erased orgs and erased notes stay deleted after restoring a pre-erasure backup and replaying tombstones.
- Encrypted backup rejects wrong key and single-byte ciphertext tampering.
- Secrets restored via Vault / ESO path, never pasted from chat history.

## Related

- **Local / operator drill guide:** [`docs/ops/backup-restore-drill.md`](../ops/backup-restore-drill.md) · [`scripts/ops/backup-restore-drill.sh`](../../scripts/ops/backup-restore-drill.sh)
- **Weekly CI workflow:** [`.github/workflows/backup-restore-drill.yml`](../../.github/workflows/backup-restore-drill.yml)
- **Helm production overlay backup settings:** [`manifests/charts/clawql-mcp/values-managed-production.yaml`](../../manifests/charts/clawql-mcp/values-managed-production.yaml)
- **Vault PVC restore notes:** [`external-secrets-operator-install.md`](./external-secrets-operator-install.md)
- **Postgres schema rollback (forward-only migrations):** [`postgres-migration-rollback.md`](./postgres-migration-rollback.md)
