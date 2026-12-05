#!/usr/bin/env node
/**
 * S4 — providers cold-start board (optimization-campaign D1 companion).
 *
 * Each timed sample is a **fresh Node child process** (true cold start).
 *
 * Arms:
 *   empty / github / default / all-providers — CLAWQL_CATALOG_SQLITE=0 (parse)
 *   github-db / default-db — prebuild catalog.sqlite once, then cold LOAD=db samples
 *
 *   npm run build -w clawql-api
 *   npm run benchmark:s4-providers-cold-start
 *   S4_SKIP_ALL=1 …   # skip all-providers arm
 *
 * Writes docs/benchmarks/s4-providers-cold-start/results-local.json
 */
import { mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const outDir = join(root, "docs/benchmarks/s4-providers-cold-start");
const outPath = process.env.S4_OUT?.trim() || join(outDir, "results-local.json");
const worker = join(root, "scripts/benchmarks/s4-providers-cold-start-worker.mjs");

const apiDist = join(root, "packages/clawql-api/dist/index.js");
if (!existsSync(apiDist)) {
  console.error("Missing clawql-api dist — run npm run build first");
  process.exit(1);
}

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
  "CLAWQL_HOME",
  "CLAWQL_OBSIDIAN_VAULT_PATH",
];

function runWorker(env) {
  const childEnv = { ...process.env };
  for (const k of CLEAR_KEYS) delete childEnv[k];
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || v === null) delete childEnv[k];
    else childEnv[k] = String(v);
  }
  childEnv.CLAWQL_BUNDLED_OFFLINE = "1";

  const tSpawn = performance.now();
  const r = spawnSync(process.execPath, [worker], {
    encoding: "utf8",
    env: childEnv,
    cwd: root,
    timeout: Number(process.env.S4_SAMPLE_TIMEOUT_MS || 600_000),
  });
  const spawnToExitMs = performance.now() - tSpawn;
  const line = (r.stdout || "").trim().split("\n").filter(Boolean).at(-1);
  let parsed;
  try {
    parsed = JSON.parse(line || "{}");
  } catch {
    return {
      error: `bad worker output: ${r.stdout || r.stderr || r.status}`,
      spawnToExitMs,
    };
  }
  if (parsed.error || r.status !== 0) {
    return { error: parsed.error || `exit ${r.status}`, spawnToExitMs };
  }
  return { ms: Number(parsed.ms), spawnToExitMs };
}

function measurePack(label, env, rounds, options = {}) {
  const samples = [];
  const spawnSamples = [];
  let catalogHome;

  if (options.prebuildCatalog) {
    catalogHome = mkdtempSync(join(tmpdir(), `clawql-s4-cat-${label}-`));
    // Build catalog via one parse load into this home (untimed setup).
    const setup = runWorker({
      ...env,
      CLAWQL_HOME: catalogHome,
      CLAWQL_OBSIDIAN_VAULT_PATH: catalogHome,
      CLAWQL_CATALOG_SQLITE: "1",
      CLAWQL_CATALOG_SQLITE_LOAD: "parse",
    });
    if (setup.error) {
      rmSync(catalogHome, { recursive: true, force: true });
      return { label, env, error: `catalog prebuild: ${setup.error}`, samples: [] };
    }
  }

  for (let i = 0; i < rounds; i++) {
    const sampleEnv = { ...env };
    if (catalogHome) {
      sampleEnv.CLAWQL_HOME = catalogHome;
      sampleEnv.CLAWQL_OBSIDIAN_VAULT_PATH = catalogHome;
      sampleEnv.CLAWQL_CATALOG_SQLITE = "1";
      sampleEnv.CLAWQL_CATALOG_SQLITE_LOAD = "db";
    }
    const got = runWorker(sampleEnv);
    if (got.error) {
      if (catalogHome) rmSync(catalogHome, { recursive: true, force: true });
      return { label, env, error: got.error, samples: [] };
    }
    samples.push(got.ms);
    spawnSamples.push(got.spawnToExitMs);
  }

  if (catalogHome) rmSync(catalogHome, { recursive: true, force: true });

  return {
    label,
    env: catalogHome ? { ...env, CLAWQL_CATALOG_SQLITE_LOAD: "db", note: "prebuilt catalog" } : env,
    samples,
    spawnToExitSamples: spawnSamples,
    ms: {
      min: Math.min(...samples),
      p50: pct(samples, 50),
      p95: pct(samples, 95),
      max: Math.max(...samples),
    },
    spawnToExitMs: {
      min: Math.min(...spawnSamples),
      p50: pct(spawnSamples, 50),
      p95: pct(spawnSamples, 95),
      max: Math.max(...spawnSamples),
    },
  };
}

const rounds = Number(process.env.S4_ROUNDS || 5);
const skipAll = process.env.S4_SKIP_ALL === "1";
const arms = [];

arms.push(measurePack("empty", { CLAWQL_CATALOG_SQLITE: "0" }, rounds));
arms.push(measurePack("github", { CLAWQL_PROVIDER: "github", CLAWQL_CATALOG_SQLITE: "0" }, rounds));
arms.push(
  measurePack("default", { CLAWQL_PROVIDER: "default", CLAWQL_CATALOG_SQLITE: "0" }, rounds)
);
arms.push(
  measurePack("github-db", { CLAWQL_PROVIDER: "github" }, rounds, { prebuildCatalog: true })
);
arms.push(
  measurePack("default-db", { CLAWQL_PROVIDER: "default" }, rounds, { prebuildCatalog: true })
);
if (!skipAll) {
  arms.push(
    measurePack(
      "all-providers",
      { CLAWQL_PROVIDER: "all-providers", CLAWQL_CATALOG_SQLITE: "0" },
      rounds
    )
  );
}

const result = {
  board: "s4-providers-cold-start",
  generatedAt: new Date().toISOString(),
  rounds,
  note: "Each timed sample is a fresh Node child. `ms` is loadSpec wall time inside the worker; `spawnToExitMs` is parent spawn→exit (includes import + process overhead). *-db arms prebuild catalog.sqlite once (untimed), then measure cold LOAD=db. Derived GraphQL is optional for OpenAPI loadSpec.",
  arms,
};

mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, `${JSON.stringify(result, null, 2)}\n`);
console.log(JSON.stringify(result, null, 2));
console.log(`wrote ${outPath}`);
