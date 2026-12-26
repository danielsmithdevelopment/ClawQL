#!/usr/bin/env node
/**
 * T32 item 1: S3/R2 backup object upload, immediate download-back, and
 * byte-for-byte SHA-256 verification CLI (used by backup-daily-job.sh and
 * backup-restore-from-bucket.sh inside docker/Dockerfile.backup).
 */

import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

import { getBackupObject, listBackupObjects, putBackupObject } from "clawql-core";

function sha256Hex(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

async function uploadAndVerify(localPath, objectKey) {
  const absLocal = resolve(localPath);
  const localBytes = await readFile(absLocal);
  const localSha = sha256Hex(localBytes);
  const shaSidecarBody = `${localSha}  ${basename(absLocal)}\n`;

  const uploaded = await putBackupObject({
    key: objectKey,
    body: localBytes,
    contentType: "application/octet-stream",
    env: process.env,
  });
  await putBackupObject({
    key: `${objectKey}.sha256`,
    body: shaSidecarBody,
    contentType: "text/plain; charset=utf-8",
    env: process.env,
  });

  // Immediately download uploaded object back to a temp file and verify SHA-256 byte-for-byte.
  const verifyDir = await mkdtemp(join(tmpdir(), "clawql-backup-verify-"));
  try {
    const downloaded = await getBackupObject({
      key: objectKey,
      env: process.env,
    });
    const downloadedTmp = join(verifyDir, basename(absLocal));
    await writeFile(downloadedTmp, downloaded.body, { mode: 0o600 });
    const roundTripBytes = await readFile(downloadedTmp);
    const roundTripSha = sha256Hex(roundTripBytes);
    if (roundTripSha !== localSha || roundTripBytes.length !== localBytes.length) {
      throw new Error(
        `SHA-256 mismatch after bucket round-trip for ${uploaded.key}: local=${localSha} (${localBytes.length}B) vs downloaded=${roundTripSha} (${roundTripBytes.length}B)`
      );
    }

    const sidecarObj = await getBackupObject({
      key: `${objectKey}.sha256`,
      env: process.env,
    });
    const sidecarHash = sidecarObj.body.toString("utf8").trim().split(/\s+/)[0] ?? "";
    if (sidecarHash !== localSha) {
      throw new Error(
        `Sidecar .sha256 mismatch for ${uploaded.key}: expected ${localSha}, got ${sidecarHash}`
      );
    }

    return {
      ok: true,
      key: uploaded.key,
      bytes: localBytes.length,
      sha256: localSha,
      verifiedRoundTrip: true,
    };
  } finally {
    await rm(verifyDir, { recursive: true, force: true });
  }
}

async function downloadAndVerify(objectKey, outPath) {
  const absOut = resolve(outPath);
  const fetched = await getBackupObject({ key: objectKey, env: process.env });
  const sidecar = await getBackupObject({ key: `${objectKey}.sha256`, env: process.env });
  const expectedSha = sidecar.body.toString("utf8").trim().split(/\s+/)[0] ?? "";
  const actualSha = sha256Hex(fetched.body);
  if (!expectedSha || actualSha !== expectedSha) {
    throw new Error(
      `SHA-256 verification failed downloading ${objectKey}: expected=${expectedSha} actual=${actualSha}`
    );
  }
  await writeFile(absOut, fetched.body, { mode: 0o600 });
  return {
    ok: true,
    key: fetched.key,
    outPath: absOut,
    bytes: fetched.body.length,
    sha256: actualSha,
  };
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === "upload-and-verify" && rest.length === 2) {
    const res = await uploadAndVerify(rest[0], rest[1]);
    console.log(JSON.stringify(res));
    return;
  }
  if (cmd === "upload" && rest.length === 2) {
    const bytes = await readFile(resolve(rest[0]));
    const res = await putBackupObject({ key: rest[1], body: bytes, env: process.env });
    console.log(JSON.stringify({ ok: true, ...res }));
    return;
  }
  if (cmd === "download" && rest.length === 2) {
    const res = await getBackupObject({ key: rest[0], env: process.env });
    await writeFile(resolve(rest[1]), res.body, { mode: 0o600 });
    console.log(JSON.stringify({ ok: true, key: res.key, bytes: res.body.length, sha256: res.sha256 }));
    return;
  }
  if (cmd === "download-and-verify" && rest.length === 2) {
    const res = await downloadAndVerify(rest[0], rest[1]);
    console.log(JSON.stringify(res));
    return;
  }
  if (cmd === "list" && rest.length >= 1) {
    const keys = await listBackupObjects({ prefix: rest[0], env: process.env });
    console.log(JSON.stringify({ ok: true, keys }));
    return;
  }
  if (cmd === "latest-key" && rest.length >= 1) {
    const keys = await listBackupObjects({ prefix: rest[0], env: process.env });
    const bundles = keys.filter((k) => k.endsWith(".tar.gz.enc")).sort();
    const latest = bundles[bundles.length - 1];
    if (!latest) {
      throw new Error(`No encrypted backup bundles (*.tar.gz.enc) found under prefix ${rest[0]}`);
    }
    process.stdout.write(`${latest}\n`);
    return;
  }
  console.error(
    "Usage: node scripts/ops/backup-object-store.mjs <upload-and-verify|upload|download|download-and-verify|list|latest-key> ..."
  );
  process.exit(1);
}

main().catch((err) => {
  console.error(`[backup-object-store] ERROR: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
