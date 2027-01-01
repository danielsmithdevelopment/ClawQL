/**
 * Operator / auto path: authorize + redrive an outcome_unknown mandate with
 * the same clawql-mandate:<executionId> Idempotency-Key (no second consume).
 */

import { Effect } from "effect";
import { getMcpRequestContext, runWithMcpRequestContext } from "clawql-core";
import { isManagedMultiTenant } from "clawql-auth/provider";
import {
  loadPendingExecution,
  mayAutoRetryOutcomeUnknown,
  resolvePendingOutcomeUnknown,
} from "../pending/pending-execution-service.js";
import type { PendingExecutionRecord } from "../pending/pending-execution-types.js";
import type { LoadSpecFn } from "../search/search-core.js";
import { loadSpec } from "../spec/spec-loader.js";
import { executeClawqlOperationEffect } from "./execute-core.js";

function fromPromise<A>(fn: () => Promise<A>): Effect.Effect<A, Error> {
  return Effect.tryPromise({
    try: fn,
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/**
 * Authorize keyed retry (WORM) then re-execute the parked payload.
 * Finalizes completed/failed via execute-core markPendingCompleted.
 */
export function redriveOutcomeUnknownWithKeyEffect(
  executionId: string,
  loadSpecFn: LoadSpecFn = loadSpec,
  home?: string
): Effect.Effect<PendingExecutionRecord, Error> {
  // Read once, before any wait. A later read can see another request's company.
  const requestContext = getMcpRequestContext();
  const orgId = isManagedMultiTenant()
    ? requestContext?.orgId?.trim() || requestContext?.tenantId?.trim()
    : undefined;
  const inCompany = <A>(step: () => Promise<A>): Promise<A> =>
    runWithMcpRequestContext(requestContext ?? {}, step);
  return Effect.gen(function* () {
    const id = executionId.trim();
    const before = yield* fromPromise(() =>
      inCompany(() => loadPendingExecution(id, home, orgId, requestContext))
    );
    if (before?.orgId && orgId && before.orgId !== orgId) {
      return yield* Effect.fail(new Error("This held call belongs to another company."));
    }
    if (!before) {
      return yield* Effect.fail(new Error(`Unknown executionId: ${id}`));
    }
    if (!mayAutoRetryOutcomeUnknown(before)) {
      return yield* Effect.fail(
        new Error(
          `Keyed redrive refused: status=${before.status} idempotencyCapable=${before.idempotencyCapable}`
        )
      );
    }
    // CAS claim happens inside resolvePendingOutcomeUnknown (retry_with_key).
    yield* fromPromise(() =>
      inCompany(() =>
        resolvePendingOutcomeUnknown(id, "retry_with_key", home, orgId, requestContext)
      )
    );
    yield* executeClawqlOperationEffect(
      {
        operationId: before.operationId,
        args: before.args,
        fields: before.fields ?? undefined,
        where: before.where ?? undefined,
        approvedExecutionId: before.executionId,
        home,
        tenantId: orgId,
        requestContext,
      },
      loadSpecFn
    );
    const after = yield* fromPromise(() =>
      inCompany(() => loadPendingExecution(id, home, orgId, requestContext))
    );
    if (!after) {
      return yield* Effect.fail(new Error(`Execution ${id} missing after redrive`));
    }
    return after;
  });
}

export async function redriveOutcomeUnknownWithKey(
  executionId: string,
  loadSpecFn?: LoadSpecFn,
  home?: string
): Promise<PendingExecutionRecord> {
  return Effect.runPromise(redriveOutcomeUnknownWithKeyEffect(executionId, loadSpecFn, home));
}
