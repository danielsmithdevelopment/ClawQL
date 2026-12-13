# Backup / restore drill (`$CLAWQL_HOME` + optional Postgres)

**Status:** Operator runbook — 2026-12-13  
**Audience:** Self-hosted and Cloud operators proving backups actually restore  
**Pairs with:** [`docs/deployment/restore-drill.md`](../deployment/restore-drill.md) (platform / managed scope), [`postgres-migration-rollback.md`](../deployment/postgres-migration-rollback.md), [SOC 2 Type II readiness packaging](../security/soc2-type2-readiness-packaging.md) (A1)

This runbook is the **local-home** drill: archive `$CLAWQL_HOME`, restore into a **scratch folder**, and run integrity checks. It complements the broader platform restore drill (Helm / PITR / Vault / object storage) — it does not replace it.

## Safety (defaults)

| Rule                                   | Behavior                                                                                                                        |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Dry-run by default                     | Script prints the plan and exits **0** unless you pass `--run`                                                                  |
| Never overwrite production home        | Restore target is always a scratch directory outside `$CLAWQL_HOME`                                                             |
| Never restore into production Postgres | `pg_dump` from `DATABASE_URL` is read-only; restore requires a **different** `CLAWQL_DRILL_PG_URL` **and** `--confirm-postgres` |
| No `--clean` / DROP defaults           | Dump uses `--no-owner --no-acl`; restore never targets live URLs                                                                |

Script: [`scripts/ops/backup-restore-drill.sh`](../../scripts/ops/backup-restore-drill.sh)

## What is in scope

| Artifact                   | Typical path / source                     | Drill action                                                                           |
| -------------------------- | ----------------------------------------- | -------------------------------------------------------------------------------------- |
| Vault / memory home        | `$CLAWQL_HOME` (default `~/.ClawQL`)      | `tar` archive → extract under scratch                                                  |
| Memory notes               | `$CLAWQL_HOME/Memory/`                    | Included; sha256 manifest compared                                                     |
| Local WORM                 | `$CLAWQL_HOME/worm/`                      | Included when present; SQLite `PRAGMA integrity_check` on restored `*.db` / `*.sqlite` |
| Provider vault file        | `$CLAWQL_HOME/vault/`                     | Included (treat as secret — keep scratch private)                                      |
| Auth / sources / Dashboard | under `$CLAWQL_HOME`                      | Included when present                                                                  |
| Postgres (optional)        | `DATABASE_URL` (or an existing dump file) | Dump-only by default; restore **only** into `CLAWQL_DRILL_PG_URL`                      |

Ephemeral indexes such as `memory.db` / `catalog.sqlite` are **excluded from the sha256 equality check** (they are rebuildable from `Memory/`). They are still archived and, when present after restore, get a SQLite integrity check.

## Prerequisites

- Bash, `tar`, `sha256sum`, `find`, `diff`
- Optional: `sqlite3` (home DB integrity), `clawql` on `PATH` (doctor against scratch home)
- Optional Postgres path: `pg_dump` / `psql`, plus either `DATABASE_URL` or `CLAWQL_DRILL_PG_DUMP_PATH`
- A scratch Postgres database **you are willing to load** when testing restore (empty preferred)

## Quick start (home only)

```bash
# 1) Plan only — no writes
bash scripts/ops/backup-restore-drill.sh

# 2) Execute into /tmp scratch (never touches $CLAWQL_HOME in place)
export CLAWQL_HOME="${CLAWQL_HOME:-$HOME/.ClawQL}"
bash scripts/ops/backup-restore-drill.sh --run
```

Artifacts land under `/tmp/clawql-restore-drill-<UTC>/` by default:

- `backup/clawql-home-<ts>.tar.gz` — archive
- `restored-home/` — extracted drill copy
- `manifests/source.sha256` / `manifests/restored.sha256` — integrity manifests
- `drill-report.txt` — RTO-friendly wall-clock + paths

Keep the scratch directory for the ticket evidence, or set `CLAWQL_DRILL_CLEAN=1` to remove it after a **passed** run.

## Optional Postgres leg

Documented ops already treat Postgres restore / PITR as the rollback path for bad migrations ([`postgres-migration-rollback.md`](../deployment/postgres-migration-rollback.md)). This drill adds a **safe** mechanical check:

```bash
# Dump from production URL is read-only. Restore ONLY into a scratch DB.
export DATABASE_URL='postgres://…'                 # source (dump only)
export CLAWQL_DRILL_PG_URL='postgres://…/clawql_drill'  # MUST differ

bash scripts/ops/backup-restore-drill.sh --run --with-postgres --confirm-postgres
```

Or reuse an offline dump (no live `pg_dump`):

```bash
export CLAWQL_DRILL_PG_DUMP_PATH=/secure/path/clawql-prod.sql
export CLAWQL_DRILL_PG_URL='postgres://…/clawql_drill'
bash scripts/ops/backup-restore-drill.sh --run --with-postgres --confirm-postgres
```

### Postgres pass checks

- Scratch URL accepts `SELECT 1`
- Lists any public `clawql_%` tables found
- If `clawql_pg_schema_migrations` exists, prints row count (see migration rollback doc)

The script **refuses** when `CLAWQL_DRILL_PG_URL` equals `DATABASE_URL` or known `CLAWQL_*_DATABASE_URL` production vars.

## Integrity checks (home)

On `--run` (unless `--skip-verify`):

1. Build sorted `sha256sum` manifests for source and restored trees (excluding rebuildable `memory.db` / `catalog.sqlite`).
2. `diff` the manifests — any mismatch fails the drill.
3. Ensure expected top-level trees present on the source also exist after restore (`Memory`, `worm`, `vault`, `Auth`, `sources`, `Dashboard` when applicable).
4. Run `PRAGMA integrity_check` on restored SQLite files when `sqlite3` is available.
5. Optionally run `CLAWQL_HOME=<scratch>/restored-home clawql doctor` (warnings are non-fatal).

## Record (copy per drill)

| Field                                   | Value       |
| --------------------------------------- | ----------- |
| Date (UTC)                              |             |
| Operator                                |             |
| `CLAWQL_HOME` source                    |             |
| Archive path / id                       |             |
| Scratch path                            |             |
| Measured RTO (home)                     |             |
| Postgres dump id (if any)               |             |
| Scratch DB name / URL host (no secrets) |             |
| Measured RTO (Postgres)                 |             |
| Integrity result                        | pass / fail |
| Ticket / PR                             |             |
| Notes                                   |             |

## Pass criteria

- Script exits **0** with `Status: PASSED` in `drill-report.txt`
- Sha256 manifests match
- No restore path resolved to `$CLAWQL_HOME` or production DB URLs
- Secrets in the scratch tree are treated as production-equivalent (restrict access; delete when done)

## Failure triage

| Symptom                          | Likely cause                                      | Next step                                                    |
| -------------------------------- | ------------------------------------------------- | ------------------------------------------------------------ |
| `scratch must not … CLAWQL_HOME` | Bad `CLAWQL_DRILL_SCRATCH`                        | Point scratch at `/tmp/…` outside home                       |
| Manifest mismatch                | Live writes during archive, or exclude-list drift | Quiesce writers; re-run; inspect `manifests/diff.txt`        |
| SQLite integrity_check failed    | Corrupt DB in backup                              | Restore from older archive; do not promote                   |
| Refused Postgres URL equality    | Drill URL equals prod                             | Create an empty scratch database                             |
| `pg_dump` / `psql` missing       | Tools not installed                               | Install client tools or use `CLAWQL_DRILL_PG_DUMP_PATH` only |

## Related

- Platform / managed restore drill: [`docs/deployment/restore-drill.md`](../deployment/restore-drill.md)
- Forward-only Postgres migrations: [`docs/deployment/postgres-migration-rollback.md`](../deployment/postgres-migration-rollback.md)
- Quarterly security checklist (DR item): [`docs/security/security-best-practices-series/25-quarterly-security-review-checklist.md`](../security/security-best-practices-series/25-quarterly-security-review-checklist.md)
- Team vault sync (R2/S3 `Memory/` durability): [`docs/getting-started/team-vault-sync.md`](../getting-started/team-vault-sync.md)
