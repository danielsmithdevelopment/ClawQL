#!/usr/bin/env node
/**
 * D1 step 2b (consumer path) — stage locked provider sources into
 * `packages/clawql-providers/providers/` so `npm publish -w clawql-providers`
 * ships the digest-pinned tree (not only the lock).
 *
 * Sources (first that works):
 * 1. `PACK` when `process.env.PACK` is set and that file exists
 * 2. Repo-root `providers/` (monorepo checkout)
 * 3. Default `artifacts/clawql-providers-sources.tgz` extract
 *
 * The staged directory is gitignored; do not commit it.
 *
 *   node scripts/providers/stage-providers-package.mjs
 *   PACK=artifacts/clawql-providers-sources.tgz node scripts/providers/stage-providers-package.mjs
 */
import {
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
  mkdtempSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { loadDigestApi } from "./load-digest-api.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const destProviders = join(root, "packages/clawql-providers/providers");
const repoProviders = join(root, "providers");
const packDefault = join(root, "artifacts", "clawql-providers-sources.tgz");
const packEnv = process.env.PACK?.trim() || "";
const packFallback = packDefault;

const { listProviderSourceFiles } = await loadDigestApi(root);

function stageFromDir(providersDir) {
  const files = listProviderSourceFiles(providersDir);
  if (files.length === 0) {
    throw new Error(`stage-providers-package: no source files under ${providersDir}`);
  }
  rmSync(destProviders, { recursive: true, force: true });
  mkdirSync(destProviders, { recursive: true });
  let totalBytes = 0;
  for (const rel of files) {
    const buf = readFileSync(join(providersDir, rel));
    totalBytes += buf.byteLength;
    const dest = join(destProviders, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, buf);
  }
  return { files, totalBytes, source: providersDir };
}

function stageFromPack(packPath) {
  const staging = mkdtempSync(join(tmpdir(), "clawql-providers-stage-"));
  try {
    const tar = spawnSync("tar", ["-xzf", packPath, "-C", staging], { encoding: "utf8" });
    if (tar.status !== 0) {
      console.error(tar.stderr || tar.stdout || "tar extract failed");
      process.exit(tar.status ?? 1);
    }
    const result = stageFromDir(join(staging, "providers"));
    result.source = packPath;
    return result;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

let result;
if (packEnv && existsSync(packEnv)) {
  // Explicit PACK wins over repo-root providers/ (CI / extract-verify path).
  result = stageFromPack(packEnv);
} else if (existsSync(repoProviders) && listProviderSourceFiles(repoProviders).length > 0) {
  result = stageFromDir(repoProviders);
} else if (existsSync(packFallback)) {
  result = stageFromPack(packFallback);
} else {
  console.error(
    "stage-providers-package: need repo-root providers/, PACK=…, or a pack at",
    packFallback,
  );
  process.exit(1);
}

// Verify staged tree against the lock shipped with the package.
const env = {
  ...process.env,
  CLAWQL_PROVIDERS_ROOT: join(root, "packages/clawql-providers"),
};
const verify = spawnSync(
  process.execPath,
  [join(root, "scripts/providers/verify-providers-lock.mjs")],
  { encoding: "utf8", cwd: root, env },
);
process.stdout.write(verify.stdout || "");
process.stderr.write(verify.stderr || "");
if (verify.status !== 0) {
  console.error("stage-providers-package: staged tree failed lock verify — refusing");
  rmSync(destProviders, { recursive: true, force: true });
  process.exit(verify.status ?? 1);
}

console.log(
  `staged ${result.files.length} files (${result.totalBytes} bytes) → ${destProviders}`,
);
console.log(`source=${result.source}`);
