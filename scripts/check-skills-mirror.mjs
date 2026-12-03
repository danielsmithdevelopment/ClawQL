#!/usr/bin/env node
/**
 * CI guard: apps/docs public agent-skills mirror must match .cursor/skills
 * (authoritative). Prevents drift that AGENTS.md previously had to restate.
 *
 * Run: npm run check:skills-mirror
 */
import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { createHash } from "node:crypto";

const root = join(import.meta.dirname, "..");
const srcRoot = join(root, ".cursor/skills");
const mirrorRoot = join(root, "apps/docs/public/.well-known/agent-skills");

function walkFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(p, out);
    else if (ent.isFile()) out.push(p);
  }
  return out;
}

function sha(p) {
  return createHash("sha256").update(readFileSync(p)).digest("hex");
}

// Empty trees are valid (ablation prune may delete all skills). Missing dirs
// count as empty; tracked `.gitkeep` keeps both paths in git.
const srcFiles = walkFiles(srcRoot)
  .map((p) => relative(srcRoot, p).split("\\").join("/"))
  .filter((f) => f !== ".gitkeep" && !f.endsWith("/.gitkeep"));
const mirFiles = walkFiles(mirrorRoot)
  .map((p) => relative(mirrorRoot, p).split("\\").join("/"))
  .filter((f) => f !== ".gitkeep" && !f.endsWith("/.gitkeep"));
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
for (const f of extraInMirror) failures.push(`extra in mirror (not in .cursor/skills): ${f}`);
for (const f of mismatched) failures.push(`content drift: ${f}`);

if (failures.length) {
  console.error("check:skills-mirror failed:\n");
  for (const f of failures) console.error(`  - ${f}`);
  console.error("\nKeep .cursor/skills authoritative; sync the apps/docs mirror.");
  process.exit(1);
}
console.log(`check:skills-mirror OK (${srcFiles.length} files)`);
