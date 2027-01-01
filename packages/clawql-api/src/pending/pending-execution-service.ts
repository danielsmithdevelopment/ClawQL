/**
 * Effect Tag + Layer: park mandate executes and resume after human approval.
 * Consume is atomic (approved → outcome_unknown) before any side effect.
 */

import { hostname } from "node:os";
import { Context, Effect, Layer } from "effect";
import { getMcpRequestContext, tenantScopedSessionId } from "clawql-core";
import { appendProcessWormLazyEffect } from "../audit/clawql-audit-lazy.js";
import { recordHeldCallOutcomeEffect } from "../audit/tool-call-audit.js";
import type { OperationRisk } from "../risk/operation-risk-types.js";
import {
  formatSourceProposalPrincipalEffect,
  type SourceProposalPrincipal,
} from "../sources/source-proposal-principal.js";
import { resolveClawqlHome } from "../spec/custom-sources-store.js";
import { hashPendingArgsEffect } from "./args-hash.js";
import {
  decideOnceEffect,
  newExecutionIdEffect,
  pendingTtlHours,
  readPendingExecutionEffect,
  tryConsumeApprovedEffect,
  tryClaimOutcomeUnknownRedriveEffect,
  updatePendingStatusEffect,
  writePendingExecutionEffect,
} from "./pending-execution-store.js";
import {
  mandateIdempotencyKey,
  type DecideOnceInput,
  type OutcomeUnknownResolve,
  type ParkExecuteResult,
  type PendingExecutionRecord,
} from "./pending-execution-types.js";
import { resolvePendingOrgId } from "./pending-org.js";

export type ParkInput = {
  readonly operationId: string;
  readonly args: Record<string, unknown>;
  readonly fields?: readonly string[];
  readonly where?: string;
  readonly risk: OperationRisk;
  readonly home?: string;
  readonly orgId?: string;
  /** Override: connector honors Idempotency-Key (Stripe, etc.). */
  readonly idempotencyCapable?: boolean;
};

export type ResumeDecision = "approve" | "decline";

/** Options for park resume decide — approve requires an operator principal. */
export type DecidePendingOptions = {
  readonly home?: string;
  readonly orgId?: string;
  readonly context?: import("clawql-core").McpRequestContext;
  /**
   * Who is deciding. Approve requires `kind: "operator"` (CLI / Review / console).
   * Agents never hold this identity; MCP `resume` is decline-only.
   */
  readonly approvedBy?: SourceProposalPrincipal;
  /**
   * Saves the caller's own audit entry. Called only for the decision that wins, before it is
   * saved. If it rejects, the call stays pending.
   */
  readonly record?: () => Promise<void>;
};

export type ConsumeApprovedInput = {
  readonly executionId: string;
  readonly argsHash: string;
  readonly home?: string;
  readonly orgId?: string;
  readonly context?: DecidePendingOptions["context"];
  readonly consumedBy?: string;
  readonly nowMs?: number;
};

export class PendingExecutionService extends Context.Service<
  PendingExecutionService,
  {
    readonly park: (input: ParkInput) => Effect.Effect<ParkExecuteResult, Error>;
    readonly load: (
      executionId: string,
      home?: string,
      orgId?: string,
      context?: DecidePendingOptions["context"]
    ) => Effect.Effect<PendingExecutionRecord | null, Error>;
    readonly decide: (
      executionId: string,
      decision: ResumeDecision,
      options?: DecidePendingOptions
    ) => Effect.Effect<PendingExecutionRecord, Error>;
    /** Atomic one-shot consume. Null = refuse (already consumed, mismatch, expired). */
    readonly tryConsume: (
      input: ConsumeApprovedInput
    ) => Effect.Effect<PendingExecutionRecord | null, Error>;
    readonly markCompleted: (
      executionId: string,
      outcome: { readonly ok: boolean; readonly error?: string },
      home?: string,
      orgId?: string,
      context?: DecidePendingOptions["context"]
    ) => Effect.Effect<PendingExecutionRecord, Error>;
    /** Human resolve for stuck outcome_unknown (Review). */
    readonly resolveOutcomeUnknown: (
      executionId: string,
      resolution: OutcomeUnknownResolve,
      home?: string,
      orgId?: string,
      context?: DecidePendingOptions["context"]
    ) => Effect.Effect<PendingExecutionRecord, Error>;
  }
>()("clawql/PendingExecutionService") {}

/** Automatic retry only when the parked op's connector is idempotency-capable. */
export function mayAutoRetryOutcomeUnknown(record: PendingExecutionRecord): boolean {
  return record.status === "outcome_unknown" && record.idempotencyCapable === true;
}

function isExpired(record: PendingExecutionRecord, now = Date.now()): boolean {
  return Date.parse(record.expiresAt) <= now;
}

/** The company comes from the held call. The person is known when an agent session asked. */
function companyAndPerson(record: PendingExecutionRecord): Record<string, string> {
  const sub = getMcpRequestContext()?.sub?.trim();
  return { ...(record.orgId ? { orgId: record.orgId } : {}), ...(sub ? { sub } : {}) };
}

function decisionSessionId(): string {
  return (
    tenantScopedSessionId(getMcpRequestContext()) ||
    process.env.CLAWQL_SESSION_ID?.trim() ||
    "pending-execute"
  );
}

function defaultConsumedBy(): string {
  return `host:${hostname()}:pid:${process.pid}`;
}

export const PendingExecutionLive = Layer.succeed(
  PendingExecutionService,
  PendingExecutionService.of({
    park: (input) =>
      Effect.gen(function* () {
        const home = input.home ?? resolveClawqlHome();
        const executionId = yield* newExecutionIdEffect();
        const argsHash = yield* hashPendingArgsEffect({
          operationId: input.operationId,
          args: input.args,
          fields: input.fields,
          where: input.where,
        });
        const createdAt = new Date().toISOString();
        const expiresAt = new Date(Date.now() + pendingTtlHours() * 60 * 60 * 1000).toISOString();
        const resolvedOrgId = resolvePendingOrgId({ home, orgId: input.orgId });
        const record: PendingExecutionRecord = {
          version: 1,
          executionId,
          orgId: resolvedOrgId || null,
          operationId: input.operationId,
          args: input.args,
          fields: input.fields ? [...input.fields] : null,
          where: input.where?.trim() ? input.where : null,
          argsHash,
          risk: input.risk,
          status: "pending",
          createdAt,
          expiresAt,
          approvedAt: null,
          completedAt: null,
          lastError: null,
          consumedAt: null,
          consumedBy: null,
          idempotencyCapable: input.idempotencyCapable === true,
          redriveClaimedAt: null,
          redriveClaimedBy: null,
        };
        yield* writePendingExecutionEffect(record, home, resolvedOrgId || undefined);
        // D6 G4 / gRPC-T1: stamp verified ALS claims so wire suites can assert
        // tenant + subject survived Session message rebinding.
        const mcpCtx = getMcpRequestContext();
        const tenantId = mcpCtx?.tenantId?.trim() || undefined;
        const sub = mcpCtx?.sub?.trim() || mcpCtx?.agentId?.trim() || undefined;
        const sessionId =
          tenantScopedSessionId(mcpCtx) ||
          mcpCtx?.sessionId?.trim() ||
          process.env.CLAWQL_SESSION_ID?.trim() ||
          "pending-execute";
        yield* appendProcessWormLazyEffect({
          type: "HUMAN_DECISION_REQUESTED",
          timestamp: createdAt,
          sessionId,
          metadata: {
            executionId,
            operationId: input.operationId,
            argsHash,
            riskPolicy: input.risk.policy,
            riskLevel: input.risk.level,
            expiresAt,
            idempotencyKey: mandateIdempotencyKey(executionId),
            ...(resolvedOrgId ? { orgId: resolvedOrgId } : {}),
            ...(tenantId ? { tenantId } : {}),
            ...(sub ? { sub } : {}),
          },
        });
        return {
          ok: false as const,
          status: "mandate_required" as const,
          parked: true as const,
          denied: false as const,
          reason: "Operation risk policy requires a mandate before execute",
          operationId: input.operationId,
          executionId,
          argsHash,
          risk: input.risk,
          approval: {
            cli: `clawql resume ${executionId}`,
            declineCli: `clawql resume --decline ${executionId}`,
            declineTool: "resume" as const,
          },
          expiresAt,
        };
      }),

    load: (executionId, home, orgId, context) =>
      readPendingExecutionEffect(executionId, home ?? resolveClawqlHome(), orgId, context),

    decide: (executionId, decision, options) =>
      Effect.gen(function* () {
        const home = options?.home ?? resolveClawqlHome();
        const orgId = options?.orgId;
        const context = options?.context;
        const record = yield* readPendingExecutionEffect(executionId, home, orgId, context);
        if (!record) {
          return yield* Effect.fail(new Error(`Unknown executionId: ${executionId}`));
        }
        if (record.status !== "pending") {
          return yield* Effect.fail(
            new Error(`Execution ${executionId} is not pending (status=${record.status})`)
          );
        }
        const expectedHash = yield* hashPendingArgsEffect({
          operationId: record.operationId,
          args: record.args,
          fields: record.fields ?? undefined,
          where: record.where ?? undefined,
        });
        if (expectedHash !== record.argsHash) {
          return yield* Effect.fail(
            new Error(`argsHash mismatch for ${executionId} — parked payload was tampered`)
          );
        }

        const { argsHash } = record;
        const decideOnce = (
          patch: DecideOnceInput["patch"],
          beforeCommit?: () => Promise<void>
        ): Effect.Effect<PendingExecutionRecord, Error> =>
          Effect.gen(function* () {
            const decided = yield* decideOnceEffect(
              executionId,
              { argsHash, patch, beforeCommit },
              home,
              orgId,
              context
            );
            if (decided) return decided;
            const now = yield* readPendingExecutionEffect(executionId, home, orgId, context);
            return yield* Effect.fail(
              new Error(
                now?.status === "pending"
                  ? `Execution ${executionId} expired at ${now.expiresAt}`
                  : `Execution ${executionId} is not pending (status=${now?.status ?? "deleted"})`
              )
            );
          });

        if (isExpired(record)) {
          const expired = yield* decideOnce({
            status: "expired",
            lastError: "pending execution expired",
          });
          return yield* Effect.fail(
            new Error(`Execution ${executionId} expired at ${expired.expiresAt}`)
          );
        }

        const now = new Date().toISOString();
        const entry = {
          timestamp: now,
          sessionId: decisionSessionId(),
          metadata: {
            ...companyAndPerson(record),
            executionId,
            operationId: record.operationId,
            argsHash,
          },
        };
        if (decision === "decline") {
          const declinedBy = options?.approvedBy
            ? yield* formatSourceProposalPrincipalEffect(options.approvedBy)
            : undefined;
          // The console writes its own review entry for a decision made there.
          const calledOverMcp = Boolean(getMcpRequestContext());
          let unsaved: Error | undefined;
          const declined = yield* decideOnce(
            { status: "declined", approvedAt: null, completedAt: now },
            async () => {
              await options?.record?.();
              if (calledOverMcp) {
                await Effect.runPromise(
                  recordHeldCallOutcomeEffect({ ...record, outcome: "declined" })
                );
              }
              // A decline still applies when WORM is down. The caller is told below.
              await Effect.runPromise(
                appendProcessWormLazyEffect({
                  type: "HUMAN_REJECTION",
                  ...entry,
                  metadata: { ...entry.metadata, ...(declinedBy ? { declinedBy } : {}) },
                })
              ).catch((cause: unknown) => {
                unsaved = cause instanceof Error ? cause : new Error(String(cause));
              });
            }
          );
          if (unsaved) return yield* Effect.fail(unsaved);
          return declined;
        }

        const approvedBy = options?.approvedBy;
        if (!approvedBy || approvedBy.kind !== "operator") {
          return yield* Effect.fail(
            new Error(
              "Mandate approve is operator-only: use `clawql resume <id>` or Review/console " +
                "(MCP `resume` is decline-only; agents cannot self-approve)"
            )
          );
        }
        const approvedByFormatted = yield* formatSourceProposalPrincipalEffect(approvedBy);
        return yield* decideOnce({ status: "approved", approvedAt: now }, async () => {
          await options?.record?.();
          await Effect.runPromise(
            appendProcessWormLazyEffect({
              type: "HUMAN_APPROVAL",
              ...entry,
              metadata: { ...entry.metadata, approvedBy: approvedByFormatted },
            })
          );
        });
      }),

    tryConsume: (input) =>
      Effect.gen(function* () {
        const home = input.home ?? resolveClawqlHome();
        const consumed = yield* tryConsumeApprovedEffect(
          input.executionId,
          {
            argsHash: input.argsHash,
            consumedBy: input.consumedBy ?? defaultConsumedBy(),
            nowMs: input.nowMs,
          },
          home,
          input.orgId,
          input.context
        );
        if (!consumed) return null;
        const ts = consumed.consumedAt ?? new Date().toISOString();
        yield* appendProcessWormLazyEffect({
          type: "MANDATE_CONSUMED",
          timestamp: ts,
          sessionId: decisionSessionId(),
          metadata: {
            ...companyAndPerson(consumed),
            executionId: consumed.executionId,
            operationId: consumed.operationId,
            argsHash: consumed.argsHash,
            consumedBy: consumed.consumedBy,
            status: consumed.status,
            idempotencyKey: mandateIdempotencyKey(consumed.executionId),
            outcome: "unknown",
          },
        });
        return consumed;
      }),

    markCompleted: (executionId, outcome, homeOpt, orgId, context) =>
      Effect.gen(function* () {
        const home = homeOpt ?? resolveClawqlHome();
        const existing = yield* readPendingExecutionEffect(executionId, home, orgId, context);
        if (!existing) {
          return yield* Effect.fail(new Error(`Unknown executionId: ${executionId}`));
        }
        if (existing.status === "completed" || existing.status === "failed") {
          return existing;
        }
        if (existing.status !== "outcome_unknown") {
          return yield* Effect.fail(
            new Error(
              `Execution ${executionId} cannot finalize from status=${existing.status} (expected outcome_unknown)`
            )
          );
        }
        const completedAt = new Date().toISOString();
        const next = yield* updatePendingStatusEffect(
          executionId,
          {
            status: outcome.ok ? "completed" : "failed",
            completedAt,
            lastError: outcome.ok ? null : (outcome.error ?? "execute failed"),
          },
          home,
          orgId,
          context
        );
        yield* appendProcessWormLazyEffect({
          type: "MANDATE_FINALIZED",
          timestamp: completedAt,
          sessionId: decisionSessionId(),
          metadata: {
            ...companyAndPerson(existing),
            executionId,
            operationId: existing.operationId,
            argsHash: existing.argsHash,
            ok: outcome.ok,
            error: outcome.error ?? null,
            idempotencyKey: mandateIdempotencyKey(executionId),
          },
        });
        yield* recordHeldCallOutcomeEffect({
          ...existing,
          outcome: outcome.ok ? "done" : "failed",
        });
        if (next.redriveClaimedAt || next.redriveClaimedBy) {
          const cleared = { ...next, redriveClaimedAt: null, redriveClaimedBy: null };
          yield* writePendingExecutionEffect(cleared, home, orgId, context);
          return cleared;
        }
        return next;
      }),

    resolveOutcomeUnknown: (executionId, resolution, homeOpt, orgId, context) =>
      Effect.gen(function* () {
        const home = homeOpt ?? resolveClawqlHome();
        const existing = yield* readPendingExecutionEffect(executionId, home, orgId, context);
        if (!existing) {
          return yield* Effect.fail(new Error(`Unknown executionId: ${executionId}`));
        }
        if (existing.status !== "outcome_unknown") {
          return yield* Effect.fail(
            new Error(`Execution ${executionId} is not outcome_unknown (status=${existing.status})`)
          );
        }
        if (resolution === "mark_applied" || resolution === "mark_not_applied") {
          const completedAt = new Date().toISOString();
          const ok = resolution === "mark_applied";
          const next = yield* updatePendingStatusEffect(
            executionId,
            {
              status: ok ? "completed" : "failed",
              completedAt,
              lastError: ok ? null : "operator marked not applied",
            },
            home,
            orgId,
            context
          );
          yield* appendProcessWormLazyEffect({
            type: "MANDATE_FINALIZED",
            timestamp: completedAt,
            sessionId: decisionSessionId(),
            metadata: {
              ...companyAndPerson(existing),
              executionId,
              operationId: existing.operationId,
              argsHash: existing.argsHash,
              ok,
              error: ok ? null : "operator marked not applied",
              idempotencyKey: mandateIdempotencyKey(executionId),
              resolvedBy: "operator",
            },
          });
          return next;
        }
        // retry_with_key — CAS claim then authorize; never a second consume (audit 2.18).
        if (!existing.idempotencyCapable) {
          return yield* Effect.fail(
            new Error(
              `Retry with key refused: operation ${existing.operationId} is not idempotency-capable. Mark applied or not applied instead.`
            )
          );
        }
        const claimed = yield* tryClaimOutcomeUnknownRedriveEffect(
          executionId,
          defaultConsumedBy(),
          home,
          orgId,
          context
        );
        if (!claimed) {
          return yield* Effect.fail(
            new Error(
              `Keyed redrive refused: execution ${executionId} already claimed or not redriveable`
            )
          );
        }
        const now = claimed.redriveClaimedAt ?? new Date().toISOString();
        yield* appendProcessWormLazyEffect({
          type: "MANDATE_RETRY_AUTHORIZED",
          timestamp: now,
          sessionId: decisionSessionId(),
          metadata: {
            ...companyAndPerson(claimed),
            executionId,
            operationId: claimed.operationId,
            argsHash: claimed.argsHash,
            idempotencyKey: mandateIdempotencyKey(executionId),
            authorizedBy: "operator",
            redriveClaimedBy: claimed.redriveClaimedBy,
          },
        });
        return claimed;
      }),
  })
);

/** Host façade for execute-core park path. */
export async function parkMandateExecute(input: ParkInput): Promise<ParkExecuteResult> {
  return Effect.runPromise(
    Effect.gen(function* () {
      const svc = yield* PendingExecutionService;
      return yield* svc.park(input);
    }).pipe(Effect.provide(PendingExecutionLive))
  );
}

export async function decidePendingExecution(
  executionId: string,
  decision: ResumeDecision,
  homeOrOptions?: string | DecidePendingOptions
): Promise<PendingExecutionRecord> {
  const options: DecidePendingOptions =
    typeof homeOrOptions === "string" ? { home: homeOrOptions } : (homeOrOptions ?? {});
  return Effect.runPromise(
    Effect.gen(function* () {
      const svc = yield* PendingExecutionService;
      return yield* svc.decide(executionId, decision, options);
    }).pipe(Effect.provide(PendingExecutionLive))
  );
}

export async function loadPendingExecution(
  executionId: string,
  home?: string,
  orgId?: string,
  context?: DecidePendingOptions["context"]
): Promise<PendingExecutionRecord | null> {
  return Effect.runPromise(
    Effect.gen(function* () {
      const svc = yield* PendingExecutionService;
      return yield* svc.load(executionId, home, orgId, context);
    }).pipe(Effect.provide(PendingExecutionLive))
  );
}

export async function tryConsumeApprovedMandate(
  input: ConsumeApprovedInput
): Promise<PendingExecutionRecord | null> {
  return Effect.runPromise(
    Effect.gen(function* () {
      const svc = yield* PendingExecutionService;
      return yield* svc.tryConsume(input);
    }).pipe(Effect.provide(PendingExecutionLive))
  );
}

/**
 * Say why a parked call may not run, for the agent that asked. `declined` is its own status:
 * `mandate_required` would tell the agent to ask for the same thing again.
 */
export async function explainUnusableMandate(input: {
  readonly executionId: string;
  readonly argsHash: string;
  readonly home?: string;
  readonly orgId?: string;
  readonly context?: DecidePendingOptions["context"];
}): Promise<{ readonly status: "declined" | "mandate_required"; readonly reason: string }> {
  const id = input.executionId;
  const record = await loadPendingExecution(id, input.home, input.orgId, input.context);
  const refusal = (reason: string) => ({ status: "mandate_required" as const, reason });
  if (!record) return refusal(`No approval request ${id} exists`);
  if (record.status === "declined") {
    return {
      status: "declined",
      reason: `A person declined ${id}. The action did not run. Do not ask for it again unless they tell you to.`,
    };
  }
  if (record.status === "expired" || (record.consumedAt === null && isExpired(record))) {
    return refusal(`The approval request ${id} expired. The action did not run.`);
  }
  if (record.status === "pending") {
    return refusal(`The approval request ${id} is still waiting for a person`);
  }
  if (record.status === "approved" && record.argsHash !== input.argsHash) {
    return refusal(`The arguments are not the ones approved in ${id} (digest mismatch)`);
  }
  return refusal(`The approval ${id} was already used`);
}

export async function markPendingCompleted(
  executionId: string,
  outcome: { readonly ok: boolean; readonly error?: string },
  home?: string,
  orgId?: string,
  context?: DecidePendingOptions["context"]
): Promise<PendingExecutionRecord> {
  return Effect.runPromise(
    Effect.gen(function* () {
      const svc = yield* PendingExecutionService;
      return yield* svc.markCompleted(executionId, outcome, home, orgId, context);
    }).pipe(Effect.provide(PendingExecutionLive))
  );
}

export async function resolvePendingOutcomeUnknown(
  executionId: string,
  resolution: OutcomeUnknownResolve,
  home?: string,
  orgId?: string,
  context?: DecidePendingOptions["context"]
): Promise<PendingExecutionRecord> {
  return Effect.runPromise(
    Effect.gen(function* () {
      const svc = yield* PendingExecutionService;
      return yield* svc.resolveOutcomeUnknown(executionId, resolution, home, orgId, context);
    }).pipe(Effect.provide(PendingExecutionLive))
  );
}
