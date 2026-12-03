/**
 * spec-search.ts
 *
 * Lightweight keyword search over Cloud Run / OpenAPI operations **and**
 * SkillIndexEntry rows (8.0 Skills-over-MCP — same ranking surface as tools).
 *
 * Hot path: precompute per-operation search prep + inverted token index once per
 * `operations` array identity (WeakMap), then score only candidates that can
 * match any query term (exact token or substring haystack). Ranking weights are
 * unchanged vs the prior full scan.
 */

import { Effect } from "effect";
import type { SkillIndexEntry } from "clawql-core";
import type { DocSearchResult } from "../search/docs-index.js";
import type { Operation } from "./operation-types.js";

export interface OperationSearchResult {
  readonly kind: "operation";
  readonly operation: Operation;
  readonly score: number;
  readonly matchedOn: string[];
}

export interface SkillSearchResult {
  readonly kind: "skill";
  readonly skill: SkillIndexEntry;
  readonly score: number;
  readonly matchedOn: string[];
}

/** @deprecated Prefer {@link OperationSearchResult} — kept for call sites during migration. */
export type SearchResult = OperationSearchResult;

export type RankedSearchHit = OperationSearchResult | SkillSearchResult | DocSearchResult;

/** Whether the returned `results[]` includes every ranked match. */
export type SearchCatalogStatus = "complete" | "partial";

/** Per-source match totals (before shared limit truncation). */
export type SearchSourceCounts = {
  readonly operation: number;
  readonly skill: number;
  readonly doc: number;
};

/** Catalog completeness envelope for MCP `search` responses. */
export type SearchCatalogMeta = {
  readonly catalogStatus: SearchCatalogStatus;
  readonly matchedCount: number;
  readonly totalCount: number;
  readonly message: string;
  readonly countsBySource: SearchSourceCounts;
};

const WEIGHTS = {
  operationIdSegment: 6,
  resourceName: 5,
  descriptionExact: 4,
  path: 3,
  httpMethod: 3,
  parameterName: 2,
  descriptionPartial: 1,
};

/** Precomputed fields for one operation — shared by scoring + inverted index. */
export type OperationSearchPrep = {
  readonly operation: Operation;
  readonly idSegments: readonly string[];
  readonly labelLower: string;
  readonly resourceLower: string;
  readonly descLower: string;
  readonly descWordSet: ReadonlySet<string>;
  readonly pathLower: string;
  readonly methodLower: string;
  readonly paramNames: readonly string[];
};

type OperationSearchIndex = {
  readonly prep: readonly OperationSearchPrep[];
  /** token → op indices that contain that exact token in any searchable field. */
  readonly inverted: ReadonlyMap<string, readonly number[]>;
  /** Sorted inverted keys for prefix candidate expansion. */
  readonly tokensSorted: readonly string[];
};

const searchIndexCache = new WeakMap<readonly Operation[], OperationSearchIndex>();

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1);
}

function buildOperationSearchPrep(op: Operation): OperationSearchPrep {
  const idLower = op.id.toLowerCase();
  const idSegments = idLower.split(".");
  const labelLower = op.specLabel?.toLowerCase() ?? "";
  const resourceLower = op.resource.toLowerCase();
  const descLower = op.description.toLowerCase();
  const pathLower = op.path.toLowerCase();
  const methodLower = op.method.toLowerCase();
  const paramNames = Object.keys(op.parameters).map((k) => k.toLowerCase());
  const descWordSet = new Set(tokenize(descLower));
  return {
    operation: op,
    idSegments,
    labelLower,
    resourceLower,
    descLower,
    descWordSet,
    pathLower,
    methodLower,
    paramNames,
  };
}

function collectPrepTokens(prep: OperationSearchPrep): string[] {
  const tokens = new Set<string>();
  for (const seg of prep.idSegments) {
    for (const t of tokenize(seg)) tokens.add(t);
    if (seg.length > 1) tokens.add(seg);
  }
  for (const t of tokenize(prep.labelLower)) tokens.add(t);
  for (const t of tokenize(prep.resourceLower)) tokens.add(t);
  for (const t of prep.descWordSet) tokens.add(t);
  for (const t of tokenize(prep.pathLower)) tokens.add(t);
  if (prep.methodLower.length > 1) tokens.add(prep.methodLower);
  for (const p of prep.paramNames) {
    for (const t of tokenize(p)) tokens.add(t);
    if (p.length > 1) tokens.add(p);
  }
  return [...tokens];
}

/** Build (or reuse) prep + inverted index for an operations array. */
export function getOperationSearchIndex(operations: readonly Operation[]): OperationSearchIndex {
  const cached = searchIndexCache.get(operations);
  if (cached) return cached;

  const prep = operations.map(buildOperationSearchPrep);
  const invertedLists = new Map<string, number[]>();
  for (let i = 0; i < prep.length; i++) {
    for (const token of collectPrepTokens(prep[i]!)) {
      const list = invertedLists.get(token);
      if (list) list.push(i);
      else invertedLists.set(token, [i]);
    }
  }
  const inverted = new Map<string, readonly number[]>();
  for (const [k, v] of invertedLists) inverted.set(k, v);
  const tokensSorted = [...inverted.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const index: OperationSearchIndex = { prep, inverted, tokensSorted };
  searchIndexCache.set(operations, index);
  return index;
}

/** Lower-bound index of the first token >= prefix in a sorted token list. */
function lowerBoundToken(sorted: readonly string[], prefix: string): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid]! < prefix) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Candidate indices from the inverted index: exact token hits, plus tokens that
 * **start with** the query term (prefix expansion via binary search — covers
 * singular→plural stems like `widget`→`widgets`). Misses mid-token infix and
 * single-char terms — see property COUNTEREXAMPLE.
 */
export function invertedCandidateIndices(
  index: OperationSearchIndex,
  terms: readonly string[]
): number[] {
  if (terms.length === 0) return [];
  const hit = new Set<number>();
  const { inverted, tokensSorted } = index;
  for (const term of terms) {
    const exact = inverted.get(term);
    if (exact) {
      for (const i of exact) hit.add(i);
    }
    // Prefix expansion: tokensSorted[i].startsWith(term) for a contiguous range.
    let i = lowerBoundToken(tokensSorted, term);
    while (i < tokensSorted.length) {
      const token = tokensSorted[i]!;
      if (!token.startsWith(term)) break;
      const ids = inverted.get(token);
      if (ids) {
        for (const idx of ids) hit.add(idx);
      }
      i += 1;
    }
  }
  return [...hit];
}

/**
 * Prefer inverted-token candidates first (large-catalog fast path). When the
 * inverted pass returns fewer hits than `limit`, {@link searchOperations} falls
 * back to a full prep scan so partial-word matches are not dropped.
 * Force full scan always: `CLAWQL_SEARCH_FULL_SCAN=1`.
 * Force inverted-only with no fallback: `CLAWQL_SEARCH_INVERTED_ONLY=1` and
 * unset FULL_SCAN (tests / microbench).
 */
export function searchInvertedOnlyEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const full = (env.CLAWQL_SEARCH_FULL_SCAN ?? "").trim().toLowerCase();
  if (full === "1" || full === "true" || full === "yes" || full === "on") return false;
  return true;
}

/** When true, never fall back to full scan after a short inverted result set. */
export function searchInvertedNoFallbackEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const t = (env.CLAWQL_SEARCH_INVERTED_ONLY ?? "").trim().toLowerCase();
  return t === "1" || t === "true" || t === "yes" || t === "on";
}

function scorePreparedOperation(
  prep: OperationSearchPrep,
  terms: readonly string[]
): { score: number; matchedOn: string[] } {
  let score = 0;
  const matchedOn: string[] = [];

  for (const term of terms) {
    if (prep.labelLower && prep.labelLower.includes(term)) {
      score += WEIGHTS.operationIdSegment;
      matchedOn.push(`spec:${prep.labelLower}`);
    }
    if (prep.idSegments.some((seg) => seg.includes(term))) {
      score += WEIGHTS.operationIdSegment;
      matchedOn.push(`id:${prep.operation.id}`);
    }
    if (prep.resourceLower.includes(term)) {
      score += WEIGHTS.resourceName;
      matchedOn.push(`resource:${prep.operation.resource}`);
    }
    if (prep.methodLower === term) {
      score += WEIGHTS.httpMethod;
      matchedOn.push(`method:${prep.operation.method}`);
    }
    if (prep.descWordSet.has(term)) {
      score += WEIGHTS.descriptionExact;
      matchedOn.push(`description`);
    } else if (prep.descLower.includes(term)) {
      score += WEIGHTS.descriptionPartial;
      matchedOn.push(`description(partial)`);
    }
    if (prep.pathLower.includes(term)) {
      score += WEIGHTS.path;
      matchedOn.push(`path:${prep.operation.flatPath}`);
    }
    if (prep.paramNames.some((p) => p.includes(term))) {
      score += WEIGHTS.parameterName;
      matchedOn.push(`param`);
    }
  }

  return { score, matchedOn: [...new Set(matchedOn)] };
}

function scoreIndices(
  index: OperationSearchIndex,
  indices: readonly number[],
  terms: readonly string[]
): Array<OperationSearchResult & { readonly index: number }> {
  const scored: Array<OperationSearchResult & { readonly index: number }> = [];
  for (const i of indices) {
    const prep = index.prep[i]!;
    const { score, matchedOn } = scorePreparedOperation(prep, terms);
    if (score > 0) {
      scored.push({
        kind: "operation",
        operation: prep.operation,
        score,
        matchedOn,
        index: i,
      });
    }
  }
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored;
}

/**
 * Search operations by natural-language query.
 * Returns top `limit` results sorted by descending score.
 *
 * Uses a WeakMap-cached prep index plus an inverted token index. Default tries
 * inverted candidates first; if that yields fewer than `limit` hits, falls back
 * to a full prep scan so partial-word matches are not lost. Set
 * `CLAWQL_SEARCH_FULL_SCAN=1` to always full-scan, or
 * `CLAWQL_SEARCH_INVERTED_ONLY=1` to disable the short-result fallback.
 */
export function searchOperations(
  operations: Operation[],
  query: string,
  limit = 5
): OperationSearchResult[] {
  const terms = tokenize(query);
  if (terms.length === 0) return [];

  const index = getOperationSearchIndex(operations);
  const preferInverted = searchInvertedOnlyEnabled();
  const noFallback = searchInvertedNoFallbackEnabled();

  let scored = preferInverted
    ? scoreIndices(index, invertedCandidateIndices(index, terms), terms)
    : scoreIndices(
        index,
        index.prep.map((_, i) => i),
        terms
      );

  if (preferInverted && !noFallback && scored.length < limit) {
    scored = scoreIndices(
      index,
      index.prep.map((_, i) => i),
      terms
    );
  }

  return scored.slice(0, limit).map(({ kind, operation, score, matchedOn }) => ({
    kind,
    operation,
    score,
    matchedOn,
  }));
}

const SKILL_WEIGHTS = {
  skillId: 6,
  name: 5,
  descriptionExact: 4,
  descriptionPartial: 1,
  /** Floor so `applicability: always` skills stay candidates every pass (§8.5). */
  alwaysBase: 0.5,
};

/** Score a skill index entry against query terms. */
export function scoreSkillIndexEntry(
  entry: SkillIndexEntry,
  query: string
): { score: number; matchedOn: string[] } {
  const terms = tokenize(query);
  let score = 0;
  const matchedOn: string[] = [];

  const idLower = entry.skillId.toLowerCase();
  const nameLower = entry.name.toLowerCase();
  const descLower = entry.description.toLowerCase();
  const descWords = tokenize(descLower);
  const nameWords = tokenize(nameLower);
  const idParts = idLower.split(/[^a-z0-9]+/);

  if (terms.length === 0) {
    if (entry.applicability === "always") {
      return { score: SKILL_WEIGHTS.alwaysBase, matchedOn: ["applicability:always"] };
    }
    return { score: 0, matchedOn: [] };
  }

  for (const term of terms) {
    if (idLower.includes(term) || idParts.includes(term)) {
      score += SKILL_WEIGHTS.skillId;
      matchedOn.push(`skillId:${entry.skillId}`);
    }
    if (nameLower.includes(term) || nameWords.includes(term)) {
      score += SKILL_WEIGHTS.name;
      matchedOn.push(`name:${entry.name}`);
    }
    if (descWords.includes(term)) {
      score += SKILL_WEIGHTS.descriptionExact;
      matchedOn.push("description");
    } else if (descLower.includes(term)) {
      score += SKILL_WEIGHTS.descriptionPartial;
      matchedOn.push("description(partial)");
    }
  }

  if (entry.applicability === "always" && score === 0) {
    score = SKILL_WEIGHTS.alwaysBase;
    matchedOn.push("applicability:always");
  }

  return { score, matchedOn: [...new Set(matchedOn)] };
}

/**
 * Rank skills for inclusion in unified search.
 * - `always`: always a candidate (base score if no term match)
 * - `query-matched`: only when score > alwaysBase floor from real matches
 */
export function searchSkills(
  skills: readonly SkillIndexEntry[],
  query: string,
  limit = 5
): SkillSearchResult[] {
  const results: SkillSearchResult[] = [];
  for (const skill of skills) {
    const { score, matchedOn } = scoreSkillIndexEntry(skill, query);
    if (skill.applicability === "always") {
      if (score > 0) results.push({ kind: "skill", skill, score, matchedOn });
      continue;
    }
    if (score > SKILL_WEIGHTS.alwaysBase) {
      results.push({ kind: "skill", skill, score, matchedOn });
    }
  }
  return results.sort((a, b) => b.score - a.score).slice(0, limit);
}

/** Merge operation + skill + doc hits, sort by score, apply shared limit. */
export function mergeRankedHits(
  operations: readonly OperationSearchResult[],
  skills: readonly SkillSearchResult[],
  limit: number,
  docs: readonly DocSearchResult[] = []
): RankedSearchHit[] {
  return [...operations, ...skills, ...docs].sort((a, b) => b.score - a.score).slice(0, limit);
}

/**
 * Build COMPLETE / PARTIAL catalog meta from returned vs total match counts.
 * `matchedCount` is what appears in `results[]`; `totalCount` is all ranked hits.
 */
export const buildSearchCatalogMetaEffect = (
  matchedCount: number,
  totalCount: number,
  countsBySource: SearchSourceCounts
): Effect.Effect<SearchCatalogMeta> =>
  Effect.sync(() => {
    const safeMatched = Math.max(0, matchedCount);
    const safeTotal = Math.max(safeMatched, totalCount);
    const catalogStatus: SearchCatalogStatus = safeMatched < safeTotal ? "partial" : "complete";
    const message =
      catalogStatus === "partial" ? `PARTIAL, ${safeMatched} of ${safeTotal}` : "COMPLETE";
    return {
      catalogStatus,
      matchedCount: safeMatched,
      totalCount: safeTotal,
      message,
      countsBySource,
    };
  });

/** Sync façade for tests / callers that already hold Effect at the boundary. */
export function buildSearchCatalogMeta(
  matchedCount: number,
  totalCount: number,
  countsBySource: SearchSourceCounts
): SearchCatalogMeta {
  return Effect.runSync(buildSearchCatalogMetaEffect(matchedCount, totalCount, countsBySource));
}

/**
 * Merge unlimited op/skill/doc hits, apply limit, and attach catalog completeness.
 */
export const mergeRankedHitsWithCatalogEffect = (
  operations: readonly OperationSearchResult[],
  skills: readonly SkillSearchResult[],
  limit: number,
  docs: readonly DocSearchResult[] = []
): Effect.Effect<{ readonly hits: RankedSearchHit[]; readonly catalog: SearchCatalogMeta }> =>
  Effect.gen(function* () {
    const totalOp = operations.length;
    const totalSkill = skills.length;
    const totalDoc = docs.length;
    const totalCount = totalOp + totalSkill + totalDoc;
    const hits = mergeRankedHits(operations, skills, limit, docs);
    const catalog = yield* buildSearchCatalogMetaEffect(hits.length, totalCount, {
      operation: totalOp,
      skill: totalSkill,
      doc: totalDoc,
    });
    return { hits, catalog };
  });

/** compact = signature-level catalog (default); full = parameters/schemas for deep inspect. */
export type SearchResultDetail = "compact" | "full";

function mapHitForResponse(
  r: RankedSearchHit,
  detail: SearchResultDetail = "compact"
): Record<string, unknown> {
  if (r.kind === "skill") {
    const base = {
      kind: "skill" as const,
      skillId: r.skill.skillId,
      name: r.skill.name,
      description: r.skill.description,
      digest: r.skill.digest,
      pluginId: r.skill.pluginId,
      applicability: r.skill.applicability,
      source: r.skill.source,
      score: r.score,
      /** Fetch full body via MCP `skills_get`. */
      fetch: { tool: "skills_get", skillId: r.skill.skillId },
    };
    return detail === "full" ? { ...base, matchedOn: r.matchedOn } : base;
  }
  if (r.kind === "doc") {
    const href = `${r.baseUrl.replace(/\/$/, "")}${r.url.startsWith("/") ? r.url : `/${r.url}`}`;
    const base = {
      kind: "doc" as const,
      url: r.url,
      href,
      title: r.title,
      pageTitle: r.pageTitle ?? null,
      score: r.score,
    };
    return detail === "full" ? { ...base, matchedOn: r.matchedOn } : base;
  }
  const parameters = Object.entries(r.operation.parameters).map(([name, p]) => ({
    name,
    location: p.location,
    required: p.required,
    type: p.type,
    description: p.description,
  }));
  const paramSig = parameters
    .map((p) => `${p.name}${p.required ? "" : "?"}: ${p.type ?? "unknown"}`)
    .join(", ");
  const signature = `${r.operation.method.toUpperCase()} ${r.operation.flatPath}(${paramSig})`;
  const base = {
    kind: "operation" as const,
    id: r.operation.id,
    method: r.operation.method,
    path: r.operation.flatPath,
    /** Typed call signature with parameter names/types for model-facing catalog UX. */
    signature,
    description: r.operation.description,
    resource: r.operation.resource,
    score: r.score,
    specLabel: r.operation.specLabel ?? null,
    risk: r.operation.risk ?? null,
  };
  if (detail === "compact") {
    return base;
  }
  return {
    ...base,
    parameters,
    requestBody: r.operation.requestBody ?? null,
    responseSchema: r.operation.responseBody ?? null,
    matchedOn: r.matchedOn,
  };
}

/**
 * Format unified search hits for MCP tool response.
 * Includes catalog completeness (`COMPLETE` / `PARTIAL, N of M`) while keeping
 * a backward-compatible `results[]` array.
 * Compact JSON (no pretty-print) — indentation is pure context tax for agents.
 */
export const formatSearchResultsEffect = (
  results: readonly RankedSearchHit[],
  catalog?: SearchCatalogMeta,
  detail: SearchResultDetail = "compact"
): Effect.Effect<string> =>
  Effect.gen(function* () {
    const countsBySource = catalog?.countsBySource ?? {
      operation: results.filter((r) => r.kind === "operation").length,
      skill: results.filter((r) => r.kind === "skill").length,
      doc: results.filter((r) => r.kind === "doc").length,
    };
    const meta =
      catalog ??
      (yield* buildSearchCatalogMetaEffect(results.length, results.length, countsBySource));

    if (results.length === 0) {
      return JSON.stringify({
        catalogStatus: "complete" satisfies SearchCatalogStatus,
        matchedCount: 0,
        totalCount: meta.totalCount,
        countsBySource: meta.countsBySource,
        message: "No matching operations, skills, or docs found.",
        results: [],
      });
    }

    return JSON.stringify({
      catalogStatus: meta.catalogStatus,
      matchedCount: meta.matchedCount,
      totalCount: meta.totalCount,
      countsBySource: meta.countsBySource,
      message: meta.message,
      results: results.map((hit) => mapHitForResponse(hit, detail)),
    });
  });

/** Sync façade — prefer {@link formatSearchResultsEffect} inside Effect programs. */
export function formatSearchResults(
  results: readonly RankedSearchHit[],
  catalog?: SearchCatalogMeta,
  detail: SearchResultDetail = "compact"
): string {
  return Effect.runSync(formatSearchResultsEffect(results, catalog, detail));
}
