#!/usr/bin/env node
/**
 * Prune expired erasure tombstones older than `(maxBackupRetentionDays + graceDays)`
 * (default 35 + 7 = 42 days) across the local RWX PVC mirror, S3/R2
 * CLAWQL_BACKUP_BUCKET (`tombstones/entries/*`), and Postgres
 * `clawql_erasure_tombstones` (T35 Decision 10).
 *
 * Pure ESM so it runs natively with `node` inside `docker/Dockerfile.backup`.
 */

import { resolve } from "node:path";
import {
  DEFAULT_TOMBSTONE_GRACE_DAYS,
  DEFAULT_TOMBSTONE_MAX_BACKUP_RETENTION_DAYS,
  pruneExpiredErasureTombstones,
} from "clawql-core";

function parseArgs(argv) {
  let tombstonesPath;
  let maxBackupRetentionDays = Number(
    process.env.CLAWQL_BACKUP_RETENTION_DAYS?.trim() || DEFAULT_TOMBSTONE_MAX_BACKUP_RETENTION_DAYS
  );
  let graceDays = Number(
    process.env.CLAWQL_TOMBSTONE_GRACE_DAYS?.trim() || DEFAULT_TOMBSTONE_GRACE_DAYS
  );
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--tombstones") {
      tombstonesPath = argv[i + 1];
      i += 1;
    } else if (arg === "--max-backup-retention-days") {
      maxBackupRetentionDays = Number(argv[i + 1]);
      i += 1;
    } else if (arg === "--grace-days") {
      graceDays = Number(argv[i + 1]);
      i += 1;
    } else if (arg === "-h" || arg === "--help") {
      console.log(
        "Usage: node scripts/ops/prune-erasure-tombstones.mjs [--tombstones <path>] [--max-backup-retention-days <35>] [--grace-days <7>]"
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return {
    tombstonesPath: tombstonesPath ? resolve(tombstonesPath) : undefined,
    maxBackupRetentionDays:
      Number.isFinite(maxBackupRetentionDays) && maxBackupRetentionDays >= 1
        ? maxBackupRetentionDays
        : DEFAULT_TOMBSTONE_MAX_BACKUP_RETENTION_DAYS,
    graceDays:
      Number.isFinite(graceDays) && graceDays >= 0 ? graceDays : DEFAULT_TOMBSTONE_GRACE_DAYS,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const report = await pruneExpiredErasureTombstones({
    tombstonesPath: args.tombstonesPath,
    maxBackupRetentionDays: args.maxBackupRetentionDays,
    graceDays: args.graceDays,
    env: process.env,
  });
  console.log(JSON.stringify(report));
}

main().catch((err) => {
  console.error(
    `[prune-erasure-tombstones] ERROR: ${err instanceof Error ? err.message : String(err)}`
  );
  process.exit(1);
});
