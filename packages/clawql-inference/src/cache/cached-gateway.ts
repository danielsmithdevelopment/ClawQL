import type { InferenceGateway, InferenceRequest, InferenceResponse } from "../gateway.js";
import { isHostedInferenceMode } from "../policy/hosted-mode.js";
import { createEmbedder, resolveInferenceEmbeddingConfig, type Embedder } from "./embedding.js";
import {
  completeWithSemanticCacheProgram,
  runSemanticCacheEffect,
} from "./effect/semantic-cache-layer.js";
import {
  loadSemanticCacheConfig,
  type SemanticCacheConfig,
  type SemanticCacheStore,
} from "./types.js";

export class SemanticCachedGateway implements InferenceGateway {
  readonly cacheStore: SemanticCacheStore;

  constructor(
    private readonly inner: InferenceGateway,
    cache: SemanticCacheStore,
    private readonly config: SemanticCacheConfig,
    private readonly embedder: Embedder,
    private readonly env?: NodeJS.ProcessEnv
  ) {
    this.cacheStore = cache;
  }

  async complete(request: InferenceRequest): Promise<InferenceResponse> {
    return runSemanticCacheEffect(
      completeWithSemanticCacheProgram(request),
      this.inner,
      this.config,
      this.cacheStore,
      this.embedder,
      this.env
    );
  }
}

export type WithSemanticCacheOptions = {
  env?: NodeJS.ProcessEnv;
  config?: SemanticCacheConfig;
  cache?: SemanticCacheStore;
  embedder?: Embedder;
};

export function withSemanticCache(
  gateway: InferenceGateway,
  options: WithSemanticCacheOptions = {}
): InferenceGateway {
  const env = options.env ?? process.env;
  // Hosted mode: HARD-OFF unconditionally regardless of config/env flags.
  if (isHostedInferenceMode(env)) return gateway;

  const config = options.config ?? loadSemanticCacheConfig(env);
  if (!config.enabled) return gateway;

  const embeddingConfig = resolveInferenceEmbeddingConfig(env);
  if (!embeddingConfig && !options.embedder) return gateway;

  if (!options.cache) {
    console.warn(
      "[clawql-inference] semantic cache enabled without pre-initialized store; use createSemanticCacheStore() in serve/bootstrap"
    );
    return gateway;
  }

  const embedder = options.embedder ?? createEmbedder(embeddingConfig!);
  return new SemanticCachedGateway(gateway, options.cache, config, embedder, env);
}

export function isSemanticCachedGateway(
  gateway: InferenceGateway
): gateway is SemanticCachedGateway {
  return gateway instanceof SemanticCachedGateway;
}
