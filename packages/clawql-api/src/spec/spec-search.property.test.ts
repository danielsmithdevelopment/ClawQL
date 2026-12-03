/**
 * Property tests for search ranking invariants + inverted-only counterexample.
 * (Bug-class: silent ranking drift / incomplete catalog after index acceleration.)
 */
import { describe, expect, it } from "vitest";
import {
  buildSearchCatalogMeta,
  getOperationSearchIndex,
  invertedCandidateIndices,
  searchOperations,
  tokenize,
} from "./spec-search.js";
import type { Operation } from "./operation-types.js";

function mulberry32(seed: number): () => number {
  return () => {
    let t = (seed += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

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
  "microservice",
  "zones",
  "repos",
  "commits",
];

function randomOp(rnd: () => number, i: number): Operation {
  const resource = WORDS[Math.floor(rnd() * WORDS.length)]!;
  const action = WORDS[Math.floor(rnd() * 4)]!;
  const descWord = WORDS[Math.floor(rnd() * WORDS.length)]!;
  return {
    id: `vendor.${resource}.${action}${i}`,
    method: rnd() < 0.5 ? "GET" : "POST",
    path: `v1/${resource}`,
    flatPath: `v1/${resource}`,
    description: `${action} a ${descWord} for ${resource}`,
    resource,
    parameters:
      rnd() < 0.4
        ? { pageSize: { location: "query", required: false, type: "integer", description: "n" } }
        : {},
    scopes: [],
    specLabel: rnd() < 0.3 ? resource : undefined,
  };
}

/** Reference scorer matching pre-index weights (parity oracle). */
function scoreNaive(op: Operation, terms: string[]): number {
  let score = 0;
  const idSegments = op.id.toLowerCase().split(".");
  const labelLower = op.specLabel?.toLowerCase() ?? "";
  const descLower = op.description.toLowerCase();
  const pathLower = op.path.toLowerCase();
  const methodLower = op.method.toLowerCase();
  const paramNames = Object.keys(op.parameters).map((k) => k.toLowerCase());
  for (const term of terms) {
    if (labelLower && labelLower.includes(term)) score += 6;
    if (idSegments.some((seg) => seg.includes(term))) score += 6;
    if (op.resource.toLowerCase().includes(term)) score += 5;
    if (methodLower === term) score += 3;
    const descWords = tokenize(descLower);
    if (descWords.includes(term)) score += 4;
    else if (descLower.includes(term)) score += 1;
    if (pathLower.includes(term)) score += 3;
    if (paramNames.some((p) => p.includes(term))) score += 2;
  }
  return score;
}

describe("spec-search properties", () => {
  it("FULL_SCAN search agrees with naive scorer on 200 random catalogs", () => {
    const saved = process.env.CLAWQL_SEARCH_FULL_SCAN;
    process.env.CLAWQL_SEARCH_FULL_SCAN = "1";
    const rnd = mulberry32(0x5eac);
    let disagreements = 0;
    try {
      for (let trial = 0; trial < 200; trial++) {
        const n = 20 + Math.floor(rnd() * 80);
        const ops = Array.from({ length: n }, (_, i) => randomOp(rnd, i));
        const qWords = Array.from(
          { length: 1 + Math.floor(rnd() * 3) },
          () => WORDS[Math.floor(rnd() * WORDS.length)]!
        );
        const query = qWords.join(" ");
        const terms = tokenize(query);
        const got = searchOperations(ops, query, Number.POSITIVE_INFINITY);
        const expected = ops
          .map((op, index) => ({ op, score: scoreNaive(op, terms), index }))
          .filter((x) => x.score > 0)
          .sort((a, b) => b.score - a.score || a.index - b.index);
        if (got.length !== expected.length) {
          disagreements += 1;
          expect(got.map((g) => [g.operation.id, g.score])).toEqual(
            expected.map((e) => [e.op.id, e.score])
          );
          break;
        }
        for (let i = 0; i < got.length; i++) {
          if (got[i]!.operation.id !== expected[i]!.op.id || got[i]!.score !== expected[i]!.score) {
            disagreements += 1;
            expect({ id: got[i]!.operation.id, score: got[i]!.score }).toEqual({
              id: expected[i]!.op.id,
              score: expected[i]!.score,
            });
            break;
          }
        }
        if (disagreements) break;
      }
    } finally {
      if (saved === undefined) delete process.env.CLAWQL_SEARCH_FULL_SCAN;
      else process.env.CLAWQL_SEARCH_FULL_SCAN = saved;
    }
    expect(disagreements).toBe(0);
  });

  it("results length ≤ limit and scores are non-increasing", () => {
    const rnd = mulberry32(0x11a7);
    for (let trial = 0; trial < 50; trial++) {
      const ops = Array.from({ length: 100 }, (_, i) => randomOp(rnd, i));
      const limit = 1 + Math.floor(rnd() * 10);
      const out = searchOperations(ops, "list service widget", limit);
      expect(out.length).toBeLessThanOrEqual(limit);
      for (let i = 1; i < out.length; i++) {
        expect(out[i - 1]!.score).toBeGreaterThanOrEqual(out[i]!.score);
      }
    }
  });

  it("catalog meta: matched ≤ total; partial iff matched < total", () => {
    const rnd = mulberry32(0xca7a);
    for (let i = 0; i < 100; i++) {
      const matched = Math.floor(rnd() * 20);
      const total = matched + Math.floor(rnd() * 20);
      const meta = buildSearchCatalogMeta(matched, total, {
        operation: total,
        skill: 0,
        doc: 0,
      });
      expect(meta.matchedCount).toBeLessThanOrEqual(meta.totalCount);
      expect(meta.catalogStatus === "partial").toBe(meta.matchedCount < meta.totalCount);
    }
  });

  it("tokenize drops single-char tokens (documented invariant)", () => {
    expect(tokenize("a list of x services")).toEqual(["list", "of", "services"]);
  });

  it("inverted token expansion matches singular stem against plural token", () => {
    const ops: Operation[] = [
      {
        id: "x.svc.list",
        method: "GET",
        path: "v1/svc",
        flatPath: "v1/svc",
        description: "list widgets",
        resource: "svc",
        parameters: {},
        scopes: [],
      },
    ];
    const hits = searchOperations(ops, "widget", Number.POSITIVE_INFINITY);
    expect(hits.some((h) => h.operation.id === "x.svc.list")).toBe(true);
  });

  it("short inverted result falls back to full scan for mid-token substring", () => {
    const ops: Operation[] = [
      {
        id: "x.other.noop",
        method: "GET",
        path: "v1/other",
        flatPath: "v1/other",
        description: "entirely unrelated",
        resource: "other",
        parameters: {},
        scopes: [],
      },
      {
        id: "x.svc.noop",
        method: "GET",
        path: "v1/svc",
        flatPath: "v1/svc",
        // Mid-token (not a prefix): inverted prefix expansion misses this.
        description: "runs foomicroservicebar worker",
        resource: "svc",
        parameters: {},
        scopes: [],
      },
    ];
    const savedInv = process.env.CLAWQL_SEARCH_INVERTED_ONLY;
    const savedFull = process.env.CLAWQL_SEARCH_FULL_SCAN;
    delete process.env.CLAWQL_SEARCH_INVERTED_ONLY;
    delete process.env.CLAWQL_SEARCH_FULL_SCAN;
    try {
      expect(invertedCandidateIndices(getOperationSearchIndex(ops), tokenize("micro"))).toEqual([]);
      // Default: inverted empty → fall back → descLower.includes("micro")
      const withFallback = searchOperations(ops, "micro", 5);
      expect(withFallback.some((h) => h.operation.id === "x.svc.noop")).toBe(true);

      process.env.CLAWQL_SEARCH_INVERTED_ONLY = "1";
      const noFallback = searchOperations(ops, "micro", 5);
      expect(noFallback.some((h) => h.operation.id === "x.svc.noop")).toBe(false);
    } finally {
      if (savedInv === undefined) delete process.env.CLAWQL_SEARCH_INVERTED_ONLY;
      else process.env.CLAWQL_SEARCH_INVERTED_ONLY = savedInv;
      if (savedFull === undefined) delete process.env.CLAWQL_SEARCH_FULL_SCAN;
      else process.env.CLAWQL_SEARCH_FULL_SCAN = savedFull;
    }
  });

  it("tokenize drops single-char tokens even under FULL_SCAN (documented)", () => {
    expect(tokenize("a list")).toEqual(["list"]);
    const ops: Operation[] = [
      {
        id: "x.svc.noop",
        method: "GET",
        path: "v1/a",
        flatPath: "v1/a",
        description: "a tiny note",
        resource: "a",
        parameters: {},
        scopes: [],
      },
    ];
    process.env.CLAWQL_SEARCH_FULL_SCAN = "1";
    try {
      expect(searchOperations(ops, "a", Number.POSITIVE_INFINITY)).toEqual([]);
    } finally {
      delete process.env.CLAWQL_SEARCH_FULL_SCAN;
    }
  });

  it("warm search over 5k ops beats cold prep+search budget (order-of-magnitude)", () => {
    const rnd = mulberry32(0xfa57);
    const ops = Array.from({ length: 5000 }, (_, i) => randomOp(rnd, i));
    // Cold: build index
    const t0 = performance.now();
    getOperationSearchIndex(ops);
    const coldPrepMs = performance.now() - t0;

    const queries = ["spanner instance", "delete bucket", "list zones", "get commits", "widget"];
    // Warm searches
    const t1 = performance.now();
    for (const q of queries) {
      for (let i = 0; i < 20; i++) searchOperations(ops, q, 10);
    }
    const warmMs = performance.now() - t1;
    const perSearchMs = warmMs / (queries.length * 20);

    // Naive full re-tokenize loop budget (approx old hot path) on same data once
    const t2 = performance.now();
    for (const op of ops) {
      scoreNaive(op, tokenize("spanner instance"));
    }
    const naiveOnceMs = performance.now() - t2;

    // Record for artifacts; warm indexed search should beat naive scan.
    expect(perSearchMs).toBeLessThan(naiveOnceMs);
    expect(coldPrepMs).toBeGreaterThanOrEqual(0);
  });
});
