#!/usr/bin/env node
/**
 * CI guard: apps/docs public agent-skills mirror must match skills/product/
 * (authoritative for user-facing MCP skills). Dev-only Cursor skills under
 * .cursor/skills/ are out of scope so coding-agent prune cannot wipe product.
 *
 * Run: npm run check:skills-mirror
 */
import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { createHash } from "node:crypto";

const root = join(import.meta.dirname, "..");
const srcRoot = join(root, "skills/product");
const mirrorRoot = join(root, "apps/docs/public/.well-known/agent-skills");

function walkFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === "README.md" || ent.name === ".gitkeep") continue;
    const p = join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(p, out);
    else if (ent.isFile()) out.push(p);
  }
  return out;
}

function sha(p) {
  return createHash("sha256").update(readFileSync(p)).digest("hex");
}

if (!existsSync(srcRoot)) {
  console.error("Missing skills/product (product skill source of truth)");
  process.exit(1);
}
if (!existsSync(mirrorRoot)) {
  console.error("Missing apps/docs/public/.well-known/agent-skills");
  process.exit(1);
}

const srcFiles = walkFiles(srcRoot).map((p) => relative(srcRoot, p).split("\\").join("/"));
const mirFiles = walkFiles(mirrorRoot).map((p) => relative(mirrorRoot, p).split("\\").join("/"));
const srcSet = new Set(srcFiles);
const mirSet = new Set(mirFiles);

const missingInMirror = srcFiles.filter((f) => !mirSet.has(f));
const extraInMirror = mirFiles.filter((f) => !srcSet.has(f));
const mismatched = [];

for (const f of srcFiles) {
  if (!mirSet.has(f)) continue;
  const a = join(srcRoot, f);
  const b = join(mirrorRoot, f);
  if (statSync(a).size !== statSync(b).size || sha(a) !== sha(b)) mismatched.push(f);
}

const failures = [];
for (const f of missingInMirror) failures.push(`missing in mirror: ${f}`);
for (const f of extraInMirror) failures.push(`extra in mirror (not in skills/product): ${f}`);
for (const f of mismatched) failures.push(`content drift: ${f}`);

if (failures.length) {
  console.error("check:skills-mirror failed:\n");
  for (const f of failures) console.error(`  - ${f}`);
  console.error("\nKeep skills/product authoritative; sync the apps/docs mirror.");
  process.exit(1);
}
console.log(`check:skills-mirror OK (${srcFiles.length} files from skills/product)`);
