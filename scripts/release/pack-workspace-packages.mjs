#!/usr/bin/env node
/**
 * Pack clawql-* workspace packages in topological publish order.
 * Also packs `localPackExtras` and `localPackExtrasAfter` for CI smoke before registry publish.
 * `mcp-grpc-transport` is in `packages[]` because published clawql-mcp depends on it.
 *
 * Usage:
 *   node scripts/release/pack-workspace-packages.mjs [output-dir]
 *   node scripts/release/pack-workspace-packages.mjs [output-dir] --roots=clawql-providers,clawql-api
 *
 * `--roots=` packs only the transitive clawql-* / localPackExtras closure of the named
 * packages (still in publish order). `clawql-mcp` is never packed here — use root `npm pack`.
 */
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const orderPath = join(root, "scripts/release/npm-publish-order.json");
const order = JSON.parse(readFileSync(orderPath, "utf8"));
const packages = order.packages ?? [];
const extras = order.localPackExtras ?? [];
const extrasAfter = order.localPackExtrasAfter ?? [];

const args = process.argv.slice(2);
const rootsArg = args.find((a) => a.startsWith("--roots="));
const positional = args.filter((a) => !a.startsWith("--"));
const outDir = positional[0] ?? join(root, ".pack-workspace");

const ordered = [...extras, ...packages, ...extrasAfter];

function packageJsonPath(name) {
  if (name === "clawql-mcp") return join(root, "package.json");
  const candidate = join(root, "packages", name, "package.json");
  if (existsSync(candidate)) return candidate;
  throw new Error(`pack-workspace-packages: missing package.json for ${name}`);
}

function workspaceDeps(name) {
  const pkg = JSON.parse(readFileSync(packageJsonPath(name), "utf8"));
  const all = {
    ...pkg.dependencies,
    ...pkg.peerDependencies,
    ...pkg.optionalDependencies,
  };
  return Object.keys(all || {}).filter(
    (dep) => dep.startsWith("clawql-") || dep === "mcp-grpc-transport" || dep === "mcp-api-adapter"
  );
}

function closure(roots) {
  const need = new Set(roots);
  let changed = true;
  while (changed) {
    changed = false;
    for (const name of [...need]) {
      for (const dep of workspaceDeps(name)) {
        if (!need.has(dep)) {
          need.add(dep);
          changed = true;
        }
      }
    }
  }
  return ordered.filter((name) => need.has(name) && name !== "clawql-mcp");
}

let toPack = ordered.filter((name) => name !== "clawql-mcp");
if (rootsArg) {
  const roots = rootsArg
    .slice("--roots=".length)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (roots.length === 0) {
    throw new Error("pack-workspace-packages: --roots= requires at least one package name");
  }
  for (const name of roots) {
    if (name !== "clawql-mcp" && !ordered.includes(name)) {
      throw new Error(`pack-workspace-packages: unknown package in --roots: ${name}`);
    }
  }
  toPack = closure(roots);
  console.log(
    `pack-workspace-packages: --roots=${roots.join(",")} → ${toPack.length} packages: ${toPack.join(", ")}`
  );
}

mkdirSync(outDir, { recursive: true });

const tarballs = [];
for (const name of toPack) {
  execSync(`npm pack -w ${name} --pack-destination "${outDir}"`, {
    cwd: root,
    stdio: "inherit",
  });
  tarballs.push(name);
}

console.log(`pack-workspace-packages: wrote ${tarballs.length} tarballs to ${outDir}`);
