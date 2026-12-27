import { getMcpRequestContext } from "clawql-core";
import { Context, Effect, Result, Layer } from "effect";
import type { InferenceRequest, InferenceResponse } from "../../gateway.js";
import { InferenceGatewayService } from "../../fallback/effect/inference-gateway-service.js";
import { isHostedInferenceMode, isMultiTenantSemanticCacheMode } from "../../policy/hosted-mode.js";
import { createSemanticCacheEntry } from "../in-memory.js";
import {
  buildCacheSignatureText,
  hashSystemPrompt,
  messagesContainPrivateOrLocalOnlyContent,
} from "../signature.js";
import type { SemanticCacheConfig } from "../types.js";
import { EmbedderService } from "./embedder-service.js";
import { SemanticCacheStoreService } from "./semantic-cache-store-service.js";
import { extractResourceTags, resolveCacheIntent } from "../../efficiency/layer-5-policy.js";

/** Effect service for semantic cache lookup/store around gateway completion. */
export class SemanticCacheService extends Context.Service<
  SemanticCacheService,
  {
    readonly completeWithCache: (
      request: InferenceRequest
    ) => Effect.Effect<InferenceResponse, unknown>;
  }
>()("clawql/SemanticCacheService") {}

function resolveCacheScope(request: InferenceRequest): { orgId: string; userId: string } {
  const ctx = getMcpRequestContext();
  const orgId = (
    request.orgId ??
    request.tenantId ??
    request.team ??
    ctx?.orgId ??
    ctx?.tenantId ??
    ""
  ).trim();
  const userId = (request.userId ?? ctx?.ownerUserId ?? ctx?.sub ?? "").trim();
  return { orgId, userId };
}

export function semanticCacheLiveLayer(
  config: SemanticCacheConfig,
  env?: NodeJS.ProcessEnv
): Layer.Layer<
  SemanticCacheService,
  never,
  InferenceGatewayService | EmbedderService | SemanticCacheStoreService
> {
  return Layer.effect(
    SemanticCacheService,
    Effect.gen(function* () {
      const gateway = yield* InferenceGatewayService;
      const embedder = yield* EmbedderService;
      const store = yield* SemanticCacheStoreService;

      const completeWithCache = (request: InferenceRequest) =>
        Effect.gen(function* () {
          const effectiveEnv = env ?? process.env;
          // Hosted mode: HARD-OFF unconditionally — never embed, read, or write cache.
          if (!config.enabled || isHostedInferenceMode(effectiveEnv)) {
            return yield* gateway.complete(request);
          }

          // Privacy guard: NEVER read from or write to semantic cache for private / local-only / bypass turns.
          if (
            request.bypassCache === true ||
            request.containsPrivateOrLocalOnlyContent === true ||
            messagesContainPrivateOrLocalOnlyContent(request.messages)
          ) {
            return yield* gateway.complete(request);
          }

          const modelId = request.model ?? request.routing?.modelId;
          if (!modelId) {
            return yield* gateway.complete(request);
          }

          const { orgId, userId } = resolveCacheScope(request);
          const requireTenantScope =
            Boolean(config.requireTenantScope) || isMultiTenantSemanticCacheMode(effectiveEnv);
          if (requireTenantScope && (!orgId || !userId)) {
            return yield* gateway.complete(request);
          }

          const cacheIntent = resolveCacheIntent({
            cacheIntent: request.cacheIntent,
            messages: request.messages,
          });
          const resourceTags = extractResourceTags(request.messages);
          if (cacheIntent === "write") {
            yield* store.invalidateByTags(resourceTags, undefined, {
              orgId: orgId || undefined,
              userId: userId || undefined,
            });
            return yield* gateway.complete(request);
          }

          const systemPromptHash = hashSystemPrompt(request.messages);
          const signatureText = buildCacheSignatureText(request.messages);
          const embeddingResult = yield* embedder.embed(signatureText).pipe(Effect.result);
          if (Result.isFailure(embeddingResult) || embeddingResult.success.length === 0) {
            return yield* gateway.complete(request);
          }
          const embedding = embeddingResult.success;

          const hit = yield* store.lookup({
            orgId,
            userId,
            systemPromptHash,
            modelId,
            embedding,
            threshold: config.threshold,
          });
          if (hit) {
            return {
              ...hit.entry.response,
              model: hit.entry.response.model || modelId,
              cacheHit: true,
              routing: request.routing ?? hit.entry.response.routing,
              correlationId: request.correlationId ?? hit.entry.response.correlationId,
            };
          }

          const response = yield* gateway.complete(request);
          yield* store.put(
            createSemanticCacheEntry({
              orgId,
              userId,
              modelId,
              signatureText,
              systemPromptHash,
              embedding,
              response: { ...response, cacheHit: false },
              ttlMs: config.ttlMs,
              resourceTags,
            })
          );
          return response;
        });

      return SemanticCacheService.of({ completeWithCache });
    })
  );
}
