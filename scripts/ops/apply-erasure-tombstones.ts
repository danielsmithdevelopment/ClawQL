#!/usr/bin/env -S npx tsx
/**
 * Apply the durable out-of-band erasure tombstones list after a backup restore (T32 step 4).
 *
 * Usage:
 *   npx tsx scripts/ops/apply-erasure-tombstones.ts \
 *     --home /tmp/clawql-restore-drill/restored-home \
 *     --tombstones /path/to/erasure-tombstones.enc.json \
 *     --backup-created-at 2026-12-26T18:00:00.000Z
 */

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { applyBackupErasureTombstones } from "clawql-core";

function parseArgs(argv: readonly string[]): {
  targetHome?: string;
  tombstonesPath?: string;
  backupCreatedAt?: string;
  backupManifest?: string;
} {
  let targetHome: string | undefined;
  let tombstonesPath: string | undefined;
  let backupCreatedAt: string | undefined;
  let backupManifest: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--home") {
      targetHome = argv[i + 1];
      i += 1;
    } else if (arg === "--tombstones") {
      tombstonesPath = argv[i + 1];
      i += 1;
    } else if (arg === "--backup-created-at") {
      backupCreatedAt = argv[i + 1];
      i += 1;
    } else if (arg === "--backup-manifest") {
      backupManifest = argv[i + 1];
      i += 1;
    } else if (arg === "-h" || arg === "--help") {
      console.log(
        "Usage: npx tsx scripts/ops/apply-erasure-tombstones.ts [--home <restoredHome>] [--tombstones <path>] [--backup-created-at <iso>] [--backup-manifest <manifest.json>]"
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return {
    targetHome: targetHome ? resolve(targetHome) : undefined,
    tombstonesPath: tombstonesPath ? resolve(tombstonesPath) : undefined,
    backupCreatedAt: backupCreatedAt?.trim() || undefined,
    backupManifest: backupManifest ? resolve(backupManifest) : undefined,
  };
}

async function main(): Promise<void> {
  const { targetHome, tombstonesPath, backupCreatedAt: explicitCreatedAt, backupManifest } =
    parseArgs(process.argv.slice(2));

  let backupCreatedAt = explicitCreatedAt;
  if (!backupCreatedAt && backupManifest) {
    const raw = await readFile(backupManifest, "utf8");
    const parsed = JSON.parse(raw) as { createdAt?: unknown };
    if (typeof parsed.createdAt === "string" && parsed.createdAt.trim()) {
      backupCreatedAt = parsed.createdAt.trim();
    }
  }

  const report = await applyBackupErasureTombstones({
    targetHome,
    tombstonesPath,
    backupCreatedAt,
    env: process.env,
  });
  console.log(JSON.stringify(report, null, 2));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
