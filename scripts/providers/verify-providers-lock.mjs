#!/usr/bin/env node
/**
 * Verify providers/ against packages/clawql-providers/digests/providers.lock.json.
 * Prefers clawql-providers/dist when built; otherwise uses an inline copy of the same rules.
 *
 * D1 step 2a: `CLAWQL_PROVIDERS_ROOT` may be a root with a `providers/` child,
 * or a directory named exactly `providers` (same rules as clawql-providers paths).
 * Default: repo-root `providers/`.
 */
import { readFileSync, existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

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
const distEntry = join(root, "packages/clawql-providers/dist/index.js");

if (!existsSync(providersDir)) {
  console.error(`providers dir missing: ${providersDir}`);
  process.exit(1);
}

const lock = JSON.parse(readFileSync(lockPath, "utf8"));

let result;
if (existsSync(distEntry)) {
  const { verifyProvidersLock } = await import(pathToFileURL(distEntry).href);
  result = verifyProvidersLock(providersDir, lock);
} else {
  const { createHash } = await import("node:crypto");
  const { readdirSync } = await import("node:fs");
  const { relative, sep } = await import("node:path");
  const vendored = new Set(["linear/schema.graphql"]);
  const isDerived = (rel) => {
    if (vendored.has(rel)) return false;
    return (
      rel.endsWith("/introspection.json") ||
      rel === "introspection.json" ||
      rel.endsWith("/schema.graphql") ||
      rel === "schema.graphql"
    );
  };
  const toPosix = (p) => p.split(sep).join("/");
  const sha = (buf) => createHash("sha256").update(buf).digest("hex");
  const files = {};
  const walk = (dir) => {
    for (const name of readdirSync(dir, { withFileTypes: true })) {
      if (name.name === "discovery-cache" || name.name === "node_modules")
        continue;
      const abs = join(dir, name.name);
      if (name.isDirectory()) walk(abs);
      else if (name.isFile()) {
        const rel = toPosix(relative(providersDir, abs));
        if (!isDerived(rel)) files[rel] = sha(readFileSync(abs));
      }
    }
  };
  walk(providersDir);
  const lines = Object.keys(files)
    .sort()
    .map((p) => `${p}=${files[p]}`);
  const treeSha256 = sha(Buffer.from(`${lines.join("\n")}\n`, "utf8"));
  const issues = [];
  for (const p of Object.keys(lock.files)) {
    if (!(p in files)) issues.push({ kind: "missing", path: p });
    else if (files[p] !== lock.files[p])
      issues.push({ kind: "mismatch", path: p });
  }
  for (const p of Object.keys(files)) {
    if (!(p in lock.files)) issues.push({ kind: "extra", path: p });
  }
  if (treeSha256 !== lock.treeSha256) {
    issues.push({
      kind: "tree",
      expected: lock.treeSha256,
      actual: treeSha256,
    });
  }
  result = {
    ok: issues.length === 0,
    treeSha256,
    issues,
    checkedFiles: Object.keys(lock.files).length,
  };
}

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
