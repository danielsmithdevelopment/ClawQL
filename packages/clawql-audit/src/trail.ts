import { Context, Effect, Layer, Semaphore } from "effect";
import { HashChain, makeHashChainLayer } from "./chain.js";
import { findRepairMarkers, WORM_HASH_DIALECT_REPAIRED } from "./chain-verify.js";
import { assertNoPostFixMismatches, WORM_DIALECT_FIXED } from "./repair-dialect.js";
import type {
  ChainVerifyOptions,
  ChainVerifyResult,
  WORMAppendInput,
  WORMEntry,
  WORMFilter,
} from "./entry.js";
import { AuditError } from "./errors.js";
import { startAuditHttpServer, type AuditHttpServerHandle } from "./http/server.js";
import { MerkleBatchLayer, type MerkleInclusionProof, type MerkleRoot } from "./merkle.js";
import {
  exportEntries,
  type ExportFormat,
  type ExportOptions,
  type ExportResult,
} from "./query/export.js";
import { DualAckReplicator, type WormUploadStatus } from "./replication/dual-ack.js";
import {
  encryptWormMetadataForOrgEffect,
  isPersonalSessionId,
  pseudonymousSessionIdEffect,
  hasSensitiveWormMetadata,
  isHostedMultiTenantWormMode,
  isHostedProductionWormVaultRequired,
  isWormVaultConfigured,
  type WormOrgCryptoConfig,
} from "./org-crypto.js";
import { startOutboxReconciler, type ReconcilerHandle } from "./replication/reconciler.js";
import { defaultRetryConfig, type RetryConfig } from "./replication/retry.js";
import { generateUUIDv7, sealHashChainRecord } from "./seal.js";
import { assertWormSealPlainJson } from "./seal-plain-json.js";
import {
  formatAtIndex,
  makeWormSerializationLayer,
  resolveChainMetadata,
  type ChainMetadata,
} from "./serialization.js";
import type { LocalStorageBackend, StorageBackend } from "./storage/types.js";
import type { TEESigner } from "./tee/signer.js";

export type WORMAuditTrailConfig = {
  local: LocalStorageBackend;
  remote: StorageBackend;
  tee?: TEESigner;
  retryMaxAttempts?: number;
  retryBackoffMs?: number;
  retryBackoffMultiplier?: number;
  /** Optional HTTP server port (ApiKey auth required). */
  httpPort?: number;
  /** API key for HTTP; defaults to CLAWQL_AUDIT_API_KEY. */
  apiKey?: string;
  /** Background outbox drain interval (ms). Default 2000; 0 disables. */
  reconcileIntervalMs?: number;
  /**
   * Appends return only after the remote copy, or after its last failed try. Default false
   * for a remote reached over the network. An entry is never refused because of the remote.
   */
  waitForRemote?: boolean;
  /** Seal + store a Merkle root every N appends (default 100). 0 disables. */
  merkleBatchSize?: number;
  /**
   * Hash-dialect marker (JSON vs CBOR). Default: CBOR for the whole chain.
   * Legacy JSON chains must pass `LEGACY_JSON_CHAIN_METADATA`. See
   * clawql-audit-cbor-serialization-v0.1.
   */
  chainMetadata?: ChainMetadata;
  /**
   * When true (default), append `WORM_DIALECT_FIXED` once on create if missing (T1).
   * Set false only in unit tests that assert exact chain indices without the marker.
   */
  writeDialectFixedOnBoot?: boolean;
  /**
   * Per-organization AES-256-GCM encryption for sensitive metadata fields in
   * `worm_entries` and remote S3/R2 WORM objects (T35-5). Auto-enabled when
   * `VAULT_ADDR` is configured and an entry carries `metadata.orgId`.
   */
  orgCrypto?: WormOrgCryptoConfig;
};

export type WORMAppendOptions = {
  /**
   * Allow writing `WORM_HASH_DIALECT_REPAIRED`. Default false — only the operator
   * CLI / {@link WORMAuditTrailService.appendRepairMarker} may set this.
   */
  readonly allowRepairMarker?: boolean;
  /**
   * Allow writing `WORM_DIALECT_FIXED`. Default false — only trail boot may set this.
   */
  readonly allowDialectFixed?: boolean;
  /**
   * Provenance stamp forced into metadata.appendedVia (S2/T1). Defaults to
   * `"process"`. HTTP routes pass `"http"`. Callers cannot choose via input.
   */
  readonly appendedVia?: "http" | "process";
};

export class WORMAuditTrailService extends Context.Service<
  WORMAuditTrailService,
  {
    readonly append: (
      entry: WORMAppendInput,
      options?: WORMAppendOptions
    ) => Effect.Effect<WORMEntry, AuditError>;
    /**
     * Assess the chain, then append a single repair marker with the assessed
     * mismatch list. Requires an operator id (S1). Fails if a marker already
     * exists, if `WORM_DIALECT_FIXED` is missing, or any assessed mismatch is
     * at/after that record (T1).
     */
    readonly appendRepairMarker: (input: {
      readonly operator: string;
      reason?: string;
      sessionId?: string;
    }) => Effect.Effect<WORMEntry, AuditError>;
    readonly query: (filter: WORMFilter) => Effect.Effect<WORMEntry[], AuditError>;
    readonly verify: (
      entries?: readonly WORMEntry[],
      options?: ChainVerifyOptions
    ) => Effect.Effect<ChainVerifyResult, AuditError>;
    readonly exportEntries: (
      filter: WORMFilter,
      format: ExportFormat,
      options?: ExportOptions
    ) => Effect.Effect<ExportResult, AuditError>;
    readonly merkle: MerkleBatchLayer;
    readonly sealMerkleBatch: (
      entries?: readonly WORMEntry[]
    ) => Effect.Effect<MerkleRoot, AuditError>;
    readonly listMerkleRoots: () => Effect.Effect<MerkleRoot[], AuditError>;
    readonly drainOutbox: () => Effect.Effect<void, AuditError>;
    /** Entries that still wait for the remote copy. Null without a network remote. */
    readonly uploadStatus: () => Effect.Effect<WormUploadStatus | null, AuditError>;
    readonly stop: () => Effect.Effect<void, AuditError>;
  }
>()("clawql-audit/WORMAuditTrail") {}

function retryFromConfig(config: WORMAuditTrailConfig): RetryConfig {
  return {
    maxAttempts: config.retryMaxAttempts ?? defaultRetryConfig.maxAttempts,
    backoffMs: config.retryBackoffMs ?? defaultRetryConfig.backoffMs,
    backoffMultiplier: config.retryBackoffMultiplier ?? defaultRetryConfig.backoffMultiplier,
  };
}

/**
 * Live Layer for {@link WORMAuditTrailService}.
 * Loads the chain tip before serving appends, and starts to drain the outbox.
 * Call `stop` to tear down HTTP / reconciler (Layer is not scoped — host owns lifetime).
 */
export const makeWORMAuditTrailLayer = (
  config: WORMAuditTrailConfig
): Layer.Layer<WORMAuditTrailService, AuditError> =>
  Layer.unwrap(
    Effect.gen(function* () {
      const cryptoEnv = config.orgCrypto?.env ?? process.env;
      if (
        isHostedMultiTenantWormMode(cryptoEnv) &&
        typeof config.orgCrypto?.hasExistingEncryptedEntries !== "function"
      ) {
        return yield* Effect.fail(
          new AuditError({
            reason:
              "Hosted multi-tenant mode (CLAWQL_MANAGED_MULTI_TENANT=1) refuses to start WORM trail without orgCrypto.hasExistingEncryptedEntries cross-store lost-key guard wired",
          })
        );
      }
      const tip = yield* config.local.latestEntry();
      const meta = resolveChainMetadata(config.chainMetadata, tip);
      return makeWORMAuditTrailLayerWithMeta(config, meta).pipe(
        Layer.provide(makeHashChainLayer(meta)),
        Layer.provide(makeWormSerializationLayer(meta))
      );
    })
  );

const makeWORMAuditTrailLayerWithMeta = (
  config: WORMAuditTrailConfig,
  meta: ChainMetadata
): Layer.Layer<WORMAuditTrailService, AuditError, HashChain> =>
  Layer.effect(
    WORMAuditTrailService,
    Effect.gen(function* () {
      const chain = yield* HashChain;
      yield* chain.loadTip(config.local);
      const replicator = new DualAckReplicator(
        config.local,
        config.remote,
        retryFromConfig(config),
        { waitForRemote: config.waitForRemote }
      );
      yield* replicator.catchUp().pipe(Effect.catch(() => Effect.void));
      const merkle = new MerkleBatchLayer();
      const tee = config.tee;
      const batchSize = config.merkleBatchSize ?? 100;
      let sinceLastRoot = 0;
      let lastRootToIndex = -1;

      const existingRoots = yield* config.local
        .listMerkleRoots()
        .pipe(Effect.catch(() => Effect.succeed([] as MerkleRoot[])));
      if (existingRoots.length) {
        lastRootToIndex = existingRoots[existingRoots.length - 1]!.toChainIndex;
      }

      let reconciler: ReconcilerHandle | undefined;
      const interval = config.reconcileIntervalMs === undefined ? 2000 : config.reconcileIntervalMs;
      if (interval > 0) {
        reconciler = yield* startOutboxReconciler(replicator, interval);
      }

      const sealMerkleBatch = (
        entries?: readonly WORMEntry[]
      ): Effect.Effect<MerkleRoot, AuditError> =>
        Effect.gen(function* () {
          const batch = entries ?? (yield* replicator.all());
          const root = yield* merkle.buildRoot(batch);
          yield* config.local.storeMerkleRoot(root);
          lastRootToIndex = root.toChainIndex;
          sinceLastRoot = 0;
          return root;
        });

      // Serialize all appends (process + HTTP share this service). Without this,
      // concurrent loadTip→seal→write races mint two entries at the same chainIndex
      // and/or identical payloads that collide on worm_entries.hash.
      const appendGate = Effect.runSync(Semaphore.make(1));

      let http: AuditHttpServerHandle | undefined;

      // Mutable holder so appendRepairMarker can call append after construction.
      const self: {
        svc?: Context.Service.Shape<typeof WORMAuditTrailService>;
      } = {};
      const service = WORMAuditTrailService.of({
        merkle,
        drainOutbox: () => replicator.drainOutbox(),
        uploadStatus: () => replicator.uploadStatus(),
        listMerkleRoots: () => config.local.listMerkleRoots(),
        sealMerkleBatch,
        stop: () =>
          Effect.gen(function* () {
            if (reconciler) yield* reconciler.stop();
            // What is not delivered in time stays in the outbox for the next start.
            if (config.remote.deliverInBackground) {
              yield* replicator
                .drainOutbox()
                .pipe(Effect.timeoutOption("5 seconds"), Effect.ignore);
            }
            if (http) yield* http.close();
          }),
        append: (input, options) =>
          appendGate.withPermits(1)(
            Effect.gen(function* () {
              if (input.type === WORM_HASH_DIALECT_REPAIRED && !options?.allowRepairMarker) {
                return yield* Effect.fail(
                  new AuditError({
                    reason:
                      "WORM_HASH_DIALECT_REPAIRED may only be written via appendRepairMarker / operator CLI",
                  })
                );
              }
              if (input.type === WORM_DIALECT_FIXED && !options?.allowDialectFixed) {
                return yield* Effect.fail(
                  new AuditError({
                    reason: "WORM_DIALECT_FIXED may only be written by trail boot (fixed encoder)",
                  })
                );
              }
              if (input.type === WORM_HASH_DIALECT_REPAIRED) {
                const existing = yield* replicator.all();
                if (findRepairMarkers(existing).length > 0) {
                  return yield* Effect.fail(
                    new AuditError({
                      reason: "Chain already has a WORM_HASH_DIALECT_REPAIRED marker (at most one)",
                    })
                  );
                }
                const assessed = input.metadata?.assessedMismatchedIndices;
                if (!Array.isArray(assessed)) {
                  return yield* Effect.fail(
                    new AuditError({
                      reason:
                        "Repair marker requires metadata.assessedMismatchedIndices (number[])",
                    })
                  );
                }
              }
              // Strip client appendedVia; stamp process|http from options (default process).
              const { appendedVia: _dropVia, ...restMeta } = (input.metadata ?? {}) as Record<
                string,
                unknown
              >;
              void _dropVia;
              const entryId = yield* generateUUIDv7();
              const baseMetadata: Record<string, unknown> = {
                ...restMeta,
                appendedVia: options?.appendedVia ?? "process",
              };
              const cryptoEnv = config.orgCrypto?.env ?? process.env;
              const orgIdRaw =
                typeof baseMetadata.orgId === "string" && baseMetadata.orgId.trim()
                  ? baseMetadata.orgId.trim()
                  : config.orgCrypto?.defaultOrgId?.trim() || "";
              const isSystemDialectMarker =
                input.type === WORM_DIALECT_FIXED || input.type === WORM_HASH_DIALECT_REPAIRED;
              const vaultConfigured = isWormVaultConfigured(cryptoEnv);
              if (
                !isSystemDialectMarker &&
                hasSensitiveWormMetadata(baseMetadata) &&
                isHostedProductionWormVaultRequired(cryptoEnv) &&
                (config.orgCrypto?.enabled === false || !vaultConfigured || !orgIdRaw)
              ) {
                return yield* Effect.fail(
                  new AuditError({
                    reason:
                      "Hosted production WORM refuses plaintext sensitive metadata without Vault org encryption (VAULT_ADDR and orgId required)",
                  })
                );
              }
              const shouldEncryptOrg =
                Boolean(orgIdRaw) &&
                config.orgCrypto?.enabled !== false &&
                (config.orgCrypto?.enabled === true || vaultConfigured);
              const orgKeyOptions = {
                env: cryptoEnv,
                isOrgDeleted: config.orgCrypto?.isOrgDeleted,
                reuseKeyMs: config.orgCrypto?.reuseKeyMs,
                hasExistingEncryptedEntries: async (targetOrgId: string) => {
                  if (await config.orgCrypto?.hasExistingEncryptedEntries?.(targetOrgId)) {
                    return true;
                  }
                  return Effect.runPromise(config.local.hasEncryptedEntriesFor(targetOrgId));
                },
              };
              const { sessionId } = input;
              const hideSession =
                (shouldEncryptOrg || isHostedProductionWormVaultRequired(cryptoEnv)) &&
                isPersonalSessionId(sessionId, baseMetadata);
              const finalMetadata = shouldEncryptOrg
                ? yield* encryptWormMetadataForOrgEffect({
                    entryId,
                    orgId: orgIdRaw,
                    type: input.type,
                    metadata: hideSession ? { ...baseMetadata, sessionId } : baseMetadata,
                    ...orgKeyOptions,
                  })
                : baseMetadata;
              const stampedInput: WORMAppendInput = {
                ...input,
                ...(hideSession
                  ? {
                      sessionId: shouldEncryptOrg
                        ? yield* pseudonymousSessionIdEffect({
                            orgId: orgIdRaw,
                            sessionId,
                            ...orgKeyOptions,
                          })
                        : "hidden",
                    }
                  : {}),
                metadata: finalMetadata,
              };
              // C3/C4: reject non-plain objects and ill-formed Unicode before seal.
              try {
                assertWormSealPlainJson(stampedInput, "append");
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                return yield* Effect.fail(new AuditError({ reason: msg }));
              }
              // Tip read + seal + local insert share one BEGIN IMMEDIATE (SQLite) so
              // MCP / CLI / inference processes cannot mint the same chain_index.
              // seal callback must stay synchronous while the write lock is held
              // (including TEE sign — TEESigner.sign must be Effect.sync-compatible).
              // U1: WORM_DIALECT_FIXED check-under-lock via returnExistingOfType.
              // P1: WORM_HASH_DIALECT_REPAIRED check-under-lock via rejectIfExistsOfType
              // (early check above is a fast path; this is the cross-instance gate).
              const tipOpts =
                stampedInput.type === WORM_DIALECT_FIXED
                  ? { returnExistingOfType: WORM_DIALECT_FIXED }
                  : stampedInput.type === WORM_HASH_DIALECT_REPAIRED
                    ? { rejectIfExistsOfType: WORM_HASH_DIALECT_REPAIRED }
                    : undefined;
              const { entry: final, inserted } = yield* replicator.writeFromTip((prev) => {
                const nextIndex = prev ? prev.chainIndex + 1 : 0;
                const serializationVersion = formatAtIndex(meta, nextIndex);
                const writtenAt = new Date().toISOString();
                // id + writtenAt MUST win over input — callers must not overwrite them.
                let sealed = Effect.runSync(
                  sealHashChainRecord({
                    prev: prev ? { hash: prev.hash, seq: prev.chainIndex } : null,
                    body: {
                      ...stampedInput,
                      id: entryId,
                      writtenAt,
                    },
                    serializationVersion,
                  })
                );
                if (tee) {
                  sealed = {
                    ...sealed,
                    teeSignature: Effect.runSync(tee.sign(sealed.hash)),
                  };
                }
                return sealed;
              }, tipOpts);
              if (!inserted) {
                // Idempotent boot: another process already wrote WORM_DIALECT_FIXED.
                // Reload tip so this process's HashChain matches the durable chain.
                yield* chain.loadTip(config.local);
                return final;
              }
              // After a successful tip+insert under the DB lock, another instance may have
              // advanced the durable tip so this process's in-memory tip lags (got > expected).
              // Reload tip. got <= expected means the in-memory view is ahead of durable state —
              // that is not a concurrency lag; map to AuditError so append's error channel stays typed.
              yield* chain.update(final).pipe(
                Effect.catchTag("ChainGap", (g) =>
                  g.got > g.expected
                    ? chain.loadTip(config.local)
                    : Effect.gen(function* () {
                        // The row is already durable. Resync the in-memory tip, then
                        // fail so the caller knows the write landed under a stale view.
                        // retryable: false — do not re-append; a blind AuditError retry
                        // would duplicate the entry that already committed.
                        yield* chain.loadTip(config.local);
                        return yield* Effect.fail(
                          new AuditError({
                            reason: `Chain gap: in-memory tip ahead of durable (expected ${g.expected}, got ${g.got}); entry was written`,
                            cause: g,
                            retryable: false,
                          })
                        );
                      })
                )
              );
              sinceLastRoot += 1;
              if (batchSize > 0 && sinceLastRoot >= batchSize) {
                const slice = yield* replicator.entriesFrom(lastRootToIndex + 1);
                if (slice.length) yield* sealMerkleBatch(slice);
              }
              return final;
            })
          ),
        appendRepairMarker: (input) =>
          Effect.gen(function* () {
            const operator = input.operator?.trim();
            if (!operator) {
              return yield* Effect.fail(
                new AuditError({
                  reason: "appendRepairMarker requires operator (set CLAWQL_OPERATOR_ID)",
                })
              );
            }
            const all = yield* replicator.all();
            if (findRepairMarkers(all).length > 0) {
              return yield* Effect.fail(
                new AuditError({
                  reason: "Chain already has a WORM_HASH_DIALECT_REPAIRED marker (at most one)",
                })
              );
            }
            const assess = yield* chain.verify(all, { mode: "assess-broken-era" });
            const assessed = [...(assess.mismatchedIndices ?? [])].sort((a, b) => a - b);
            yield* assertNoPostFixMismatches(all, assessed);
            const sessionId =
              input.sessionId?.trim() || all[all.length - 1]?.sessionId || "worm-repair";
            return yield* self.svc!.append(
              {
                type: WORM_HASH_DIALECT_REPAIRED,
                timestamp: new Date().toISOString(),
                sessionId,
                metadata: {
                  reason: input.reason?.trim() || "bun_cbor_collapse",
                  assessedMismatchedIndices: assessed,
                  assessedAt: new Date().toISOString(),
                  repairedBy: operator,
                },
              },
              { allowRepairMarker: true }
            );
          }),
        query: (filter) => replicator.query(filter),
        verify: (entries, options) =>
          Effect.gen(function* () {
            const toVerify = entries ?? (yield* replicator.all());
            return yield* chain.verify(toVerify, options);
          }),
        exportEntries: (filter, format, options) =>
          Effect.gen(function* () {
            const rows = yield* replicator.query(filter);
            return yield* exportEntries(rows, format, options);
          }),
      });
      self.svc = service;

      // T1/U1: first boot with the fixed encoder records WORM_DIALECT_FIXED.
      // Append is idempotent under the write lock (returnExistingOfType) so concurrent
      // MCP / CLI / inference boots sharing CLAWQL_HOME treat "already exists" as success.
      if (config.writeDialectFixedOnBoot !== false) {
        const newest = yield* config.local.latestEntry();
        const sessionId = newest?.sessionId || "worm-dialect";
        yield* service.append(
          {
            type: WORM_DIALECT_FIXED,
            timestamp: new Date().toISOString(),
            sessionId,
            metadata: { reason: "encodeCanonicalCbor_boot" },
          },
          { allowDialectFixed: true, appendedVia: "process" }
        );
      }

      if (config.httpPort !== undefined) {
        const apiKey = config.apiKey?.trim() || process.env.CLAWQL_AUDIT_API_KEY?.trim();
        if (!apiKey) {
          return yield* Effect.fail(
            new AuditError({
              reason:
                "httpPort set but apiKey / CLAWQL_AUDIT_API_KEY missing — refusing unauthenticated HTTP",
            })
          );
        }
        http = yield* startAuditHttpServer(service, {
          port: config.httpPort,
          apiKey,
        });
      }

      return service;
    })
  );

/** Effect program that constructs the trail service (loads tip + drains outbox). */
export const createWORMAuditTrailEffect = (
  config: WORMAuditTrailConfig
): Effect.Effect<Context.Service.Shape<typeof WORMAuditTrailService>, AuditError> =>
  Effect.gen(function* () {
    return yield* WORMAuditTrailService;
  }).pipe(Effect.provide(makeWORMAuditTrailLayer(config)));

/**
 * Thin host SDK façade for non-Effect callers (LangChain / scripts).
 * Domain logic lives in {@link WORMAuditTrailService}; methods are one-line `runPromise`.
 * Call {@link stop} to tear down HTTP / reconciler.
 */
export class WORMAuditTrail {
  private constructor(
    private readonly service: Context.Service.Shape<typeof WORMAuditTrailService>
  ) {}

  /** Prefer Effect Layers in ClawQL; this factory is the npm-host boundary. */
  static create(config: WORMAuditTrailConfig): Promise<WORMAuditTrail> {
    return Effect.runPromise(
      createWORMAuditTrailEffect(config).pipe(Effect.map((service) => new WORMAuditTrail(service)))
    );
  }

  append(entry: WORMAppendInput, options?: WORMAppendOptions): Promise<WORMEntry> {
    return Effect.runPromise(this.service.append(entry, options));
  }

  appendRepairMarker(input: {
    readonly operator: string;
    reason?: string;
    sessionId?: string;
  }): Promise<WORMEntry> {
    return Effect.runPromise(this.service.appendRepairMarker(input));
  }

  query(filter: WORMFilter): Promise<WORMEntry[]> {
    return Effect.runPromise(this.service.query(filter));
  }

  verify(entries?: readonly WORMEntry[], options?: ChainVerifyOptions): Promise<ChainVerifyResult> {
    return Effect.runPromise(this.service.verify(entries, options));
  }

  export(filter: WORMFilter, format: ExportFormat, options?: ExportOptions): Promise<ExportResult> {
    return Effect.runPromise(this.service.exportEntries(filter, format, options));
  }

  buildMerkleRoot(entries: readonly WORMEntry[]): Promise<MerkleRoot> {
    return Effect.runPromise(this.service.merkle.buildRoot(entries));
  }

  sealMerkleBatch(entries?: readonly WORMEntry[]): Promise<MerkleRoot> {
    return Effect.runPromise(this.service.sealMerkleBatch(entries));
  }

  listMerkleRoots(): Promise<MerkleRoot[]> {
    return Effect.runPromise(this.service.listMerkleRoots());
  }

  proveInclusion(entry: WORMEntry, batch: readonly WORMEntry[]): Promise<MerkleInclusionProof> {
    return Effect.runPromise(this.service.merkle.prove(entry, batch));
  }

  verifyInclusion(proof: MerkleInclusionProof): Promise<boolean> {
    return Effect.runPromise(this.service.merkle.verify(proof));
  }

  drainOutbox(): Promise<void> {
    return Effect.runPromise(this.service.drainOutbox());
  }

  stop(): Promise<void> {
    return Effect.runPromise(this.service.stop());
  }
}
