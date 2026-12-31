/**
 * WORM entry schema. Unknown additional fields on write input are accepted via metadata
 * or by extending the body before seal — callers may add framework-specific context.
 */

export const WORM_GENESIS_PREV_HASH = "0".repeat(64);

export type WORMEntryType =
  | "SESSION_START"
  | "SESSION_END"
  | "INFERENCE_CALL"
  | "INFERENCE_RESULT"
  | "TOOL_CALL_ATTEMPT"
  | "TOOL_CALL_RESULT"
  | "PANGUARD_DENY"
  | "PANGUARD_ALLOW"
  | "BUDGET_EXHAUSTED"
  | "BUDGET_WARNING"
  | "AGENT_ACTION"
  | "AGENT_OBSERVATION"
  | "AGENT_DELEGATION"
  | "AGENT_DELEGATION_RESULT"
  | "HERMES_SKILL_QUERY"
  | "HERMES_SKILL_UPDATE"
  | "CRON_TRIGGER"
  | "CLINE_FILE_WRITE_ATTEMPT"
  | "CLINE_FILE_WRITE_RESULT"
  | "CLINE_TERMINAL_EXEC_ATTEMPT"
  | "CLINE_TERMINAL_EXEC_RESULT"
  | "CLINE_SESSION_START"
  | "CLINE_SESSION_END"
  | "OPENHANDS_ACTION"
  | "OPENHANDS_OBSERVATION"
  | "REASONING_CAPTURED_PLAINTEXT"
  | "REASONING_CAPTURED_ENCRYPTED"
  | "HUMAN_APPROVAL"
  | "HUMAN_REJECTION"
  | "HUMAN_BLOCK_LIFTED"
  | "HUMAN_DECISION_REQUESTED"
  | "BENCHMARK_TASK"
  | "SUSPICIOUS_MEMORY_CONTENT"
  | "AGENT_SUBSTRATE_SESSION_CREATED"
  | "AGENT_SUBSTRATE_SESSION_SUSPENDED"
  | "AGENT_SUBSTRATE_SESSION_RESUMED"
  | "AGENT_SUBSTRATE_SESSION_TERMINATED"
  | "AGENT_SUBSTRATE_EXEC_COMPLETED"
  | "FAST_DECISION_ATTEMPTED"
  | "FAST_DECISION_ABOVE_THRESHOLD"
  | "FAST_DECISION_BELOW_THRESHOLD_FALLBACK"
  | "SKILL_FAST_PATH_EXECUTED"
  | "SKILL_FAST_PATH_REJECTED_STALE_SKILL"
  | "ONTOLOGY_STANDARD_TERM_USED"
  | "ONTOLOGY_NOVEL_FIELD_FALLBACK"
  | "SGDOP_PREFILTER_APPLIED"
  | "SGDOP_CANDIDATE_INCLUDED"
  | "PRE_COMPACTION_CACHE_CHECK_RUN"
  | "PRE_COMPACTION_CACHE_ITEM_WRITTEN"
  | "CAPABILITY_WRITE_INTERCEPTED"
  | "SLOW_PATH_COMPLETED_NO_NEW_CAPABILITY"
  | "PROMOTION_PROPOSED"
  | "PROMOTION_ACCEPTED"
  | "PROMOTION_REJECTED"
  | "SESSION_CATALOG_REBOUND"
  | "SESSION_SCOPE_WIDENED"
  /** Marks the start of a post-repair segment after Bun CBOR hash collapse (Q1). */
  | "WORM_HASH_DIALECT_REPAIRED"
  /**
   * Server-written on first boot with the fixed encoder (T1). Mismatches before
   * this index are broken-era; mismatches at/after it are post-fix tampering.
   */
  | "WORM_DIALECT_FIXED"
  | (string & {});

export type WORMEntry = {
  id: string;
  hash: string;
  prevHash: string;
  chainIndex: number;
  writtenAt: string;
  backendAcks: string[];
  type: WORMEntryType;
  timestamp: string;
  sessionId: string;
  agentName?: string;
  virtualKeyId?: string;
  cellId?: string;
  teeSignature?: string;
  metadata?: Record<string, unknown>;
};

/** Caller-supplied fields for append (system fields filled by clawql-audit). */
export type WORMAppendInput = Omit<
  WORMEntry,
  "id" | "hash" | "prevHash" | "chainIndex" | "writtenAt" | "backendAcks"
>;

export type WORMFilter = {
  sessionId?: string;
  type?: string;
  agentName?: string;
  since?: string;
  until?: string;
  limit?: number;
  offset?: number;
};

/** `strict` (default): current segment must verify. `assess-broken-era`: report all mismatches. */
export type ChainVerifyMode = "strict" | "assess-broken-era";

export type ChainVerifyOptions = {
  mode?: ChainVerifyMode;
};

export type ChainVerifyResult = {
  valid: boolean;
  invalidAt?: number;
  reason?: string;
  mode?: ChainVerifyMode;
  /**
   * When a `WORM_HASH_DIALECT_REPAIRED` marker is present, only entries at or after
   * this index may be reported as verified. Earlier entries are never claimed verified
   * (R1: pre-marker hash failures are tolerated only if listed on the marker).
   */
  verifiedFromIndex?: number;
  /** Indices whose stored hash ≠ recomputed with the current encoder (assess mode). */
  mismatchedIndices?: number[];
  /** chainIndex of the repair marker, if any. */
  repairSegmentAt?: number;
};
