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
  /** Who asked, from the verified session. Missing on calls that were held before this existed. */
  readonly requester?: PendingRequester | null;
  /** Set by "Deny and block": the same call from the same session is refused without a new item. */
  readonly block?: PendingBlock | null;
  /** When the agent was told how its request ended. After that, the same call is a new request. */
  readonly reportedAt?: string | null;
};

export type PendingBlock = {
  readonly at: string;
  readonly by: string;
  readonly liftedAt?: string;
  readonly liftedBy?: string;
};

export type PendingRequester = {
  /** Which calls count as the same session. See `agentSessionScope`. Absent when none is known. */
  readonly scope?: string;
  readonly keyId?: string;
  readonly sub?: string;
  readonly ownerUserId?: string;
  readonly sessionId?: string;
  readonly tokenUse?: string;
  readonly aiProvider?: string;
  /** Permissions of the session when it asked. */
  readonly permissions?: readonly string[];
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

/** What an agent hears when it repeats a call that a person has already denied. */
export type DeniedExecuteResult = {
  readonly ok: false;
  readonly status: "declined" | "blocked";
  readonly parked: false;
  readonly denied: true;
  readonly reason: string;
  readonly operationId: string;
  readonly executionId: string;
  readonly argsHash: string;
  readonly risk: OperationRisk;
};

export type HoldAnswer = ParkExecuteResult | DeniedExecuteResult;

/** Downstream APIs that support idempotency should use this key (Stripe, etc.). */
export function mandateIdempotencyKey(executionId: string): string {
  return `clawql-mandate:${executionId.trim()}`;
}

/** One change of a held call that only the first attempt can make. */
export type ChangeOnceInput = {
  readonly argsHash: string;
  /** What the call must be at that moment. */
  readonly from: {
    readonly status: PendingExecutionStatus;
    /** Compared with the store's clock. Left out when the expiry does not matter. */
    readonly expired?: boolean;
    /** The call must still block its session. */
    readonly blocking?: true;
  };
  readonly patch: Partial<
    Pick<
      PendingExecutionRecord,
      "approvedAt" | "completedAt" | "lastError" | "block" | "reportedAt"
    >
  > & { readonly status: PendingExecutionStatus };
  /**
   * Runs once this attempt has won, before the change is saved. If it rejects, nothing changes.
   * Audit entries go here, so an attempt that is refused never writes one.
   */
  readonly beforeCommit?: () => Promise<void>;
};

/** A block holds, for the session that asked, until a person lifts it. */
export function blocksSession(record: Pick<PendingExecutionRecord, "block">): boolean {
  return Boolean(record.block && !record.block.liftedAt);
}
