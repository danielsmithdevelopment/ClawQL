#!/usr/bin/env node
/**
 * After `providers:stage-package`, assert `npm pack -w clawql-providers --dry-run`
 * would ship the locked OpenAPI/Discovery tree under `providers/`.
 *
 * Compares pack file entries under `providers/` to `digests/providers.lock.json`
 * (`fileCount` exact; `totalBytes` within a small tolerance for metadata noise).
 *
 *   node scripts/ci/assert-clawql-providers-pack-dry-run.mjs
 */
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const lockPath = join(
  root,
  "packages/clawql-providers/digests/providers.lock.json",
);
const stagedProviders = join(root, "packages/clawql-providers/providers");

if (!existsSync(lockPath)) {
  console.error(`assert-clawql-providers-pack-dry-run: missing lock ${lockPath}`);
  process.exit(1);
}
if (!existsSync(stagedProviders)) {
  console.error(
    "assert-clawql-providers-pack-dry-run: staged providers/ missing — run providers:stage-package first",
  );
  process.exit(1);
}

const lock = JSON.parse(readFileSync(lockPath, "utf8"));
const lockFileCount = Object.keys(lock.files ?? {}).length;
const lockTotalBytes = Number(lock.totalBytes);
if (!lockFileCount || !Number.isFinite(lockTotalBytes)) {
  console.error("assert-clawql-providers-pack-dry-run: lock missing files/totalBytes");
  process.exit(1);
}

// --ignore-scripts: staging already ran; avoid prepack stdout polluting --json.
const pack = spawnSync(
  "npm",
  ["pack", "-w", "clawql-providers", "--dry-run", "--json", "--ignore-scripts"],
  { encoding: "utf8", cwd: root, maxBuffer: 64 * 1024 * 1024 },
);
if (pack.status !== 0) {
  process.stderr.write(pack.stderr || pack.stdout || "npm pack failed\n");
  process.exit(pack.status ?? 1);
}

const rawOut = pack.stdout || "";
// npm may still print notices before the JSON array — take the last [...] block.
const jsonStart = rawOut.lastIndexOf("\n[");
const jsonSlice =
  jsonStart >= 0 ? rawOut.slice(jsonStart + 1) : rawOut.trimStart().startsWith("[") ? rawOut.trim() : "";
let parsed;
try {
  parsed = JSON.parse(jsonSlice || "null");
} catch (err) {
  console.error("assert-clawql-providers-pack-dry-run: failed to parse npm pack JSON");
  console.error(err);
  process.stderr.write(rawOut.slice(0, 4000));
  process.exit(1);
}
if (parsed == null) {
  console.error("assert-clawql-providers-pack-dry-run: empty npm pack JSON");
  process.stderr.write(rawOut.slice(0, 4000));
  process.exit(1);
}

const report = Array.isArray(parsed) ? parsed[0] : parsed;
const files = report?.files;
if (!Array.isArray(files)) {
  console.error(
    "assert-clawql-providers-pack-dry-run: npm pack JSON missing files[]",
    typeof report,
  );
  process.exit(1);
}

const providerFiles = files.filter((f) => {
  const p = String(f?.path ?? f?.name ?? "");
  return p === "providers" || p.startsWith("providers/");
});
// npm pack lists files only (not directory placeholders); count locked sources.
const providerFileEntries = providerFiles.filter((f) => {
  const p = String(f?.path ?? f?.name ?? "");
  return p !== "providers" && !p.endsWith("/");
});

const packedCount = providerFileEntries.length;
const packedBytes = providerFileEntries.reduce(
  (sum, f) => sum + Number(f.size ?? f.bytes ?? 0),
  0,
);

if (packedCount !== lockFileCount) {
  console.error(
    `assert-clawql-providers-pack-dry-run: providers/ file count mismatch: ` +
      `pack=${packedCount} lock=${lockFileCount}`,
  );
  process.exit(1);
}

// Exact match expected (same bytes staged from lock sources); allow 0.1% slack
// in case npm reports differ slightly across versions.
const slack = Math.max(1024, Math.floor(lockTotalBytes * 0.001));
const delta = Math.abs(packedBytes - lockTotalBytes);
if (delta > slack) {
  console.error(
    `assert-clawql-providers-pack-dry-run: providers/ byte total mismatch: ` +
      `pack=${packedBytes} lock=${lockTotalBytes} delta=${delta} slack=${slack}`,
  );
  process.exit(1);
}

console.log(
  `assert-clawql-providers-pack-dry-run: ok providers files=${packedCount} ` +
    `bytes=${packedBytes} (lock totalBytes=${lockTotalBytes})`,
);
