#!/usr/bin/env node
/**
 * Apply the durable out-of-band erasure tombstones list (local + Postgres + S3/R2
 * bucket) after a backup restore (T32 step 4). Pure ESM so it runs natively with
 * `node` inside `docker/Dockerfile.backup` without devDependencies or `tsx`.
 */

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { applyBackupErasureTombstones } from "clawql-core";

function parseArgs(argv) {
  let targetHome;
  let tombstonesPath;
  let backupCreatedAt;
  let backupManifest;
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
        "Usage: node scripts/ops/apply-erasure-tombstones.mjs [--home <restoredHome>] [--tombstones <path>] [--backup-created-at <iso>] [--backup-manifest <manifest.json>]"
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

async function main() {
  const { targetHome, tombstonesPath, backupCreatedAt: explicitCreatedAt, backupManifest } =
    parseArgs(process.argv.slice(2));

  let backupCreatedAt = explicitCreatedAt;
  if (!backupCreatedAt && backupManifest) {
    const raw = await readFile(backupManifest, "utf8");
    const parsed = JSON.parse(raw);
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
