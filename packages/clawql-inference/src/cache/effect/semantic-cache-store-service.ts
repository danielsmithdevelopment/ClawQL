import { Context, Effect, Layer } from "effect";
import type {
  SemanticCacheEntry,
  SemanticCacheLookupInput,
  SemanticCacheLookupResult,
  SemanticCacheStore,
} from "../types.js";

/** Effect wrapper for semantic cache store lookup/put. */
export class SemanticCacheStoreService extends Context.Service<
  SemanticCacheStoreService,
  {
    readonly lookup: (
      input: SemanticCacheLookupInput
    ) => Effect.Effect<SemanticCacheLookupResult | null>;
    readonly put: (entry: SemanticCacheEntry) => Effect.Effect<void>;
    readonly invalidateByTags: (
      tags: string[],
      now?: number,
      scope?: { orgId?: string; userId?: string }
    ) => Effect.Effect<number>;
  }
>()("clawql/SemanticCacheStoreService") {}

export function semanticCacheStoreLiveLayer(
  store: SemanticCacheStore
): Layer.Layer<SemanticCacheStoreService> {
  return Layer.succeed(
    SemanticCacheStoreService,
    SemanticCacheStoreService.of({
      lookup: (input) => Effect.promise(() => store.lookup(input)),
      put: (entry) => Effect.promise(() => store.put(entry)),
      invalidateByTags: (tags, now, scope) =>
        Effect.promise(() => store.invalidateByTags(tags, now, scope)),
    })
  );
}
