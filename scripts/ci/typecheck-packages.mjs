#!/usr/bin/env node
/**
 * Assert every workspace under `packages/*` defines a `typecheck` script and run
 * `npm run typecheck -w <pkg>` for each package with bounded concurrency.
 *
 * Workspace `.d.ts` artifacts must already exist (`npm run build`) so cross-package
 * imports resolve cleanly.
 *
 *   node scripts/ci/typecheck-packages.mjs
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const packagesDir = join(root, "packages");

const packageDirs = readdirSync(packagesDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();

const packages = [];
const missingScript = [];

for (const dir of packageDirs) {
  const manifestPath = join(packagesDir, dir, "package.json");
  if (!existsSync(manifestPath)) continue;
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const name = typeof manifest.name === "string" && manifest.name.length > 0 ? manifest.name : dir;
  const script = manifest.scripts?.typecheck;
  if (typeof script !== "string" || script.trim().length === 0) {
    missingScript.push(`${dir} (${name})`);
  } else {
    packages.push({ dir, name });
  }
}

if (missingScript.length > 0) {
  console.error(
    `typecheck-packages: missing "typecheck" script in package.json for:\n  - ${missingScript.join("\n  - ")}`
  );
  process.exit(1);
}

const rawConcurrency = Number(process.env.CLAWQL_TYPECHECK_CONCURRENCY ?? "4");
const concurrency =
  Number.isInteger(rawConcurrency) && rawConcurrency > 0
    ? Math.min(rawConcurrency, packages.length || 1)
    : 4;

const childEnv = {
  ...process.env,
  NODE_OPTIONS: process.env.NODE_OPTIONS || "--max-old-space-size=3072",
};

function runTypecheck(pkg) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn("npm", ["run", "typecheck", "-w", pkg.name], {
      cwd: root,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      output += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      resolve({
        pkg,
        code: 1,
        durationMs: Date.now() - started,
        output: `${output}\n${err.message}`,
      });
    });
    child.on("close", (code) => {
      resolve({
        pkg,
        code: code ?? 1,
        durationMs: Date.now() - started,
        output,
      });
    });
  });
}

let cursor = 0;
const failures = [];
const startedAll = Date.now();

async function worker() {
  while (cursor < packages.length) {
    const pkg = packages[cursor++];
    const result = await runTypecheck(pkg);
    const secs = (result.durationMs / 1000).toFixed(1);
    if (result.code === 0) {
      console.log(`PASS ${pkg.name} (${secs}s)`);
    } else {
      console.error(`FAIL ${pkg.name} (exit ${result.code}, ${secs}s)`);
      failures.push(result);
    }
  }
}

await Promise.all(Array.from({ length: concurrency }, () => worker()));

const totalSecs = ((Date.now() - startedAll) / 1000).toFixed(1);
if (failures.length > 0) {
  console.error(
    `\ntypecheck-packages: ${failures.length} of ${packages.length} packages failed (${totalSecs}s):`
  );
  for (const failure of failures) {
    console.error(`\n--- ${failure.pkg.name} ---\n${failure.output.trimEnd()}`);
  }
  process.exit(1);
}

console.log(
  `typecheck-packages: all ${packages.length} packages passed (${totalSecs}s, concurrency=${concurrency})`
);
