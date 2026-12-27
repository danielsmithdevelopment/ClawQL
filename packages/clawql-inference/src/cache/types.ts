import type { InferenceResponse } from "../gateway.js";
import { parseSinceDuration } from "../observability/parse-since.js";
import { isHostedInferenceMode, isMultiTenantSemanticCacheMode } from "../policy/hosted-mode.js";
import { resolveInferenceEmbeddingConfig } from "./embedding.js";

export type SemanticCacheConfig = {
  enabled: boolean;
  threshold: number;
  ttlMs: number;
  maxEntries: number;
  /** When true, cache lookup and write require both orgId and userId. */
  requireTenantScope?: boolean;
};

const DEFAULT_THRESHOLD = 0.92;
const DEFAULT_TTL_MS = 86_400_000;
const DEFAULT_MAX_ENTRIES = 1000;

function parseTruthy(value: string | undefined): boolean {
  if (value === undefined) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

function parseTtlMs(env: NodeJS.ProcessEnv): number {
  const duration = env.CLAWQL_INFERENCE_CACHE_TTL?.trim();
  if (duration) {
    const since = parseSinceDuration(duration);
    if (since) return Date.now() - since.getTime();
  }
  const rawMs = env.CLAWQL_INFERENCE_CACHE_TTL_MS?.trim();
  if (rawMs) {
    const ms = Number.parseInt(rawMs, 10);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return DEFAULT_TTL_MS;
}

export function loadSemanticCacheConfig(env: NodeJS.ProcessEnv = process.env): SemanticCacheConfig {
  const thresholdRaw = env.CLAWQL_INFERENCE_CACHE_THRESHOLD?.trim();
  const threshold = thresholdRaw ? Number.parseFloat(thresholdRaw) : DEFAULT_THRESHOLD;
  const maxRaw = env.CLAWQL_INFERENCE_CACHE_MAX_ENTRIES?.trim();
  const maxEntries = maxRaw ? Number.parseInt(maxRaw, 10) : DEFAULT_MAX_ENTRIES;
  const safeThreshold = Number.isFinite(threshold) ? threshold : DEFAULT_THRESHOLD;
  const safeMaxEntries =
    Number.isFinite(maxEntries) && maxEntries > 0 ? maxEntries : DEFAULT_MAX_ENTRIES;

  // Hosted mode: semantic caching is HARD-OFF unconditionally regardless of config/env flags.
  if (isHostedInferenceMode(env)) {
    return {
      enabled: false,
      threshold: safeThreshold,
      ttlMs: parseTtlMs(env),
      maxEntries: safeMaxEntries,
      requireTenantScope: true,
    };
  }

  const explicit = env.CLAWQL_INFERENCE_SEMANTIC_CACHE?.trim();
  const enabled =
    explicit === undefined ? resolveInferenceEmbeddingConfig(env) !== null : parseTruthy(explicit);
  return {
    enabled,
    threshold: safeThreshold,
    ttlMs: parseTtlMs(env),
    maxEntries: safeMaxEntries,
    requireTenantScope: isMultiTenantSemanticCacheMode(env),
  };
}

export function semanticCacheActive(env: NodeJS.ProcessEnv = process.env): boolean {
  if (isHostedInferenceMode(env)) return false;
  const config = loadSemanticCacheConfig(env);
  return config.enabled && resolveInferenceEmbeddingConfig(env) !== null;
}

export type SemanticCacheEntry = {
  id: string;
  orgId: string;
  userId: string;
  modelId: string;
  signatureText: string;
  systemPromptHash: string;
  embedding: Float32Array;
  response: InferenceResponse;
  createdAt: number;
  expiresAt: number;
  /** Layer 5 — coarse resource tags for write invalidation. */
  resourceTags?: string[];
};

export type SemanticCacheLookupInput = {
  orgId?: string;
  userId?: string;
  systemPromptHash?: string;
  modelId: string;
  embedding: Float32Array;
  threshold: number;
  now?: number;
};

export type SemanticCacheLookupResult = {
  entry: SemanticCacheEntry;
  similarity: number;
};

export type SemanticCacheStats = {
  entries: number;
  hits: number;
  misses: number;
  enabled: boolean;
  threshold: number;
  ttlMs: number;
};

export interface SemanticCacheStore {
  lookup(input: SemanticCacheLookupInput): Promise<SemanticCacheLookupResult | null>;
  put(entry: SemanticCacheEntry): Promise<void>;
  invalidateByTags(
    tags: string[],
    now?: number,
    scope?: { orgId?: string; userId?: string }
  ): Promise<number>;
  stats(): SemanticCacheStats;
  prune(now?: number): Promise<number>;
}
