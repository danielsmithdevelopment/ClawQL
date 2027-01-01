import type { OperationRisk } from "../risk/operation-risk-types.js";

/**
 * Mandate lifecycle statuses.
 *
 * `outcome_unknown` = atomically consumed for execute; side-effect result not yet
 * recorded (crash between consume and finalize). Review surfaces it only after a
 * grace threshold. Automatic retry is allowed only when `idempotencyCapable`.
 */
export type PendingExecutionStatus =
  "pending" | "approved" | "declined" | "completed" | "failed" | "expired" | "outcome_unknown";

/** Grace before Review treats outcome_unknown as needing attention (ms). */
export const OUTCOME_UNKNOWN_ATTENTION_MS = 60_000;

export type PendingExecutionRecord = {
  readonly version: 1;
  readonly executionId: string;
  /** Tenant org_id that owns this parked execution (`null` in unscoped single-tenant). */
  readonly orgId?: string | null;
  readonly operationId: string;
  readonly args: Record<string, unknown>;
  readonly fields: readonly string[] | null;
  /** Optional JMESPath bound into argsHash when set. */
  readonly where: string | null;
  readonly argsHash: string;
  readonly risk: OperationRisk;
  readonly status: PendingExecutionStatus;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly approvedAt: string | null;
  readonly completedAt: string | null;
  readonly lastError: string | null;
  /** Set by atomic consume (approved → outcome_unknown). */
  readonly consumedAt: string | null;
  /** Replica / process id that won the consume CAS. */
  readonly consumedBy: string | null;
  /**
   * When true, automatic retry after outcome_unknown may attach
   * `mandateIdempotencyKey` (connector honors Idempotency-Key). When false,
   * only a person may mark applied / not applied / retry-with-key-touch in Review.
   */
  readonly idempotencyCapable: boolean;
  /**
   * Set by compare-and-set when authorizing keyed redrive (audit 2.18).
   * Cleared on finalize. Concurrent redrives lose the CAS.
   * There is no claim TTL today: if the claimant crashes before finalize, the
   * record stays claimed until an operator marks applied / not applied (or a
   * future claim-timeout lands).
   */
  readonly redriveClaimedAt: string | null;
  readonly redriveClaimedBy: string | null;
};

/**
 * Pure claim rules for keyed outcome_unknown redrive (audit 2.18).
 * Shared by file lockfile CAS, SQLite BEGIN IMMEDIATE, and Postgres FOR UPDATE.
 */
export function claimOutcomeUnknownRedrive(
  record: PendingExecutionRecord,
  claimedBy: string,
  now: string = new Date().toISOString()
): PendingExecutionRecord | null {
  if (record.status !== "outcome_unknown" || !record.idempotencyCapable) return null;
  if (record.redriveClaimedAt) return null;
  return {
    ...record,
    redriveClaimedAt: now,
    redriveClaimedBy: claimedBy,
  };
}

export type OutcomeUnknownResolve = "mark_applied" | "mark_not_applied" | "retry_with_key";

export type ParkExecuteResult = {
  readonly ok: false;
  readonly status: "mandate_required";
  readonly parked: true;
  readonly denied: false;
  readonly reason: string;
  readonly operationId: string;
  readonly executionId: string;
  readonly argsHash: string;
  readonly risk: OperationRisk;
  readonly approval: {
    /** Operator CLI — agents must not approve via MCP. */
    readonly cli: string;
    readonly declineCli: string;
    /** MCP `resume` is decline-only; approve is CLI / Review / console. */
    readonly declineTool: "resume";
  };
  readonly expiresAt: string;
};

/** Downstream APIs that support idempotency should use this key (Stripe, etc.). */
export function mandateIdempotencyKey(executionId: string): string {
  return `clawql-mandate:${executionId.trim()}`;
}

/** Turn one pending call into approved, declined or expired. Only the first attempt succeeds. */
export type DecideOnceInput = {
  readonly argsHash: string;
  readonly patch: {
    readonly status: "approved" | "declined" | "expired";
    readonly approvedAt?: string | null;
    readonly completedAt?: string | null;
    readonly lastError?: string | null;
  };
  /**
   * Runs once this attempt has won, before the decision is saved. If it rejects, the call stays
   * pending. Audit entries go here, so an attempt that is refused never writes one.
   */
  readonly beforeCommit?: () => Promise<void>;
};
