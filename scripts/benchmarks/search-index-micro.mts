/**
 * Microbench: warm indexed search vs naive full re-tokenize scan on N ops.
 *
 *   npx tsx scripts/benchmarks/search-index-micro.mts
 */
import {
  getOperationSearchIndex,
  searchOperations,
  tokenize,
} from "../../packages/clawql-api/src/spec/spec-search.ts";
import type { Operation } from "../../packages/clawql-api/src/spec/operation-types.ts";

const WORDS = [
  "list",
  "get",
  "create",
  "delete",
  "service",
  "bucket",
  "instance",
  "spanner",
  "widget",
  "zones",
  "repos",
  "commits",
  "firestore",
  "bigtable",
  "pubsub",
];

function mulberry32(seed: number): () => number {
  return () => {
    let t = (seed += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeOps(n: number): Operation[] {
  const rnd = mulberry32(0xbe11);
  return Array.from({ length: n }, (_, i) => {
    const resource = WORDS[Math.floor(rnd() * WORDS.length)]!;
    const action = WORDS[Math.floor(rnd() * 4)]!;
    const desc = WORDS[Math.floor(rnd() * WORDS.length)]!;
    return {
      id: `vendor.${resource}.${action}${i}`,
      method: "GET",
      path: `v1/${resource}/${i}`,
      flatPath: `v1/${resource}/${i}`,
      description: `${action} ${desc} ${resource} record ${i}`,
      resource,
      parameters: {},
      scopes: [],
    };
  });
}

function naiveSearch(ops: Operation[], query: string, limit: number) {
  const terms = tokenize(query);
  const out: { id: string; score: number }[] = [];
  for (const op of ops) {
    let score = 0;
    const idSegments = op.id.toLowerCase().split(".");
    const descLower = op.description.toLowerCase();
    const pathLower = op.path.toLowerCase();
    for (const term of terms) {
      if (idSegments.some((seg) => seg.includes(term))) score += 6;
      if (op.resource.toLowerCase().includes(term)) score += 5;
      const descWords = tokenize(descLower);
      if (descWords.includes(term)) score += 4;
      else if (descLower.includes(term)) score += 1;
      if (pathLower.includes(term)) score += 3;
    }
    if (score > 0) out.push({ id: op.id, score });
  }
  return out.sort((a, b) => b.score - a.score).slice(0, limit);
}

const N = Number(process.env.N ?? 9000);
const ROUNDS = Number(process.env.ROUNDS ?? 50);
const QUERY = process.env.QUERY ?? "spanner instance delete";
const ops = makeOps(N);

getOperationSearchIndex(ops); // cold prep outside warm loop

const tNaive0 = performance.now();
for (let i = 0; i < ROUNDS; i++) naiveSearch(ops, QUERY, 10);
const naiveMs = performance.now() - tNaive0;

// Pure inverted (no short-result fallback) — ceiling speedup.
const savedInv = process.env.CLAWQL_SEARCH_INVERTED_ONLY;
const savedFull = process.env.CLAWQL_SEARCH_FULL_SCAN;
process.env.CLAWQL_SEARCH_INVERTED_ONLY = "1";
delete process.env.CLAWQL_SEARCH_FULL_SCAN;
const tIdx0 = performance.now();
for (let i = 0; i < ROUNDS; i++) searchOperations(ops, QUERY, 10);
const idxMs = performance.now() - tIdx0;

// Default production path (inverted + fall back when hits < limit).
delete process.env.CLAWQL_SEARCH_INVERTED_ONLY;
const tDef0 = performance.now();
for (let i = 0; i < ROUNDS; i++) searchOperations(ops, QUERY, 10);
const defMs = performance.now() - tDef0;

if (savedInv === undefined) delete process.env.CLAWQL_SEARCH_INVERTED_ONLY;
else process.env.CLAWQL_SEARCH_INVERTED_ONLY = savedInv;
if (savedFull === undefined) delete process.env.CLAWQL_SEARCH_FULL_SCAN;
else process.env.CLAWQL_SEARCH_FULL_SCAN = savedFull;

console.log(
  JSON.stringify(
    {
      N,
      ROUNDS,
      QUERY,
      naiveTotalMs: +naiveMs.toFixed(2),
      invertedOnlyTotalMs: +idxMs.toFixed(2),
      defaultWithFallbackTotalMs: +defMs.toFixed(2),
      naivePerSearchMs: +(naiveMs / ROUNDS).toFixed(4),
      invertedOnlyPerSearchMs: +(idxMs / ROUNDS).toFixed(4),
      defaultWithFallbackPerSearchMs: +(defMs / ROUNDS).toFixed(4),
      invertedOnlySpeedup: +(naiveMs / idxMs).toFixed(1),
      defaultWithFallbackSpeedup: +(naiveMs / defMs).toFixed(1),
    },
    null,
    2
  )
);
