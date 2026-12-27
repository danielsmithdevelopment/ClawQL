# Backup / restore drill (`$CLAWQL_HOME` + Postgres + tombstones)

**Status:** Operator runbook — 2026-12-26  
**Audience:** Self-hosted and Cloud operators verifying backups actually restore  
**Pairs with:** [`docs/deployment/restore-drill.md`](../deployment/restore-drill.md) (T32 managed scope, PITR/retention, measured RTO/RPO), [`postgres-migration-rollback.md`](../deployment/postgres-migration-rollback.md), [SOC 2 Type II readiness packaging](../security/soc2-type2-readiness-packaging.md) (A1)

This runbook documents [`scripts/ops/backup-restore-drill.sh`](../../scripts/ops/backup-restore-drill.sh), which supports both the **operator scratch drill** (`--run`) and the **fully automated end-to-end Postgres 16 restore drill** (`--e2e --confirm-postgres`).

## Safety (defaults)

| Rule                                   | Behavior                                                                                                                            |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Dry-run by default                     | Script prints the plan and exits **0** unless you pass `--run` or `--e2e`                                                           |
| Never overwrite production home        | Restore target is always a scratch directory outside `$CLAWQL_HOME`                                                                 |
| Never restore into production Postgres | `pg_dump` from `DATABASE_URL` is read-only; restore requires a **different** `CLAWQL_DRILL_PG_URL` **and** `--confirm-postgres`     |
| Preserves RLS, roles, and triggers     | Postgres dump preserves table/function owners, ACLs, forced RLS policies, and `clawql_audit_chain` append-only triggers by default  |
| Encrypted off-host bundles             | Pass `--encrypt` (or set `CLAWQL_BACKUP_ENCRYPTION_KEY`) to seal archives with AES-256-GCM (`scripts/ops/backup-bundle-crypto.mjs`) |

## What is in scope

| Artifact               | Typical path / source                                   | Drill action                                                                                                  |
| ---------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Postgres state & audit | `clawql_state` + `clawql_audit_chain`                   | Dump roles + DB preserving RLS, ACLs, and append-only triggers; restore only into scratch Postgres            |
| Notes & documents      | `$CLAWQL_HOME/orgs/<id>/Memory/`, `Documents/`          | Included in encrypted archive; sha256 manifest compared                                                       |
| Vault & NATS snapshots | `$CLAWQL_HOME/vault/`, optional Vault Raft / NATS       | Included in encrypted archive (optional `CLAWQL_DRILL_VAULT_RAFT_SNAPSHOT=1` & `CLAWQL_DRILL_NATS_STORE_DIR`) |
| Settings & Auth        | `$CLAWQL_HOME/Dashboard/`, `Auth/`, `worm/`, `sources/` | Included; SQLite `PRAGMA integrity_check` on restored `*.db` / `*.sqlite`                                     |
| Out-of-band tombstones | `CLAWQL_ERASURE_TOMBSTONES_PATH`                        | Replayed via `scripts/ops/apply-erasure-tombstones.ts` after restore so deleted orgs/notes stay deleted       |

Ephemeral indexes such as `memory.db` / `catalog.sqlite` are excluded from the sha256 equality check (they are rebuildable from `Memory/`). They are still archived and checked for SQLite integrity when present after restore, and dropped for any vault touched by a note erasure tombstone so pre-erasure chunks cannot linger.

## Prerequisites

- Bash, Node 22+, `tar`, `sha256sum`, `find`, `diff`
- Postgres path / `--e2e`: `pg_dump`, `pg_dumpall`, `psql` (PostgreSQL 16 client recommended)
- Optional: `sqlite3` (SQLite integrity), `vault` CLI (when `CLAWQL_DRILL_VAULT_RAFT_SNAPSHOT=1`), `clawql` on `PATH`

## Quick start

```bash
# 1) Plan only — no writes
bash scripts/ops/backup-restore-drill.sh

# 2) Encrypted local home drill into /tmp scratch
export CLAWQL_HOME="${CLAWQL_HOME:-$HOME/.ClawQL}"
export CLAWQL_BACKUP_ENCRYPTION_KEY="$(openssl rand -base64 32)"
bash scripts/ops/backup-restore-drill.sh --run --encrypt

# 3) Full automated E2E drill against live Postgres 16 (throwaway DBs + tombstone replay)
export CLAWQL_DRILL_PG_BOOTSTRAP_URL='postgres://clawql:clawql@127.0.0.1:5432/postgres'
bash scripts/ops/backup-restore-drill.sh --e2e --confirm-postgres
```

## Operator Postgres + tombstone replay leg

```bash
# Dump from production URL is read-only. Restore ONLY into a scratch DB.
export DATABASE_URL='postgres://backup_role:…/clawql_state'         # source (dump only)
export CLAWQL_DRILL_PG_URL='postgres://…/clawql_drill'              # MUST differ
export CLAWQL_BACKUP_ENCRYPTION_KEY='…'
export CLAWQL_ERASURE_TOMBSTONES_PATH='/secure/tombstones.enc.json'
export CLAWQL_ERASURE_TOMBSTONES_KEY='…'

bash scripts/ops/backup-restore-drill.sh \
  --run \
  --encrypt \
  --with-postgres \
  --confirm-postgres \
  --tombstones "$CLAWQL_ERASURE_TOMBSTONES_PATH"
```

### Postgres pass checks

- Scratch URL accepts `SELECT 1`
- Lists all public `clawql_%` tables found
- When `clawql_state` exists: verifies `relrowsecurity = true`, `relforcerowsecurity = true`, and all 3 RLS policies (`clawql_state_tenant_iso`, `clawql_state_system_iso`, `clawql_state_path_reader_iso`)
- When `clawql_audit_chain` exists: verifies `relrowsecurity = true`, `relforcerowsecurity = true`, `clawql_audit_chain_tenant_iso`, and both append-only abort triggers (`clawql_audit_chain_abort_update`, `clawql_audit_chain_abort_delete`)
- If `clawql_pg_schema_migrations` exists, prints row count

The script refuses when `CLAWQL_DRILL_PG_URL` matches `DATABASE_URL` or any `CLAWQL_*_DATABASE_URL` environment variable.

## Failure triage

| Symptom                          | Likely cause                                       | Next step                                                             |
| -------------------------------- | -------------------------------------------------- | --------------------------------------------------------------------- |
| `scratch must not … CLAWQL_HOME` | Bad `CLAWQL_DRILL_SCRATCH`                         | Point scratch at `/tmp/…` outside home                                |
| Manifest mismatch                | Live writes during archive, or exclude-list drift  | Quiesce writers; re-run; inspect `manifests/diff.txt`                 |
| GCM authentication failed        | Wrong `CLAWQL_BACKUP_ENCRYPTION_KEY` or corruption | Verify key material and `.sha256`; restore from previous daily bundle |
| RLS / trigger verification fail  | Dump was stripped with `--pg-no-owner` or partial  | Re-dump with full owner/ACL/trigger preservation (default)            |
| Refused Postgres URL equality    | Drill URL equals prod                              | Create an empty scratch database                                      |
| `pg_dump` / `psql` missing       | Client tools not installed                         | Install `postgresql-client-16`                                        |

## Related

- Managed restore drill, retention policy & measured RTO/RPO: [`docs/deployment/restore-drill.md`](../deployment/restore-drill.md)
- Weekly CI drill workflow: [`.github/workflows/backup-restore-drill.yml`](../../.github/workflows/backup-restore-drill.yml)
- Forward-only Postgres migrations: [`docs/deployment/postgres-migration-rollback.md`](../deployment/postgres-migration-rollback.md)
