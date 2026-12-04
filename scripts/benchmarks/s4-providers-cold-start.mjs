#!/usr/bin/env node
/**
 * S4 — providers cold-start board (optimization-campaign D1 companion).
 *
 * Measures wall time to `loadSpec()` for packs:
 *   empty (no CLAWQL_PROVIDER), github, default
 * Each arm uses a fresh CLAWQL_HOME so catalog.sqlite cannot leak across packs.
 *
 *   npm run build -w clawql-api   # (or full npm run build)
 *   npm run benchmark:s4-providers-cold-start
 *
 * Writes docs/benchmarks/s4-providers-cold-start/results-local.json
 */
import { mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const outDir = join(root, "docs/benchmarks/s4-providers-cold-start");
const outPath = process.env.S4_OUT?.trim() || join(outDir, "results-local.json");

const apiDist = join(root, "packages/clawql-api/dist/index.js");
if (!existsSync(apiDist)) {
  console.error("Missing clawql-api dist — run npm run build first");
  process.exit(1);
}

const { loadSpec, resetSpecCache } = await import(pathToFileURL(apiDist).href);

function pct(samples, p) {
  const s = [...samples].sort((a, b) => a - b);
  if (!s.length) return null;
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
}

const CLEAR_KEYS = [
  "CLAWQL_PROVIDER",
  "CLAWQL_BUNDLED_PROVIDERS",
  "CLAWQL_SPEC_PATH",
  "CLAWQL_SPEC_PATHS",
  "CLAWQL_SPEC_URL",
  "CLAWQL_DISCOVERY_URL",
  "CLAWQL_CATALOG_SQLITE",
  "CLAWQL_CATALOG_SQLITE_LOAD",
];

async function measurePack(label, env, rounds = 5) {
  const samples = [];
  for (let i = 0; i < rounds; i++) {
    for (const k of CLEAR_KEYS) delete process.env[k];
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined || v === null) delete process.env[k];
      else process.env[k] = String(v);
    }
    process.env.CLAWQL_BUNDLED_OFFLINE = "1";
    // Fresh home every sample so catalog.sqlite cannot short-circuit later packs.
    const home = mkdtempSync(join(tmpdir(), `clawql-s4-${label}-`));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_OBSIDIAN_VAULT_PATH = home;
    // Force OpenAPI parse path (do not reuse a prior catalog).
    process.env.CLAWQL_CATALOG_SQLITE = "0";
    resetSpecCache?.();
    const t0 = performance.now();
    try {
      await loadSpec();
      samples.push(performance.now() - t0);
    } catch (e) {
      rmSync(home, { recursive: true, force: true });
      return {
        label,
        env,
        error: e instanceof Error ? e.message : String(e),
        samples: [],
      };
    }
    rmSync(home, { recursive: true, force: true });
  }
  return {
    label,
    env,
    samples,
    ms: {
      min: Math.min(...samples),
      p50: pct(samples, 50),
      p95: pct(samples, 95),
      max: Math.max(...samples),
    },
  };
}

const rounds = Number(process.env.S4_ROUNDS || 3);
const arms = [];

arms.push(await measurePack("empty", {}, rounds));
arms.push(await measurePack("github", { CLAWQL_PROVIDER: "github" }, rounds));
arms.push(await measurePack("default", { CLAWQL_PROVIDER: "default" }, rounds));

const result = {
  board: "s4-providers-cold-start",
  generatedAt: new Date().toISOString(),
  rounds,
  note: "Wall time for loadSpec() with CLAWQL_BUNDLED_OFFLINE=1 and CLAWQL_CATALOG_SQLITE=0. Fresh CLAWQL_HOME per sample. Derived GraphQL is optional (not required for OpenAPI load).",
  arms,
};

mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, `${JSON.stringify(result, null, 2)}\n`);
console.log(JSON.stringify(result, null, 2));
console.log(`wrote ${outPath}`);
