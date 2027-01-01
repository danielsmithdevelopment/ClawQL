export type {
  ChainVerifyMode,
  ChainVerifyOptions,
  ChainVerifyResult,
  WORMAppendInput,
  WORMEntry,
  WORMEntryType,
  WORMFilter,
} from "./entry.js";
export { WORM_GENESIS_PREV_HASH } from "./entry.js";
export { AuditError, ChainGap } from "./errors.js";
export {
  canonicalJSON,
  generateUUIDv7,
  recomputeEntryHash,
  sealHashChainRecord,
  sha256Hex,
} from "./seal.js";
export { HashChain, HashChainLive, makeHashChainLayer } from "./chain.js";
export {
  WORM_HASH_DIALECT_REPAIRED,
  findRepairMarkers,
  findRepairSegmentAt,
  parseAssessedMismatchedIndices,
  verifyHashChain,
  type RepairMarkerMetadata,
} from "./chain-verify.js";
export {
  WORM_DIALECT_FIXED,
  assertNoPostFixMismatches,
  findDialectFixedEntries,
  findDialectFixedIndex,
  findPostFixMismatchRows,
  listAssessedMismatchRows,
  type AssessedMismatchRow,
} from "./repair-dialect.js";
export {
  DEFAULT_CBOR_CHAIN_METADATA,
  LEGACY_JSON_CHAIN_METADATA,
  WormSerialization,
  canonicalJSONSync,
  deserializeWormEntry,
  encodeCanonicalCbor,
  formatAtIndex,
  makeWormSerializationLayer,
  resolveChainMetadata,
  serializeWormEntry,
  sha256HexBytes,
  sortKeysDeep,
  stripUndefinedDeep,
  type ChainMetadata,
  type WORMEntryPayload,
  type WormSerializationVersion,
} from "./serialization.js";
export { assertWormSealPlainJson, WormSealValueError } from "./seal-plain-json.js";
export { MerkleBatchLayer, type MerkleInclusionProof, type MerkleRoot } from "./merkle.js";
export { DualAckReplicator } from "./replication/dual-ack.js";
export { defaultRetryConfig, withRetry, type RetryConfig } from "./replication/retry.js";
export { startOutboxReconciler, type ReconcilerHandle } from "./replication/reconciler.js";
export {
  createWORMAuditTrailEffect,
  makeWORMAuditTrailLayer,
  WORMAuditTrail,
  WORMAuditTrailService,
  type WORMAppendOptions,
  type WORMAuditTrailConfig,
} from "./trail.js";
export {
  exportEntries,
  type ExportFormat,
  type ExportOptions,
  type ExportResult,
} from "./query/export.js";
export { applyWORMFilter, matchesWORMFilter } from "./query/filter.js";
export { exportToQR, type QRExportConfig, type QRExportResult } from "./query/qr-export.js";
export type { LocalStorageBackend, StorageBackend } from "./storage/types.js";
export { MemoryBackend, memoryBackendMaxEntriesFromEnv } from "./storage/memory.js";
export type { MemoryBackendOptions } from "./storage/memory.js";
export { SQLiteBackend, type SQLiteBackendOptions } from "./storage/sqlite.js";
export {
  S3Backend,
  contentMd5Base64,
  entryObjectKey,
  objectLockRetainUntilDate,
  sha256HexOf,
  type ObjectLockProtectionResult,
  type S3BackendConfig,
  type S3ObjectLockConfig,
  type S3ObjectLockMode,
} from "./storage/s3.js";
export {
  PostgresBackend,
  databaseUnreachableCode,
  type PostgresAppendOnlyTriggersStatus,
  type PostgresBackendOptions,
} from "./storage/postgres.js";
export {
  verifyTEESignature,
  createEcdsaTeeSigner,
  createSimulatedTeeSigner,
  generateTeeKeyPairPem,
  signEntryHashEcdsa,
  verifyEntryHashEcdsa,
  TEE_ECDSA_CURVE,
  type TEEAttestationReport,
  type TEESigner,
  type TEEKeyPairPem,
  type CreateEcdsaTeeSignerOptions,
  type VerifyTeeSignatureResult,
} from "./tee/signer.js";
export { createWormTeeSignerFromEnvEffect } from "./tee/env.js";
export {
  handleAuditHttpRequest,
  authorizeApiKey,
  type AuditHttpDeps,
  type HttpRequest,
  type HttpResponse,
} from "./http/routes.js";
export {
  assertHttpAppendTypeAllowed,
  WORM_HTTP_APPEND_ALLOWED_TYPES,
  WORM_HTTP_APPEND_FORBIDDEN_TYPES,
} from "./http/append-type-allowlist.js";
export { startAuditHttpServer, type AuditHttpServerHandle } from "./http/server.js";
export {
  createWormTrailConfigFromEnvEffect,
  defaultWormAgentName,
  defaultWormSessionId,
  defaultWormSqlitePath,
  wormBackendStatusFromConfig,
  wormEnabledFromEnv,
  type CreateWormTrailConfigOptions,
  type WormBackendKind,
  type WormBackendStatus,
} from "./env-config.js";
export {
  appendProcessWorm,
  appendProcessWormEffect,
  bootProcessWormFromEnv,
  bootProcessWormFromEnvEffect,
  retryProcessWormBootEffect,
  getProcessWormAppendFailureCount,
  getProcessWormBackendStatus,
  processWormWaitsForRemote,
  getProcessWormService,
  processWormBackendStatus,
  processWormBootState,
  processWormReady,
  processWormUploadStatusEffect,
  processWormRequiredFromEnv,
  recordProcessWormDisabledEffect,
  resetProcessWormForTests,
  setProcessWormCallerResolver,
  type ProcessWormCaller,
  stopProcessWorm,
  stopProcessWormEffect,
  withProcessWormDefaults,
  sendPendingProcessWormEntriesEffect,
} from "./process-worm.js";
export {
  appendAuthEventToWormEffect,
  appendInferenceAuditEntryToWormEffect,
  appendInferenceCallToWormEffect,
  appendInferenceResultToWormEffect,
  appendMemoryEventToWormEffect,
  appendPaymentEventToWormEffect,
  appendWebEventToWormEffect,
  createAuthEventWormSink,
  createMemoryWormSink,
  wormInputFromAuthEvent,
  wormInputFromInferenceAuditEntry,
  wormInputFromInferenceCall,
  wormInputFromInferenceResult,
  wormInputFromMemoryEvent,
  wormInputFromPanguardAllow,
  wormInputFromPanguardDeny,
  wormInputFromPaymentEvent,
  wormInputFromToolAttempt,
  wormInputFromToolResult,
  wormInputFromWebEvent,
  type AuthWormEvent,
  type InferenceAuditEntryLike,
  type InferenceCallLike,
  type InferenceResultLike,
  type MemoryWormEventLike,
  type PaymentWormEventLike,
  type WebWormEventLike,
} from "./sinks.js";
export {
  WORM_AUDIT_KEY_OUTAGE_CACHE_MAX_MS,
  WORM_CRYPTO_VERSION,
  WORM_SAFE_METADATA_KEYS,
  decryptWormEntryDetailsEffect,
  emitWormCryptoCriticalAlert,
  encryptWormMetadataForOrgEffect,
  isPersonalSessionId,
  pseudonymousSessionIdEffect,
  getOrCreateWormOrgAuditKeyEffect,
  hasSensitiveWormMetadata,
  isHostedMultiTenantWormMode,
  isHostedProductionWormVaultRequired,
  isWormEntryEncrypted,
  isWormVaultConfigured,
  registerWormCryptoAlertHook,
  resetWormOrgCryptoCacheForTests,
  setWormOrgCryptoClockForTests,
  type WormCryptoAlertHook,
  type WormCryptoCriticalAlert,
  type WormCryptoCriticalAlertEvent,
  type WormEncryptedDetailsEnvelope,
  type WormOrgCryptoConfig,
} from "./org-crypto.js";

export type { WormUploadStatus } from "./replication/dual-ack.js";

export { isWormEnabled, isWormRequired } from "./enabled.js";
