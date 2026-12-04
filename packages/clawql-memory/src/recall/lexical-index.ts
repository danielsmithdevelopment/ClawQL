/**
 * S1/S2 lexical index for memory_recall (parity groundwork + warm cache + trigrams).
 *
 * Scoring must stay bit-identical to {@link buildCorpusIdf} + {@link keywordScore}.
 * TF is substring-based (`countOccurrences` on the lowercased body), so a
 * token-only inverted list is not sufficient for exact parity — the snapshot
 * keeps document texts (and derived IDF) and scores with the same formula.
 *
 * Option 1 warm cache: skip body decrypt + IDF rebuild when generation still
 * matches **and** the current vault walk's path list + per-file
 * `(path, size, mtimeNs, ctimeNs)` fingerprint match (`stat` with
 * `{ bigint: true }`). The walk/stat pass is intentional — directory mtime
 * alone cannot see in-place edits or subfolder changes.
 *
 * Option 2: character trigram postings select candidate docs; exact
 * `keywordScore` runs only on those candidates. Short query terms (< 3 chars)
 * fall back to a linear scan. Paired with uncapped sorted vault listing
 * (`CLAWQL_MEMORY_RECALL_MAX_FILES` default 0) this closes C7.
 */

import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { Context, Effect, Layer } from "effect";
import {
  buildCorpusIdf,
  countOccurrences,
  keywordScore,
  type TermIdf,
  tokenizeQuery,
} from "./recall.js";

export const LEXICAL_TOKENIZER_ID = "recall_v1" as const;

export type LexicalIndexedDoc = {
  readonly path: string;
  readonly text: string;
};

export type LexicalIndexSnapshot = {
  readonly tokenizerId: typeof LEXICAL_TOKENIZER_ID;
  /** Sorted by path (stable corpus order for a given doc set). */
  readonly docs: readonly LexicalIndexedDoc[];
  /** Parallel to docs — lowercased bodies for trigram verify + TF. */
  readonly lowers: readonly string[];
  /**
   * Character trigram → sorted doc indices (docs whose lowercased body
   * contains that trigram at least once). Used only for candidate selection;
   * scores still come from {@link keywordScore}.
   */
  readonly trigramPostings: ReadonlyMap<string, readonly number[]>;
  readonly idf: TermIdf;
  readonly docCount: number;
};

type LexicalCacheEntry = {
  readonly snapshot: LexicalIndexSnapshot;
  readonly generation: number;
  /** Sorted vault-relative paths that produced the snapshot. */
  readonly walkedPaths: readonly string[];
  /** Hash of per-file (path, size, mtimeNs, ctimeNs) for walkedPaths. */
  readonly walkFingerprint: string;
};

function trigramsOf(lower: string): string[] {
  if (lower.length < 3) return [];
  const out: string[] = [];
  for (let i = 0; i <= lower.length - 3; i++) {
    out.push(lower.slice(i, i + 3));
  }
  return out;
}

function uniqueTrigrams(lower: string): string[] {
  if (lower.length < 3) {
    // Index whole short strings so very short notes remain findable via postings
    // when a query term equals the whole body; len<3 query terms still scan.
    return lower.length >= 2 ? [lower] : [];
  }
  return [...new Set(trigramsOf(lower))];
}

function buildTrigramPostings(lowers: readonly string[]): Map<string, number[]> {
  const map = new Map<string, number[]>();
  for (let di = 0; di < lowers.length; di++) {
    for (const g of uniqueTrigrams(lowers[di]!)) {
      const arr = map.get(g);
      if (arr) arr.push(di);
      else map.set(g, [di]);
    }
  }
  return map;
}

/** Two-pointer intersect of ascending posting lists. */
function intersectPostings(a: readonly number[], b: readonly number[]): number[] {
  const out: number[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const av = a[i]!;
    const bv = b[j]!;
    if (av < bv) i++;
    else if (av > bv) j++;
    else {
      out.push(av);
      i++;
      j++;
    }
  }
  return out;
}

/**
 * Doc indices that may score > 0 for `term` (substring TF).
 * Terms shorter than 3 characters scan all lowers; longer terms use trigram
 * intersection then exact `countOccurrences` verification.
 */
export function candidateIndicesForTerm(
  term: string,
  lowers: readonly string[],
  trigramPostings: ReadonlyMap<string, readonly number[]>
): number[] {
  if (term.length < 2) return [];
  if (term.length < 3) {
    const out: number[] = [];
    for (let i = 0; i < lowers.length; i++) {
      if (countOccurrences(lowers[i]!, term) > 0) out.push(i);
    }
    return out;
  }
  const grams = trigramsOf(term);
  let cur: readonly number[] | undefined;
  for (const g of grams) {
    const posting = trigramPostings.get(g);
    if (!posting) return [];
    cur = cur === undefined ? posting : intersectPostings(cur, posting);
    if (cur.length === 0) return [];
  }
  if (!cur) return [];
  return cur.filter((i) => countOccurrences(lowers[i]!, term) > 0);
}

/** Union of per-term candidates for a full query. */
export function candidateIndicesForQuery(query: string, index: LexicalIndexSnapshot): Set<number> {
  const terms = tokenizeQuery(query);
  const out = new Set<number>();
  for (const t of terms) {
    for (const i of candidateIndicesForTerm(t, index.lowers, index.trigramPostings)) {
      out.add(i);
    }
  }
  return out;
}

/** Build a snapshot over an arbitrary doc set (oracle / cache insert). */
export function buildLexicalIndex(docs: readonly LexicalIndexedDoc[]): LexicalIndexSnapshot {
  const sorted = [...docs].sort((a, b) => a.path.localeCompare(b.path, "en"));
  const lowers = sorted.map((d) => d.text.toLowerCase());
  const idf = buildCorpusIdf(sorted.map((d) => d.text));
  return {
    tokenizerId: LEXICAL_TOKENIZER_ID,
    docs: sorted,
    lowers,
    trigramPostings: buildTrigramPostings(lowers),
    idf,
    docCount: sorted.length,
  };
}

/**
 * Path → lexical score (no catalog/ontology/stale boosts).
 * Option 2: only candidate docs run {@link keywordScore}; others stay 0.
 */
export function scoreLexicalIndex(query: string, index: LexicalIndexSnapshot): Map<string, number> {
  const out = new Map<string, number>();
  for (const d of index.docs) {
    out.set(d.path, 0);
  }
  const candidates = candidateIndicesForQuery(query, index);
  for (const i of candidates) {
    const d = index.docs[i]!;
    out.set(d.path, keywordScore(query, d.text, index.idf));
  }
  return out;
}

/** Full-scan oracle over the same path set (acceptance for S1 / S2). */
export function scoreFullScanOracle(
  query: string,
  docs: readonly LexicalIndexedDoc[]
): Map<string, number> {
  const sorted = [...docs].sort((a, b) => a.path.localeCompare(b.path, "en"));
  const idf = buildCorpusIdf(sorted.map((d) => d.text));
  const out = new Map<string, number>();
  for (const d of sorted) {
    out.set(d.path, keywordScore(query, d.text, idf));
  }
  return out;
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

/** Per-vault generation: every ClawQL write bumps this (ingest / erase / index rebuild). */
const vaultGeneration = new Map<string, number>();
/** Warm cache — only written when a reader will use {@link getValidLexicalCache}. */
const vaultLexicalCache = new Map<string, LexicalCacheEntry>();

export function getLexicalVaultGeneration(vaultRoot: string): number {
  return vaultGeneration.get(vaultRoot) ?? 0;
}

/**
 * Bump generation and drop any warm snapshot. Prefer
 * {@link applyLexicalVaultMutation} when the write's plaintext is known so the
 * next recall can stay warm (O(written) instead of O(vault) decrypt).
 */
export function bumpLexicalVaultGeneration(vaultRoot: string): void {
  vaultGeneration.set(vaultRoot, (vaultGeneration.get(vaultRoot) ?? 0) + 1);
  vaultLexicalCache.delete(vaultRoot);
}

/** @deprecated Prefer {@link bumpLexicalVaultGeneration}. */
export function invalidateCachedLexicalIndex(vaultRoot: string): void {
  bumpLexicalVaultGeneration(vaultRoot);
}

export type LexicalVaultMutation = {
  readonly upserts?: readonly LexicalIndexedDoc[];
  readonly deletes?: readonly string[];
};

/**
 * Apply a ClawQL vault write to the warm lexical snapshot when one exists.
 * Bumps generation and refreshes the walk fingerprint so the next recall can
 * warm-hit without re-reading the whole vault. Falls back to
 * {@link bumpLexicalVaultGeneration} when there is no cache to salvage.
 */
export async function applyLexicalVaultMutation(
  vaultRoot: string,
  mutation: LexicalVaultMutation
): Promise<"incremental" | "invalidated"> {
  const entry = vaultLexicalCache.get(vaultRoot);
  const upserts = mutation.upserts ?? [];
  const deletes = mutation.deletes ?? [];
  if (!entry || (upserts.length === 0 && deletes.length === 0)) {
    bumpLexicalVaultGeneration(vaultRoot);
    return "invalidated";
  }

  let snap: LexicalIndexSnapshot | null = entry.snapshot;
  if (deletes.length > 0) {
    snap = deleteLexicalDocs(snap, deletes);
  }
  if (upserts.length > 0) {
    snap = upsertLexicalDocs(snap, upserts);
  }
  if (!snap) {
    bumpLexicalVaultGeneration(vaultRoot);
    return "invalidated";
  }

  const nextGen = (vaultGeneration.get(vaultRoot) ?? 0) + 1;
  vaultGeneration.set(vaultRoot, nextGen);
  const walkedSorted = sortVaultRelPaths(snap.docs.map((d) => d.path));
  // Include mutation paths that may not yet be in snap.docs (should not happen
  // after upsert) and drop deletes — walked list must match the next recall walk.
  const walkFingerprint = await computeWalkFileFingerprint(vaultRoot, walkedSorted);
  vaultLexicalCache.set(vaultRoot, {
    snapshot: snap,
    generation: nextGen,
    walkedPaths: walkedSorted,
    walkFingerprint,
  });
  return "incremental";
}

export function sortVaultRelPaths(paths: readonly string[]): string[] {
  return [...paths].map((p) => p.replace(/\\/g, "/")).sort((a, b) => a.localeCompare(b, "en"));
}

function pathsEqualSorted(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Fingerprint a vault walk: each file's `(path, size, mtimeNs, ctimeNs)`.
 * Uses `stat(..., { bigint: true })` so ns fields are real, not derived from
 * `mtimeMs`. `ctimeNs` catches in-place edits even when mtime is restored.
 */
export async function computeWalkFileFingerprint(
  vaultRoot: string,
  relPaths: readonly string[]
): Promise<string> {
  const sorted = sortVaultRelPaths(relPaths);
  const lines: string[] = [];
  for (const rel of sorted) {
    try {
      const st = await stat(join(vaultRoot, rel), { bigint: true });
      lines.push(
        `${rel}\0${st.size.toString()}\0${st.mtimeNs.toString()}\0${st.ctimeNs.toString()}`
      );
    } catch {
      lines.push(`${rel}\0missing`);
    }
  }
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

/**
 * Return a warm snapshot when generation matches **and** the current walk's
 * path list + per-file fingerprint match the cached entry.
 */
export async function getValidLexicalCache(
  vaultRoot: string,
  walkedPaths: readonly string[]
): Promise<LexicalIndexSnapshot | undefined> {
  const entry = vaultLexicalCache.get(vaultRoot);
  if (!entry) return undefined;
  const gen = vaultGeneration.get(vaultRoot) ?? 0;
  if (entry.generation !== gen) {
    vaultLexicalCache.delete(vaultRoot);
    return undefined;
  }
  const walkedSorted = sortVaultRelPaths(walkedPaths);
  if (!pathsEqualSorted(walkedSorted, entry.walkedPaths)) {
    vaultLexicalCache.delete(vaultRoot);
    return undefined;
  }
  const fp = await computeWalkFileFingerprint(vaultRoot, walkedSorted);
  if (fp !== entry.walkFingerprint) {
    vaultLexicalCache.delete(vaultRoot);
    return undefined;
  }
  return entry.snapshot;
}

/**
 * Store a snapshot for later {@link getValidLexicalCache} hits.
 * `walkedPaths` must be the vault walk used for this corpus (creates/deletes).
 */
export async function putLexicalCache(
  vaultRoot: string,
  snapshot: LexicalIndexSnapshot,
  walkedPaths: readonly string[] = snapshot.docs.map((d) => d.path)
): Promise<void> {
  const generation = vaultGeneration.get(vaultRoot) ?? 0;
  const walkedSorted = sortVaultRelPaths(walkedPaths);
  const walkFingerprint = await computeWalkFileFingerprint(vaultRoot, walkedSorted);
  vaultLexicalCache.set(vaultRoot, {
    snapshot,
    generation,
    walkedPaths: walkedSorted,
    walkFingerprint,
  });
}

/** Test helper — clear caches and generations. */
export function clearAllLexicalIndexCachesForTests(): void {
  vaultLexicalCache.clear();
  vaultGeneration.clear();
}

export function lexicalIndexEnabled(): boolean {
  const v = process.env.CLAWQL_MEMORY_LEXICAL_INDEX?.trim();
  if (v === "0") return false;
  // Default on: option-1 warm path + option-2 trigram candidates. Set 0 for legacy rebuild-only.
  return true;
}

export class MemoryLexicalIndexService extends Context.Service<
  MemoryLexicalIndexService,
  {
    readonly getValid: (
      vault: string,
      walkedPaths: readonly string[]
    ) => Effect.Effect<LexicalIndexSnapshot | undefined>;
    readonly put: (
      vault: string,
      index: LexicalIndexSnapshot,
      walkedPaths?: readonly string[]
    ) => Effect.Effect<void>;
    readonly bump: (vault: string) => Effect.Effect<void>;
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
      getValid: (vault, walkedPaths) =>
        Effect.promise(() => getValidLexicalCache(vault, walkedPaths)).pipe(
          Effect.catch(() => Effect.succeed(undefined as LexicalIndexSnapshot | undefined))
        ),
      put: (vault, index, walkedPaths) =>
        Effect.promise(() => putLexicalCache(vault, index, walkedPaths)).pipe(Effect.ignore),
      bump: (vault) => Effect.sync(() => bumpLexicalVaultGeneration(vault)),
      build: (docs) => Effect.sync(() => buildLexicalIndex(docs)),
      score: (query, index) => Effect.sync(() => scoreLexicalIndex(query, index)),
    })
  );
}

/** Re-export tokenize for callers that only need query terms. */
export { tokenizeQuery };
