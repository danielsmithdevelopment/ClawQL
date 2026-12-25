import type { InferenceGateway, InferenceRequest, InferenceResponse } from "../gateway.js";
import type { FallbackConfig } from "./types.js";
import { completeWithFallbackProgram, runFallbackEffect } from "./effect/fallback-layer.js";
import { loadFallbackConfig } from "./config.js";

export class FallbackChainGateway implements InferenceGateway {
  constructor(
    private readonly inner: InferenceGateway,
    private readonly config: FallbackConfig | undefined,
    private readonly env: NodeJS.ProcessEnv
  ) {}

  async complete(request: InferenceRequest): Promise<InferenceResponse> {
    const config = this.config ?? (await loadFallbackConfig(this.env));
    if (!config.enabled) return this.inner.complete(request);
    return runFallbackEffect(completeWithFallbackProgram(request), this.inner, config);
  }
}

export type WithFallbackChainOptions = {
  env?: NodeJS.ProcessEnv;
  config?: FallbackConfig;
};

export function withFallbackChain(
  gateway: InferenceGateway,
  options: WithFallbackChainOptions = {}
): InferenceGateway {
  const config = options.config;
  if (config && !config.enabled) return gateway;
  return new FallbackChainGateway(gateway, config, options.env ?? process.env);
}

export function isFallbackChainGateway(gateway: InferenceGateway): gateway is FallbackChainGateway {
  return gateway instanceof FallbackChainGateway;
}
