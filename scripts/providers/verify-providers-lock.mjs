#!/usr/bin/env node
/**
 * Verify repo-root providers/ against packages/clawql-providers/digests/providers.lock.json.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { relative, sep } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const providersDir = join(root, "providers");
const lockPath = join(
  root,
  "packages/clawql-providers/digests/providers.lock.json",
);

const isDerived = (rel) => {
  if (rel === "linear/schema.graphql") return false;
  return (
    rel.endsWith("/introspection.json") ||
    rel === "introspection.json" ||
    rel.endsWith("/schema.graphql") ||
    rel === "schema.graphql"
  );
};
const toPosix = (p) => p.split(sep).join("/");
const sha = (buf) => createHash("sha256").update(buf).digest("hex");

function list(providers) {
  const out = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir, { withFileTypes: true })) {
      if (name.name === "discovery-cache" || name.name === "node_modules") continue;
      const abs = join(dir, name.name);
      if (name.isDirectory()) walk(abs);
      else if (name.isFile()) {
        const rel = toPosix(relative(providers, abs));
        if (!isDerived(rel)) out.push(rel);
      }
    }
  };
  walk(providers);
  return out.sort();
}

const lock = JSON.parse(readFileSync(lockPath, "utf8"));
const files = {};
for (const rel of list(providersDir)) {
  files[rel] = sha(readFileSync(join(providersDir, rel)));
}
const lines = Object.keys(files)
  .sort()
  .map((p) => `${p}=${files[p]}`);
const treeSha256 = sha(Buffer.from(`${lines.join("\n")}\n`, "utf8"));

const issues = [];
for (const p of Object.keys(lock.files)) {
  if (!(p in files)) issues.push(`missing ${p}`);
  else if (files[p] !== lock.files[p]) issues.push(`mismatch ${p}`);
}
for (const p of Object.keys(files)) {
  if (!(p in lock.files)) issues.push(`extra ${p}`);
}
if (treeSha256 !== lock.treeSha256) {
  issues.push(`tree ${lock.treeSha256} != ${treeSha256}`);
}

if (issues.length) {
  console.error(`providers lock verify FAILED (${issues.length} issues)`);
  for (const i of issues.slice(0, 40)) console.error(`  - ${i}`);
  if (issues.length > 40) console.error(`  … ${issues.length - 40} more`);
  process.exit(1);
}

console.log(
  `providers lock OK (${Object.keys(lock.files).length} files, tree=${lock.treeSha256.slice(0, 12)}…)`,
);
