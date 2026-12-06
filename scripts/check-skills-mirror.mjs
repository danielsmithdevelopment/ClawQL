#!/usr/bin/env node
/**
 * CI guard: published agent-skills mirrors must match skills/product/
 * (authoritative for user-facing MCP skills). Dev-only Cursor skills under
 * .cursor/skills/ are out of scope so coding-agent prune cannot wipe product.
 *
 * Mirrors (D2 cutover prep — both until Next docs is retired):
 * - apps/docs/public/.well-known/agent-skills
 * - apps/docs-astro/public/.well-known/agent-skills
 *
 * Run: npm run check:skills-mirror
 */
import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { createHash } from "node:crypto";

const root = join(import.meta.dirname, "..");
const srcRoot = join(root, "skills/product");
const mirrorRoots = [
  join(root, "apps/docs/public/.well-known/agent-skills"),
  join(root, "apps/docs-astro/public/.well-known/agent-skills"),
];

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

const srcFiles = walkFiles(srcRoot).map((p) => relative(srcRoot, p).split("\\").join("/"));
const srcSet = new Set(srcFiles);
const failures = [];

for (const mirrorRoot of mirrorRoots) {
  const label = relative(root, mirrorRoot).split("\\").join("/");
  if (!existsSync(mirrorRoot)) {
    failures.push(`missing mirror root: ${label}`);
    continue;
  }

  const mirFiles = walkFiles(mirrorRoot).map((p) => relative(mirrorRoot, p).split("\\").join("/"));
  const mirSet = new Set(mirFiles);

  for (const f of srcFiles) {
    if (!mirSet.has(f)) failures.push(`${label}: missing in mirror: ${f}`);
  }
  for (const f of mirFiles) {
    // Astro cutover ships a static discovery index next to the skill trees;
    // Next still serves index.json from App Router (not a public mirror file).
    if (f === "index.json") continue;
    if (!srcSet.has(f)) failures.push(`${label}: extra in mirror (not in skills/product): ${f}`);
  }
  for (const f of srcFiles) {
    if (!mirSet.has(f)) continue;
    const a = join(srcRoot, f);
    const b = join(mirrorRoot, f);
    if (statSync(a).size !== statSync(b).size || sha(a) !== sha(b)) {
      failures.push(`${label}: content drift: ${f}`);
    }
  }
}

if (failures.length) {
  console.error("check:skills-mirror failed:\n");
  for (const f of failures) console.error(`  - ${f}`);
  console.error(
    "\nKeep skills/product authoritative; run apps/docs `generate-agent-skills-index` (writes skill trees to both mirrors + Astro index.json)."
  );
  process.exit(1);
}
console.log(
  `check:skills-mirror OK (${srcFiles.length} files × ${mirrorRoots.length} mirrors from skills/product)`
);
