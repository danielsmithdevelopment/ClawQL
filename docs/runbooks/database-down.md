# Runbook: Database Down

## Alerts Covered

- `ClawQLDatabaseDown` (`severity: critical`)
- `ClawQLHighErrorRate` (`severity: critical`)
- `ClawQLAuditRecordUnsaved` (`severity: critical`)
- `ClawQLWormAppendFailing` (`severity: critical`)

## Symptoms

- `clawql_dependency_up{dependency="postgres"} == 0`.
- Console and gateway requests return `503` / `500`; approvals fail closed (T45) because `clawql_audit_chain` cannot seal records; runner commands and document jobs cannot update `clawql_state`.

## Immediate Triage (First 5 Minutes)

1. Update the independent Status Page (**Console**, **Chat**, **Gateway**, **Runner Connections**) to **Major Outage**.
2. Check Postgres reachability and active connections from the cluster:
   ```bash
   kubectl -n clawql exec deploy/clawql-mcp-dashboard -- \
     node -e 'import("pg").then(async ({Client}) => { const c = new Client({connectionString: process.env.CLAWQL_STATE_DATABASE_URL}); await c.connect(); console.log(await c.query("SELECT 1")); await c.end(); })'
   ```
3. Inspect Postgres host/provider health:
   - Check CPU, memory, IOPS, disk utilization (`clawql_disk_usage_ratio`), and connection pool saturation (`max_connections`).
   - Check whether a failover or maintenance event is in progress at the managed Postgres provider.
   - Check NetworkPolicy egress on TCP `5432` (`dashboard.networkPolicy.extraEgress`).
4. Check for lock contention on `clawql_state` or `clawql_audit_chain`:

   ```sql
   SELECT pid, state, wait_event_type, wait_event, now() - query_start AS age, left(query, 120)
   FROM pg_stat_activity
   WHERE datname = current_database() AND state <> 'idle'
   ORDER BY age DESC;
   ```

5. For `ClawQLAuditRecordUnsaved` from the gateway, read `worm.toolCalls` in its detailed health answer. `lastFailure` names the store (`worm` or `chain`) and the reason. By default tool calls keep running without a record. In the regulated profile they are refused.

6. For `ClawQLWormAppendFailing`, read the log of the gateway and the console for `[clawql-audit]`. The console and the gateway need the same `CLAWQL_WORM_POSTGRES_URL`.

## Mitigation and Recovery

- **Case A: Connection exhaustion or stuck transactions**
  1. Identify idle-in-transaction sessions holding advisory or row locks and terminate only stuck non-migration backends with `SELECT pg_terminate_backend(<pid>);`.
  2. Verify PgBouncer / pooler health if fronted by a pooler.
  3. Rolling-restart console and gateway pods if stale pools fail to reconnect:
     ```bash
     kubectl -n clawql rollout restart deploy/clawql-mcp-dashboard deploy/clawql-mcp
     ```
- **Case B: Primary host failure (managed Postgres failover)**
  1. Trigger or verify automated promotion of the synchronous/warm standby.
  2. Confirm DNS / endpoint resolves to the promoted primary and is accepting writes (`SHOW transaction_read_only;` returns `off`).
- **Case C: Unrecoverable database corruption or accidental loss (PITR / Full Restore)**
  1. **Stop writes** by scaling console and gateway deployments to `0`.
  2. Restore from Point-in-Time Recovery (14-day WAL archive) or the latest verified encrypted daily backup using `scripts/ops/backup-restore-from-bucket.sh` (see `docs/deployment/restore-drill.md`).
  3. **Mandatory T32 step:** Replay out-of-band erasure tombstones BEFORE reopening customer traffic so deleted orgs and notes stay deleted:
     ```bash
     npx tsx scripts/ops/apply-erasure-tombstones.ts
     ```
  4. Verify required Postgres roles, RLS policies, and append-only triggers on `clawql_audit_chain`:
     ```bash
     node scripts/ops/postgres-roles-dump.mjs verify /path/to/postgres-roles.sql
     ```
  5. Scale console and gateway deployments back up.

## Verification

1. Confirm `clawql_dependency_up{dependency="postgres"} == 1`.
2. Confirm `clawql_audit_chain_check_ok == 1` across canary orgs and no new `clawql_audit_record_unsaved_total` increments.
3. Confirm `ClawQLDatabaseDown` clears and update the independent Status Page to **Operational**.

## Post-Incident Follow-Up

- Review `clawql_audit_record_unsaved_total` and verify any failed approvals stayed fail-closed (no unsealed execution).
- Run a post-recovery backup (`scripts/ops/backup-daily-job.sh`) and record exact RPO/RTO.
