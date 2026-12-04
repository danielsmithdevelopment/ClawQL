/**
 * S1 persistent-ready lexical index for memory_recall.
 *
 * Scoring must stay bit-identical to {@link buildCorpusIdf} + {@link keywordScore}.
 * TF is substring-based (`countOccurrences` on the lowercased body), so a
 * token-only inverted list is not sufficient for exact parity — this snapshot
 * keeps document texts (and derived IDF) and scores with the same formula.
 *
 * Warm-cache wins: skip disk re-read + IDF rebuild across recalls; paths are
 * sorted so N>2k corpora are deterministic (C7).
 */

import { Context, Effect, Layer } from "effect";
import { buildCorpusIdf, keywordScore, type TermIdf, tokenizeQuery } from "./recall.js";

export const LEXICAL_TOKENIZER_ID = "recall_v1" as const;

export type LexicalIndexedDoc = {
  readonly path: string;
  readonly text: string;
};

export type LexicalIndexSnapshot = {
  readonly tokenizerId: typeof LEXICAL_TOKENIZER_ID;
  /** Sorted by path (stable corpus order). */
  readonly docs: readonly LexicalIndexedDoc[];
  readonly idf: TermIdf;
  readonly docCount: number;
};

/** Build a snapshot over an arbitrary doc set (oracle / cache insert). */
export function buildLexicalIndex(docs: readonly LexicalIndexedDoc[]): LexicalIndexSnapshot {
  const sorted = [...docs].sort((a, b) => a.path.localeCompare(b.path, "en"));
  const idf = buildCorpusIdf(sorted.map((d) => d.text));
  return {
    tokenizerId: LEXICAL_TOKENIZER_ID,
    docs: sorted,
    idf,
    docCount: sorted.length,
  };
}

/** Path → lexical score (no catalog/ontology/stale boosts). */
export function scoreLexicalIndex(query: string, index: LexicalIndexSnapshot): Map<string, number> {
  const out = new Map<string, number>();
  for (const d of index.docs) {
    out.set(d.path, keywordScore(query, d.text, index.idf));
  }
  return out;
}

/** Full-scan oracle over the same path set (acceptance for S1 / S2). */
export function scoreFullScanOracle(
  query: string,
  docs: readonly LexicalIndexedDoc[]
): Map<string, number> {
  return scoreLexicalIndex(query, buildLexicalIndex(docs));
}

export function lexicalScoresEqual(
  a: ReadonlyMap<string, number>,
  b: ReadonlyMap<string, number>
): boolean {
  if (a.size !== b.size) return false;
  for (const [path, score] of a) {
    if (b.get(path) !== score) return false;
  }
  return true;
}

/** Upsert/replace docs by path; returns a new snapshot. */
export function upsertLexicalDocs(
  index: LexicalIndexSnapshot | null,
  updates: readonly LexicalIndexedDoc[]
): LexicalIndexSnapshot {
  const byPath = new Map<string, LexicalIndexedDoc>();
  if (index) {
    for (const d of index.docs) byPath.set(d.path, d);
  }
  for (const u of updates) byPath.set(u.path, u);
  return buildLexicalIndex([...byPath.values()]);
}

export function deleteLexicalDocs(
  index: LexicalIndexSnapshot | null,
  paths: readonly string[]
): LexicalIndexSnapshot | null {
  if (!index) return null;
  const drop = new Set(paths);
  const kept = index.docs.filter((d) => !drop.has(d.path));
  if (kept.length === 0) return null;
  return buildLexicalIndex(kept);
}

/** In-process cache keyed by absolute vault root (S1 warm path). */
const vaultLexicalCache = new Map<string, LexicalIndexSnapshot>();

export function getCachedLexicalIndex(vaultRoot: string): LexicalIndexSnapshot | undefined {
  return vaultLexicalCache.get(vaultRoot);
}

export function setCachedLexicalIndex(vaultRoot: string, index: LexicalIndexSnapshot): void {
  vaultLexicalCache.set(vaultRoot, index);
}

export function invalidateCachedLexicalIndex(vaultRoot: string): void {
  vaultLexicalCache.delete(vaultRoot);
}

/** Test helper — clear all vault caches. */
export function clearAllLexicalIndexCachesForTests(): void {
  vaultLexicalCache.clear();
}

export function lexicalIndexEnabled(): boolean {
  const v = process.env.CLAWQL_MEMORY_LEXICAL_INDEX?.trim();
  if (v === "0") return false;
  // Default on for S1 once wired; set CLAWQL_MEMORY_LEXICAL_INDEX=0 to force legacy rebuild.
  return true;
}

export class MemoryLexicalIndexService extends Context.Service<
  MemoryLexicalIndexService,
  {
    readonly get: (vault: string) => Effect.Effect<LexicalIndexSnapshot | undefined>;
    readonly set: (vault: string, index: LexicalIndexSnapshot) => Effect.Effect<void>;
    readonly invalidate: (vault: string) => Effect.Effect<void>;
    readonly build: (docs: readonly LexicalIndexedDoc[]) => Effect.Effect<LexicalIndexSnapshot>;
    readonly score: (
      query: string,
      index: LexicalIndexSnapshot
    ) => Effect.Effect<Map<string, number>>;
  }
>()("clawql/MemoryLexicalIndexService") {}

export function memoryLexicalIndexLiveLayer(): Layer.Layer<MemoryLexicalIndexService> {
  return Layer.succeed(
    MemoryLexicalIndexService,
    MemoryLexicalIndexService.of({
      get: (vault) => Effect.sync(() => getCachedLexicalIndex(vault)),
      set: (vault, index) => Effect.sync(() => setCachedLexicalIndex(vault, index)),
      invalidate: (vault) => Effect.sync(() => invalidateCachedLexicalIndex(vault)),
      build: (docs) => Effect.sync(() => buildLexicalIndex(docs)),
      score: (query, index) => Effect.sync(() => scoreLexicalIndex(query, index)),
    })
  );
}

/** Re-export tokenize for callers that only need query terms. */
export { tokenizeQuery };
