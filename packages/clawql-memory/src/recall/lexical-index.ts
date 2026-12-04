/**
 * S1 lexical index for memory_recall (parity groundwork + option-1 warm cache).
 *
 * Scoring must stay bit-identical to {@link buildCorpusIdf} + {@link keywordScore}.
 * TF is substring-based (`countOccurrences` on the lowercased body), so a
 * token-only inverted list is not sufficient for exact parity — the snapshot
 * keeps document texts (and derived IDF) and scores with the same formula.
 *
 * Option 1 warm cache: skip body decrypt + IDF rebuild when generation still
 * matches **and** the current vault walk's path list + per-file
 * `(path, size, mtimeNs, ctimeMs)` fingerprint match. The walk/stat pass is
 * intentional — directory mtime alone cannot see in-place edits or subfolder
 * changes. C7 (2k readdir cap) is unchanged — option 2 (trigrams + uncapped
 * enum) removes the per-query walk.
 */

import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { Context, Effect, Layer } from "effect";
import { buildCorpusIdf, keywordScore, type TermIdf, tokenizeQuery } from "./recall.js";

export const LEXICAL_TOKENIZER_ID = "recall_v1" as const;

export type LexicalIndexedDoc = {
  readonly path: string;
  readonly text: string;
};

export type LexicalIndexSnapshot = {
  readonly tokenizerId: typeof LEXICAL_TOKENIZER_ID;
  /** Sorted by path (stable corpus order for a given doc set). */
  readonly docs: readonly LexicalIndexedDoc[];
  readonly idf: TermIdf;
  readonly docCount: number;
};

type LexicalCacheEntry = {
  readonly snapshot: LexicalIndexSnapshot;
  readonly generation: number;
  /** Sorted vault-relative paths that produced the snapshot. */
  readonly walkedPaths: readonly string[];
  /** Hash of per-file (path, size, mtimeNs, ctimeMs) for walkedPaths. */
  readonly walkFingerprint: string;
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

/** Per-vault generation: every ClawQL write bumps this (ingest / erase / index rebuild). */
const vaultGeneration = new Map<string, number>();
/** Warm cache — only written when a reader will use {@link getValidLexicalCache}. */
const vaultLexicalCache = new Map<string, LexicalCacheEntry>();

export function getLexicalVaultGeneration(vaultRoot: string): number {
  return vaultGeneration.get(vaultRoot) ?? 0;
}

/**
 * Bump generation and drop any warm snapshot. Call from ClawQL vault write paths
 * (provider-index rebuild after ingest/erase, etc.).
 */
export function bumpLexicalVaultGeneration(vaultRoot: string): void {
  vaultGeneration.set(vaultRoot, (vaultGeneration.get(vaultRoot) ?? 0) + 1);
  vaultLexicalCache.delete(vaultRoot);
}

/** @deprecated Prefer {@link bumpLexicalVaultGeneration}. */
export function invalidateCachedLexicalIndex(vaultRoot: string): void {
  bumpLexicalVaultGeneration(vaultRoot);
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
 * Fingerprint a vault walk: each file's `(path, size, mtimeNs, ctimeMs)`.
 * `stat` is cheap vs decrypt; `ctimeMs` catches in-place edits even when mtime
 * is restored (same lesson as the sync hash cache).
 */
export async function computeWalkFileFingerprint(
  vaultRoot: string,
  relPaths: readonly string[]
): Promise<string> {
  const sorted = sortVaultRelPaths(relPaths);
  const lines: string[] = [];
  for (const rel of sorted) {
    try {
      const st = await stat(join(vaultRoot, rel));
      // Node exposes bigint ns fields at runtime; @types/node Stats only types *Ms.
      const ns = st as typeof st & { mtimeNs?: bigint };
      const mtimeNs =
        typeof ns.mtimeNs === "bigint"
          ? ns.mtimeNs.toString()
          : String(BigInt(Math.round(st.mtimeMs * 1e6)));
      lines.push(`${rel}\0${st.size}\0${mtimeNs}\0${st.ctimeMs}`);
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
  // Default on: option-1 warm path + parity scoring. Set 0 for legacy rebuild-only.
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
