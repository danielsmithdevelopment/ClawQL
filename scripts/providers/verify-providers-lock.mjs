#!/usr/bin/env node
/**
 * Verify providers/ against packages/clawql-providers/digests/providers.lock.json.
 * Walk / derived / symlink rules come only from clawql-providers (dist or src).
 *
 * D1 step 2a: `CLAWQL_PROVIDERS_ROOT` may be a root with a `providers/` child,
 * or a directory named exactly `providers` (same rules as clawql-providers paths).
 * Default: repo-root `providers/`.
 */
import { readFileSync, existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadDigestApi } from "./load-digest-api.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");

function resolveProvidersDir() {
  const raw = process.env.CLAWQL_PROVIDERS_ROOT?.trim();
  if (!raw) return join(root, "providers");
  const abs = resolve(raw);
  if (basename(abs) === "providers") return abs;
  return join(abs, "providers");
}

const providersDir = resolveProvidersDir();
const lockPath = join(
  root,
  "packages/clawql-providers/digests/providers.lock.json",
);

if (!existsSync(providersDir)) {
  console.error(`providers dir missing: ${providersDir}`);
  process.exit(1);
}

const lock = JSON.parse(readFileSync(lockPath, "utf8"));
const { verifyProvidersLock } = await loadDigestApi(root);
const result = verifyProvidersLock(providersDir, lock);

if (!result.ok) {
  console.error(`providers lock verify FAILED (${result.issues.length} issues)`);
  for (const i of result.issues.slice(0, 40)) {
    console.error(`  - ${JSON.stringify(i)}`);
  }
  if (result.issues.length > 40) {
    console.error(`  … ${result.issues.length - 40} more`);
  }
  process.exit(1);
}

console.log(
  `providers lock OK (${result.checkedFiles} files, tree=${result.treeSha256.slice(0, 12)}…)`,
);
