#!/usr/bin/env node
/**
 * D1 step 2a — extract a providers pack tarball and verify against the lock.
 *
 *   PACK=artifacts/clawql-providers-sources.tgz node scripts/providers/extract-and-verify-pack.mjs
 *
 * Sets CLAWQL_PROVIDERS_ROOT to the extracted tree (parent of `providers/`) for the verify.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { dirname } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const pack =
  process.env.PACK?.trim() ||
  join(root, "artifacts", "clawql-providers-sources.tgz");
const metaPath = `${pack}.sha256.json`;

const meta = JSON.parse(readFileSync(metaPath, "utf8"));
const expectedTree = meta.treeSha256;
if (!expectedTree || typeof expectedTree !== "string") {
  console.error("extract-and-verify-pack: missing treeSha256 in", metaPath);
  process.exit(1);
}

const staging = mkdtempSync(join(tmpdir(), "clawql-providers-pack-"));
try {
  const tar = spawnSync("tar", ["-xzf", pack, "-C", staging], { encoding: "utf8" });
  if (tar.status !== 0) {
    console.error(tar.stderr || tar.stdout || "tar extract failed");
    process.exit(tar.status ?? 1);
  }
  const providersRoot = resolve(staging); // contains providers/
  const env = { ...process.env, CLAWQL_PROVIDERS_ROOT: providersRoot };
  const verify = spawnSync(
    process.execPath,
    [join(root, "scripts/providers/verify-providers-lock.mjs")],
    { encoding: "utf8", cwd: root, env },
  );
  process.stdout.write(verify.stdout || "");
  process.stderr.write(verify.stderr || "");
  if (verify.status !== 0) process.exit(verify.status ?? 1);

  // Confirm pin matches meta
  const lock = JSON.parse(
    readFileSync(join(root, "packages/clawql-providers/digests/providers.lock.json"), "utf8"),
  );
  if (lock.treeSha256 !== expectedTree) {
    console.error(
      `treeSha256 mismatch: lock=${lock.treeSha256} meta=${expectedTree}`,
    );
    process.exit(1);
  }
  console.log(
    `extract-and-verify-pack OK (tree=${expectedTree.slice(0, 12)}…, root=${providersRoot})`,
  );
} finally {
  rmSync(staging, { recursive: true, force: true });
}
