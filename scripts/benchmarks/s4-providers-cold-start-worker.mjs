#!/usr/bin/env node
/**
 * One cold-start sample: fresh process, loadSpec once, print JSON { ms } or { error }.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const apiDist = join(root, "packages/clawql-api/dist/index.js");
if (!existsSync(apiDist)) {
  console.log(JSON.stringify({ error: "missing clawql-api dist" }));
  process.exit(2);
}

const { loadSpec, resetSpecCache } = await import(pathToFileURL(apiDist).href);

process.env.CLAWQL_BUNDLED_OFFLINE = "1";

let ownedHome = null;
if (!process.env.CLAWQL_HOME?.trim()) {
  ownedHome = mkdtempSync(join(tmpdir(), "clawql-s4-worker-"));
  process.env.CLAWQL_HOME = ownedHome;
  process.env.CLAWQL_OBSIDIAN_VAULT_PATH = ownedHome;
}

resetSpecCache?.();
const t0 = performance.now();
try {
  await loadSpec();
  const ms = performance.now() - t0;
  if (ownedHome) rmSync(ownedHome, { recursive: true, force: true });
  console.log(JSON.stringify({ ms }));
} catch (e) {
  if (ownedHome) rmSync(ownedHome, { recursive: true, force: true });
  console.log(
    JSON.stringify({
      error: e instanceof Error ? e.message : String(e),
    })
  );
  process.exit(1);
}
