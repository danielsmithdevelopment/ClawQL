import { Context, Effect, Layer } from "effect";
import { verifyHashChain } from "./chain-verify.js";
import type { ChainVerifyOptions, ChainVerifyResult, WORMEntry } from "./entry.js";
import { AuditError } from "./errors.js";
import { DEFAULT_CBOR_CHAIN_METADATA, type ChainMetadata } from "./serialization.js";
import type { LocalStorageBackend } from "./storage/types.js";

export class HashChain extends Context.Service<
  HashChain,
  {
    readonly metadata: () => Effect.Effect<ChainMetadata>;
    readonly loadTip: (local: LocalStorageBackend) => Effect.Effect<void, AuditError>;
    readonly latest: () => Effect.Effect<WORMEntry | null>;
    readonly update: (entry: WORMEntry) => Effect.Effect<void, AuditError>;
    readonly verify: (
      entries: readonly WORMEntry[],
      options?: ChainVerifyOptions
    ) => Effect.Effect<ChainVerifyResult>;
  }
>()("clawql-audit/HashChain") {}

export const makeHashChainLayer = (
  metadata: ChainMetadata = DEFAULT_CBOR_CHAIN_METADATA
): Layer.Layer<HashChain> =>
  Layer.sync(HashChain, () => {
    let latest_: WORMEntry | null = null;

    return HashChain.of({
      metadata: () => Effect.succeed(metadata),
      loadTip: (local) =>
        Effect.gen(function* () {
          latest_ = yield* local.latestEntry();
        }),
      latest: () => Effect.succeed(latest_),
      update: (entry) =>
        Effect.gen(function* () {
          if (latest_ && entry.chainIndex !== latest_.chainIndex + 1) {
            return yield* Effect.fail(
              new AuditError({
                reason: `Chain gap: expected ${latest_.chainIndex + 1}, got ${entry.chainIndex}`,
              })
            );
          }
          latest_ = entry;
        }),
      verify: (entries, options) => verifyHashChain(entries, metadata, options),
    });
  });

/** @deprecated Prefer {@link makeHashChainLayer} with explicit {@link ChainMetadata}. */
export const HashChainLive = makeHashChainLayer(DEFAULT_CBOR_CHAIN_METADATA);
