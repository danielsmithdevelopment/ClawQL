/**
 * S1 lexical index for memory_recall (parity groundwork + option-1 warm cache).
 *
 * Scoring must stay bit-identical to {@link buildCorpusIdf} + {@link keywordScore}.
 * TF is substring-based (`countOccurrences` on the lowercased body), so a
 * token-only inverted list is not sufficient for exact parity — the snapshot
 * keeps document texts (and derived IDF) and scores with the same formula.
 *
 * Option 1 warm cache: skip disk re-read + IDF rebuild across recalls when the
 * vault generation (ClawQL writes) and external fingerprint still match.
 * Scoring remains a linear pass over cached texts. C7 (2k readdir cap) is
 * unchanged here — that needs option 2 (trigram candidates + uncapped enum).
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
  readonly externalFingerprint: string;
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

/**
 * Cheap external-change fingerprint: memory.db mtime+size when present, else
 * scan-root directory mtime. Obsidian edits that skip ClawQL still invalidate.
 */
export async function computeLexicalExternalFingerprint(vaultRoot: string): Promise<string> {
  const parts: string[] = [];
  try {
    const { resolveMemoryDatabasePath } = await import("../db/memory-db.js");
    const absDb = resolveMemoryDatabasePath(vaultRoot);
    const st = await stat(absDb);
    parts.push(`db:${st.mtimeMs}:${st.size}`);
  } catch {
    parts.push("db:missing");
  }
  try {
    const scan =
      process.env.CLAWQL_MEMORY_RECALL_SCAN_ROOT?.trim().replace(/^\/+|\/+$/g, "") || "Memory";
    const st = await stat(join(vaultRoot, scan));
    parts.push(`scan:${st.mtimeMs}`);
  } catch {
    parts.push("scan:missing");
  }
  return createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 32);
}

/**
 * Return a warm snapshot only when generation + external fingerprint still match.
 * Does not rebuild — miss means the caller must load from disk.
 */
export async function getValidLexicalCache(
  vaultRoot: string
): Promise<LexicalIndexSnapshot | undefined> {
  const entry = vaultLexicalCache.get(vaultRoot);
  if (!entry) return undefined;
  const gen = vaultGeneration.get(vaultRoot) ?? 0;
  if (entry.generation !== gen) {
    vaultLexicalCache.delete(vaultRoot);
    return undefined;
  }
  const fp = await computeLexicalExternalFingerprint(vaultRoot);
  if (fp !== entry.externalFingerprint) {
    vaultLexicalCache.delete(vaultRoot);
    return undefined;
  }
  return entry.snapshot;
}

/**
 * Store a snapshot for later {@link getValidLexicalCache} hits.
 * Only call after a successful full corpus load that a future recall will reuse.
 */
export async function putLexicalCache(
  vaultRoot: string,
  snapshot: LexicalIndexSnapshot
): Promise<void> {
  const generation = vaultGeneration.get(vaultRoot) ?? 0;
  const externalFingerprint = await computeLexicalExternalFingerprint(vaultRoot);
  vaultLexicalCache.set(vaultRoot, { snapshot, generation, externalFingerprint });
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
    readonly getValid: (vault: string) => Effect.Effect<LexicalIndexSnapshot | undefined>;
    readonly put: (vault: string, index: LexicalIndexSnapshot) => Effect.Effect<void>;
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
      getValid: (vault) =>
        Effect.promise(() => getValidLexicalCache(vault)).pipe(
          Effect.catch(() => Effect.succeed(undefined as LexicalIndexSnapshot | undefined))
        ),
      put: (vault, index) =>
        Effect.promise(() => putLexicalCache(vault, index)).pipe(Effect.ignore),
      bump: (vault) => Effect.sync(() => bumpLexicalVaultGeneration(vault)),
      build: (docs) => Effect.sync(() => buildLexicalIndex(docs)),
      score: (query, index) => Effect.sync(() => scoreLexicalIndex(query, index)),
    })
  );
}

/** Re-export tokenize for callers that only need query terms. */
export { tokenizeQuery };
