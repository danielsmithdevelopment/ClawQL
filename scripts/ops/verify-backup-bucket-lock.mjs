#!/usr/bin/env node
/**
 * T32 item 7: Verify S3 Object Lock OR Cloudflare R2 bucket lock rules on the
 * configured backup bucket. Exits non-zero if deletion protection is disabled
 * or retention is below CLAWQL_BACKUP_RETENTION_DAYS (default 35).
 */

import { verifyBackupBucketLock } from "clawql-core";

async function main() {
  const args = process.argv.slice(2);
  let provider = undefined;
  let minRetentionDays = undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--provider") {
      provider = args[i + 1];
      i += 1;
    } else if (args[i] === "--min-retention-days") {
      minRetentionDays = Number(args[i + 1]);
      i += 1;
    } else if (args[i] === "-h" || args[i] === "--help") {
      console.log(
        "Usage: node scripts/ops/verify-backup-bucket-lock.mjs [--provider s3|r2|auto] [--min-retention-days 35]"
      );
      process.exit(0);
    }
  }
  const result = await verifyBackupBucketLock({
    provider,
    minRetentionDays,
    env: process.env,
  });
  console.log(JSON.stringify(result, null, 2));
}

main().catch((err) => {
  console.error(
    `[verify-backup-bucket-lock] ERROR: ${err instanceof Error ? err.message : String(err)}`
  );
  process.exit(1);
});
