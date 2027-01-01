import {
  decideReleaseForText,
  destinationFromAiProvider,
  getMcpRequestContext,
  loadDocumentDataPolicyEffect,
} from "clawql-core";
import { Effect } from "effect";
import type { ModelEscalationDecision } from "./routing/types.js";
import type { FallbackAttempt } from "./fallback/types.js";
import { parseModelId } from "./providers/parse-model-id.js";
import { createProviderRegistry, getProviderAdapter } from "./providers/registry.js";
import type { InferenceProviderPlugin, ProviderRegistry } from "./providers/types.js";
import { withProviderTimeout } from "./providers/timeout.js";
import { composeDefaultProviderPlugins } from "./plugin/compose.js";
import { withInferenceStore } from "./observability/observed-gateway.js";
import { withInferenceTracing } from "./observability/traced-gateway.js";
import { createInferenceStore } from "./store/create.js";
import type { InferenceStore } from "./store/types.js";
import { withSemanticCache, type WithSemanticCacheOptions } from "./cache/cached-gateway.js";
import { createSemanticCacheStoreEffect } from "./cache/postgres-pgvector-store.js";
import { loadSemanticCacheConfig } from "./cache/types.js";
import { InMemorySemanticCacheStore } from "./cache/in-memory.js";
import { withFallbackChain, type WithFallbackChainOptions } from "./fallback/fallback-gateway.js";
import { withEntitlementEnforcement } from "./entitlements/enforced-gateway.js";
import { withTokenEfficiency } from "./efficiency/efficiency-gateway.js";
import type { CacheIntent } from "./efficiency/types.js";
import { resolveInferenceEffectiveEnv } from "./policy/manifest.js";
import { isHostedInferenceMode } from "./policy/hosted-mode.js";
import { withModelLifecycleHooks } from "./hooks/hooked-gateway.js";
import type { HookedInferenceGatewayOptions } from "./hooks/hooked-gateway.js";

export type ChatRole = "system" | "user" | "assistant" | "tool" | "function";

export interface ChatMessage {
  role: ChatRole;
  content: string;
  /** cl100k_base per-message count when recorded with tokenization enabled. */
  tokens?: number;
}

export interface InferenceRequest {
  messages: ChatMessage[];
  model?: string;
  routing?: ModelEscalationDecision;
  correlationId?: string;
  team?: string;
  tenantId?: string;
  orgId?: string;
  userId?: string;
  virtualKeyId?: string;
  /** Id of the org API key that made the call, when it was not a virtual key. */
  apiKeyId?: string;
  /** Layer 5 — read vs write cache safety (`auto` infers from message text). */
  cacheIntent?: CacheIntent;
  /** Never read from or write to semantic cache when true (private/local-only content). */
  containsPrivateOrLocalOnlyContent?: boolean;
  /** Explicitly bypass semantic cache read/write for this request. */
  bypassCache?: boolean;
  maxTokens?: number;
  /** Layer 4 — provider prompt-cache markers (set by TokenEfficiencyGateway). */
  promptCacheEnabled?: boolean;
}

export interface InferenceUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface InferenceResponse {
  content: string;
  model: string;
  usage?: InferenceUsage;
  cacheHit?: boolean;
  routing?: ModelEscalationDecision;
  correlationId?: string;
  fallback?: FallbackAttempt;
}

/**
 * Unified inference entry point for cloud providers, local runtimes, cache, and observability.
 */
export interface InferenceGateway {
  complete(request: InferenceRequest): Promise<InferenceResponse>;
}

export class UnconfiguredInferenceGateway implements InferenceGateway {
  async complete(_request: InferenceRequest): Promise<InferenceResponse> {
    throw new Error(
      "clawql-inference gateway is not configured — set provider API keys or use createInferenceGateway()"
    );
  }
}

export type CreateInferenceGatewayOptions = {
  providers?: ProviderRegistry;
  providerPlugins?: readonly InferenceProviderPlugin[];
  env?: NodeJS.ProcessEnv;
  store?: InferenceStore | null;
  semanticCache?: WithSemanticCacheOptions | false;
  fallback?: WithFallbackChainOptions | false;
  /** Emit OTLP spans (infra + Langfuse) when configured. Default true. */
  tracing?: boolean;
  /**
   * When set, wraps the gateway with model-scope lifecycle hooks
   * (`pre-model` / `post-model` via clawql-core fireHook).
   */
  readonly modelHooks?: HookedInferenceGatewayOptions;
};

export class ConfiguredInferenceGateway implements InferenceGateway {
  constructor(
    private readonly providers: ProviderRegistry,
    private readonly env: NodeJS.ProcessEnv = process.env
  ) {}

  async complete(request: InferenceRequest): Promise<InferenceResponse> {
    const modelId = request.model ?? request.routing?.modelId;
    if (!modelId) {
      throw new Error("InferenceRequest requires model or routing.modelId");
    }

    // X4: local-only gate on the actual upstream model before any provider call.
    const { assertInferenceModelAllowed, isLocalInferenceModelId } =
      await import("./policy/local-only.js");
    assertInferenceModelAllowed(modelId, this.env);
    const ctx = getMcpRequestContext();
    const policy = await Effect.runPromise(
      loadDocumentDataPolicyEffect({
        env: this.env,
        orgId: ctx?.orgId ?? ctx?.tenantId ?? this.env.CLAWQL_MANAGED_ORG_ID,
      })
    );
    const destination = isLocalInferenceModelId(modelId)
      ? ({ kind: "org-computer" } as const)
      : destinationFromAiProvider(parseModelId(modelId).provider);
    for (const message of request.messages) {
      const text = typeof message.content === "string" ? message.content : "";
      const decision = decideReleaseForText({ text, policy, destination });
      if (!decision.release) {
        throw new Error(
          "Your company has not allowed cloud AI models to read documents, so this answer did not use them."
        );
      }
    }

    const { provider, model } = parseModelId(modelId);
    const adapter = getProviderAdapter(this.providers, provider);
    if (!adapter) {
      throw new Error(`No provider adapter registered for "${provider}"`);
    }

    const response = await withProviderTimeout(this.env, (signal) =>
      adapter.complete(model, request.messages, {
        promptCacheEnabled: request.promptCacheEnabled,
        maxTokens: request.maxTokens,
        signal,
      })
    );
    // X5: prefer provider-qualified id for downstream billing when response is bare.
    const responseModel = response.model?.trim();
    const qualified =
      responseModel && responseModel.includes("/")
        ? responseModel
        : responseModel
          ? `${provider}/${responseModel}`
          : modelId;
    return {
      ...response,
      model: qualified,
      routing: request.routing,
      correlationId: request.correlationId,
    };
  }
}

function withRuntimePolicyEnv(
  options: CreateInferenceGatewayOptions
): CreateInferenceGatewayOptions {
  const env = resolveInferenceEffectiveEnv(options.env ?? process.env);
  return { ...options, env };
}

function composeInferenceGateway(
  inner: InferenceGateway,
  options: CreateInferenceGatewayOptions
): InferenceGateway {
  const env = options.env;
  const withFallback =
    options.fallback === false
      ? inner
      : withFallbackChain(inner, { env, config: options.fallback?.config });

  const hosted = isHostedInferenceMode(env);
  let semanticOptions = hosted ? false : options.semanticCache;
  if (semanticOptions !== false && !semanticOptions?.cache) {
    const config = semanticOptions?.config ?? loadSemanticCacheConfig(env);
    if (config.enabled) {
      semanticOptions = {
        ...semanticOptions,
        config,
        cache: new InMemorySemanticCacheStore({
          enabled: config.enabled,
          threshold: config.threshold,
          ttlMs: config.ttlMs,
          maxEntries: config.maxEntries,
          requireTenantScope: config.requireTenantScope,
          env,
        }),
      };
    }
  }

  const cached =
    hosted || semanticOptions === false
      ? withFallback
      : withSemanticCache(withFallback, { env, ...semanticOptions });
  const efficient = withTokenEfficiency(cached, { env });
  const entitled = withEntitlementEnforcement(efficient, env);
  const store = options.store === undefined ? createInferenceStore({ env }) : options.store;
  const observed = withInferenceStore(entitled, store, env);
  const traced = options.tracing === false ? observed : withInferenceTracing(observed, env);
  if (!options.modelHooks) return traced;
  return withModelLifecycleHooks(traced, options.modelHooks);
}

export function createInferenceGateway(
  options: CreateInferenceGatewayOptions = {}
): InferenceGateway {
  const resolved = withRuntimePolicyEnv(options);
  const env = resolved.env;
  const providers =
    resolved.providers ??
    createProviderRegistry({
      env,
      plugins: resolved.providerPlugins ?? composeDefaultProviderPlugins(),
    });
  const inner = new ConfiguredInferenceGateway(providers, env);
  return composeInferenceGateway(inner, resolved);
}

/** Effect-primary gateway bootstrap — selects Postgres pgvector semantic cache when configured. */
export function createInferenceGatewayEffect(
  options: CreateInferenceGatewayOptions = {}
): Effect.Effect<InferenceGateway, Error> {
  return Effect.gen(function* () {
    const resolved = withRuntimePolicyEnv(options);
    const env = resolved.env;
    const providers =
      resolved.providers ??
      createProviderRegistry({
        env,
        plugins: resolved.providerPlugins ?? composeDefaultProviderPlugins(),
      });
    const inner = new ConfiguredInferenceGateway(providers, env);

    const hosted = isHostedInferenceMode(env);
    let semanticOptions = hosted ? false : resolved.semanticCache;
    if (semanticOptions !== false && !semanticOptions?.cache) {
      const config = semanticOptions?.config ?? loadSemanticCacheConfig(env);
      if (config.enabled) {
        semanticOptions = {
          ...semanticOptions,
          config,
          cache: yield* createSemanticCacheStoreEffect(config, env),
        };
      }
    }

    return composeInferenceGateway(inner, { ...resolved, semanticCache: semanticOptions });
  });
}

/** Promise façade. */
export async function createInferenceGatewayAsync(
  options: CreateInferenceGatewayOptions = {}
): Promise<InferenceGateway> {
  return Effect.runPromise(createInferenceGatewayEffect(options));
}
