/**
 * Durable program runner (ADR 0015 durable code mode — program mode step 2).
 *
 * Runs a v0 plan with each host-served call journaled (fsync'd) before the program
 * moves on. A program that crashed, timed out or was interrupted resumes from its
 * journal: journaled calls replay without calling the host again, and journaled
 * nondeterministic values (`clock.startedAt`, `sleep.<i>.wakeAt`) replay unchanged.
 *
 * At most once for writes: before a call that can reach the host as a write, an
 * intent is journaled. On resume, an intent without an entry means the write may or
 * may not have happened, so the call is reported `outcome_unknown` and is not re-run.
 * Interrupted reads re-run.
 *
 * The journal is a celld-shaped file (JSONL) stand-in until the celld pin hosts the
 * isolate (see program-journal.ts). There is no isolate snapshot: resume re-runs the
 * plan loop, which is deterministic given the journaled results.
 */

import { appendProcessWormGatedEffect } from "../audit/worm-append-gated.js";
import { Clock, Context, Data, Duration, Effect, Layer, Option, Result } from "effect";
import { isReadOperation } from "../ifc/session-ifc-enforce.js";
import { resolveSessionLabelKey } from "../ifc/session-label-store.js";
import { canonicalizeForHash } from "../pending/args-hash.js";
import {
  resolveProgramCapsEffect,
  resolveProgramTimeoutMsEffect,
  type ProgramCaps,
} from "./program-caps.js";
import {
  hashProgramSourceEffect,
  programJournalLayer,
  ProgramJournalService,
  validateProgramIdEffect,
  type ProgramJournal,
  type ProgramJournalApi,
  type ProgramJournalEntry,
  type ProgramJournalError,
  type ProgramJournalIntent,
  type ProgramJournalStatus,
} from "./program-journal.js";
import type {
  ProgramPlan,
  ProgramPlanCall,
  ProgramPlanExecuteCall,
  ProgramPlanMode,
} from "./program-plan.js";
import {
  checkProgramPlanCapsEffect,
  newProgramIdEffect,
  prepareProgramPlanEffect,
  runProgramPlanEffect,
  type DurableProgramDiagnostics,
  type ExecuteProgramInput,
  type ExecuteProgramResult,
  type ProgramCallHooks,
  type ProgramCallOutcome,
  type ProgramCallRecord,
  type ProgramHost,
} from "./program-runner.js";

export const DURABLE_PROGRAM_HONESTY =
  "v0 plan runner with a durable journal: a celld-shaped file (JSONL) stand-in until the celld pin hosts the isolate. Journaled calls replay on resume and are not re-run; a non-read call in flight when the program stopped resumes as outcome_unknown. source must be a JSON plan, not free-form JS.";

/** Nondeterministic value journaled on the first attempt and replayed on every resume. */
export const NONDET_STARTED_AT = "clock.startedAt";

/** Journaled wake deadline for plan `sleep` at `index` (claim-path §2). */
export const nondetSleepWakeAtKey = (index: number): string => `sleep.${index}.wakeAt`;

/** Journaled mandate id for plan `await_approval` at `index` (claim-path §2). */
export const nondetAwaitApprovalKey = (index: number): string =>
  `await_approval.${index}.executionId`;

/**
 * Optional pre-call request digest for plan `model_call` at `index`.
 * Entry args already bind prompt/model; this captures the digest before the
 * host returns so a mid-call crash still has a bound request fingerprint.
 */
export const nondetModelCallRequestDigestKey = (index: number): string =>
  `model_call.${index}.requestDigest`;

const PARKED_HINT =
  "Resume with execute_program { programId }: journaled calls replay and are not re-run. Raise timeoutMs (capped) if a single call needs longer.";

const OUTCOME_UNKNOWN_REASON =
  "A non-read call was in flight when the program stopped; it is not re-run (at most once).";

const OUTCOME_UNKNOWN_HINT =
  "Check the provider for the side effect before retrying it with plain execute.";

export type DurableProgramInput = Omit<ExecuteProgramInput, "source"> & {
  /** JSON plan. Required to start a program; on resume it must match the journaled source. */
  readonly source?: string;
  /** Start under this id, or resume it when its journal exists. Generated when omitted. */
  readonly programId?: string;
};

export type DurableProgramRunOptions = {
  /**
   * Crash simulation for tests: die once this many calls have run and been journaled
   * in this attempt, leaving the program `running` with nothing finalized.
   */
  readonly simulateCrashAfterCalls?: number;
};

export type ResumeProgramOptions = DurableProgramRunOptions & {
  readonly sessionId?: string;
  readonly timeoutMs?: number;
};

export type DurableProgramRefusalCode =
  | "invalid_plan"
  | "program_source_required"
  | "invalid_program_id"
  | "program_not_found"
  | "program_source_mismatch"
  | "program_failed"
  | "program_busy"
  | "journal_unavailable"
  | "journal_corrupt"
  | "journal_divergence"
  | "replay_label_failed"
  | "awaiting_approval"
  | "worm_append_failed";

/** The defect {@link DurableProgramRunOptions.simulateCrashAfterCalls} dies with. */
export class ProgramCrashSimulated extends Data.TaggedError("ProgramCrashSimulated")<{
  readonly programId: string;
  readonly afterCalls: number;
}> {}

class DurableProgramRefusal extends Data.TaggedError("DurableProgramRefusal")<{
  readonly programId: string;
  readonly code: DurableProgramRefusalCode;
  readonly message: string;
  readonly fixHint?: string;
  readonly mode?: ProgramPlanMode;
}> {}

type RiskInfo = Effect.Success<ReturnType<ProgramHost["resolveRisk"]>>;

type AttemptContext = {
  readonly api: ProgramJournalApi;
  readonly journal: ProgramJournal;
  readonly resumed: boolean;
  readonly host: ProgramHost;
  readonly env: NodeJS.ProcessEnv;
  readonly caps: ProgramCaps;
  readonly input: DurableProgramInput;
  readonly options: DurableProgramRunOptions;
  readonly startedAtMs: number;
};

type AttemptProgress = {
  readonly mode: ProgramPlanMode;
  readonly callCount: number;
  readonly calls: readonly ProgramCallRecord[];
  readonly durable: DurableProgramDiagnostics;
};

const nowIsoEffect: Effect.Effect<string> = Effect.map(Clock.currentTimeMillis, (ms) =>
  new Date(ms).toISOString()
);

function callIdFor(call: ProgramPlanCall, index: number): string {
  return call.id ?? `call_${index}`;
}

/** Call inputs an entry is bound to, besides its tool and operationId. */
function journaledArgs(call: ProgramPlanCall): Record<string, unknown> {
  if (call.tool === "execute") return { ...(call.args ?? {}) };
  if (call.tool === "search") {
    return { query: call.query, ...(call.limit !== undefined ? { limit: call.limit } : {}) };
  }
  if (call.tool === "sleep") return { durationMs: call.durationMs };
  if (call.tool === "await_approval") return { executionId: call.executionId };
  return {
    prompt: call.prompt,
    ...(call.model !== undefined ? { model: call.model } : {}),
  };
}

function entryMatchesCall(entry: ProgramJournalEntry, call: ProgramPlanCall, index: number) {
  return (
    entry.tool === call.tool &&
    entry.callId === callIdFor(call, index) &&
    entry.operationId === (call.tool === "execute" ? call.operationId : undefined) &&
    canonicalizeForHash(entry.args ?? {}) === canonicalizeForHash(journaledArgs(call))
  );
}

function toJournalEntry(
  index: number,
  call: ProgramPlanCall,
  outcome: ProgramCallOutcome,
  completedAt: string
): ProgramJournalEntry {
  const { record } = outcome;
  return {
    index,
    callId: callIdFor(call, index),
    tool: call.tool,
    ...(call.tool === "execute" ? { operationId: call.operationId } : {}),
    args: journaledArgs(call),
    result: {
      ok: record.ok,
      status: record.status,
      error: record.error,
      resultPreview: record.resultPreview,
      value: outcome.value,
    },
    completedAt,
  };
}

function recordFieldsForCall(call: ProgramPlanCall): Partial<{
  operationId: string;
  query: string;
}> {
  if (call.tool === "execute") return { operationId: call.operationId };
  if (call.tool === "search") return { query: call.query };
  return {};
}

function awaitApprovalOutcome(
  programId: string,
  call: Extract<ProgramPlanCall, { tool: "await_approval" }>,
  index: number,
  status: string,
  ok: boolean,
  error?: string
): ProgramCallOutcome {
  const value = {
    ok,
    status,
    executionId: call.executionId,
    pendingStatus: status === "mandate_missing" ? null : status,
  };
  return {
    record: {
      index,
      id: call.id,
      tool: "await_approval",
      ok,
      programId,
      status,
      ...(error !== undefined ? { error } : {}),
      resultPreview: JSON.stringify(value).slice(0, 512),
    },
    value,
  };
}

/** The call as the program first observed it, rebuilt from its journal entry. */
function replayedOutcome(
  programId: string,
  call: ProgramPlanCall,
  index: number,
  entry: ProgramJournalEntry
): ProgramCallOutcome {
  const { result } = entry;
  return {
    record: {
      index,
      id: call.id,
      tool: call.tool,
      ...recordFieldsForCall(call),
      ok: result.ok,
      programId,
      error: result.error,
      status: result.status,
      resultPreview: result.resultPreview,
      replayed: true,
    },
    value: result.value,
  };
}

function sleepOutcome(
  programId: string,
  call: Extract<ProgramPlanCall, { tool: "sleep" }>,
  index: number,
  wakeAt: string
): ProgramCallOutcome {
  const value = { ok: true as const, sleptMs: call.durationMs, wakeAt };
  return {
    record: {
      index,
      id: call.id,
      tool: "sleep",
      ok: true,
      programId,
      status: "slept",
      resultPreview: JSON.stringify(value).slice(0, 512),
    },
    value,
  };
}

function outcomeUnknown(
  programId: string,
  call: ProgramPlanExecuteCall,
  index: number,
  intent: ProgramJournalIntent
): ProgramCallOutcome {
  return {
    record: {
      index,
      id: call.id,
      tool: "execute",
      operationId: call.operationId,
      ok: false,
      programId,
      error: OUTCOME_UNKNOWN_REASON,
      status: "outcome_unknown",
    },
    value: {
      ok: false,
      status: "outcome_unknown",
      operationId: call.operationId,
      startedAt: intent.startedAt,
      reason: OUTCOME_UNKNOWN_REASON,
      fixHint: OUTCOME_UNKNOWN_HINT,
    },
  };
}

/**
 * One risk lookup per operation per attempt, inside the program's timeout: the intent
 * check and the runner's gate must classify a call the same way, or a write could
 * reach the host without an intent.
 */
function memoizeRiskEffect(host: ProgramHost, plan: ProgramPlan): Effect.Effect<ProgramHost> {
  return Effect.gen(function* () {
    const operationIds = [
      ...new Set(plan.calls.flatMap((call) => (call.tool === "execute" ? [call.operationId] : []))),
    ];
    const facts = yield* Effect.cached(
      Effect.map(
        Effect.forEach(operationIds, (operationId) =>
          Effect.map(Effect.result(host.resolveRisk(operationId)), (r) => [operationId, r] as const)
        ),
        (pairs) => new Map(pairs)
      )
    );
    return {
      ...host,
      resolveRisk: (operationId) =>
        Effect.flatMap(facts, (byOperation): Effect.Effect<RiskInfo, Error> => {
          const r = byOperation.get(operationId);
          if (r === undefined) return host.resolveRisk(operationId);
          return Result.isSuccess(r) ? Effect.succeed(r.success) : Effect.fail(r.failure);
        }),
    };
  });
}

/**
 * Whether `call` can reach the host as a write. Only `allow` executes run, and one
 * without operation facts counts as a write (fail closed); a failed lookup never runs.
 */
function mayRunAsWriteEffect(call: ProgramPlanCall, host: ProgramHost): Effect.Effect<boolean> {
  if (call.tool !== "execute") return Effect.succeed(false);
  return host.resolveRisk(call.operationId).pipe(
    Effect.map(
      (info) =>
        info.found &&
        info.policy === "allow" &&
        (info.operation === undefined || !isReadOperation(info.operation))
    ),
    Effect.catch(() => Effect.succeed(false))
  );
}

function journalRefusal(e: ProgramJournalError): DurableProgramRefusal {
  switch (e.reason) {
    case "invalid_id":
      return new DurableProgramRefusal({
        programId: "",
        code: "invalid_program_id",
        message: e.message,
        fixHint: "Pass the programId an earlier execute_program returned, or omit it.",
      });
    case "busy":
    case "exists":
      return new DurableProgramRefusal({
        programId: e.programId,
        code: "program_busy",
        message: `program ${e.programId} is already running`,
        fixHint: "Wait for the running attempt to end, then resume it.",
      });
    case "corrupt":
      return new DurableProgramRefusal({
        programId: e.programId,
        code: "journal_corrupt",
        message: e.message,
        fixHint: "This journal cannot be replayed; start a new program.",
      });
    case "not_found":
    case "io":
      return new DurableProgramRefusal({
        programId: e.programId,
        code: "journal_unavailable",
        message: e.message,
        fixHint:
          "Make CLAWQL_PROGRAM_JOURNAL_DIR writable (a directory this user owns), then resume.",
      });
  }
}

function journalEffect<A>(
  effect: Effect.Effect<A, ProgramJournalError>
): Effect.Effect<A, DurableProgramRefusal> {
  return Effect.mapError(effect, journalRefusal);
}

function refusalResult(
  refusal: DurableProgramRefusal,
  elapsedMs: number,
  progress?: AttemptProgress
): ExecuteProgramResult {
  return {
    ok: false,
    programId: refusal.programId,
    result: null,
    calls: progress?.calls ?? [],
    diagnostics: {
      interpreter: "plan-runner-v0",
      honesty: DURABLE_PROGRAM_HONESTY,
      programId: refusal.programId,
      mode: progress?.mode ?? refusal.mode,
      callCount: progress?.callCount ?? 0,
      elapsedMs,
      code: refusal.code,
      error: refusal.message,
      fixHint: refusal.fixHint,
      durable: progress?.durable,
    },
  };
}

function runAttemptEffect(
  ctx: AttemptContext
): Effect.Effect<ExecuteProgramResult, DurableProgramRefusal> {
  return Effect.gen(function* () {
    const { api, journal, host, input } = ctx;
    const { programId, plan } = journal;
    const replayOnly = journal.status === "completed";
    const entries = new Map(journal.entries.map((e) => [e.index, e] as const));
    const intents = new Map(journal.intents.map((i) => [i.index, i] as const));
    const landed = new Map<number, ProgramCallRecord>();
    let replayedCalls = 0;
    let executedCalls = 0;
    let outcomeUnknownCalls = 0;
    const crashAfter = ctx.options.simulateCrashAfterCalls;

    const journaledStart = journal.nondet.find((n) => n.key === NONDET_STARTED_AT);
    const startedAt =
      journaledStart !== undefined
        ? String(journaledStart.value)
        : yield* Effect.gen(function* () {
            const at = yield* nowIsoEffect;
            if (!replayOnly) {
              yield* journalEffect(
                api.appendNondet(programId, { key: NONDET_STARTED_AT, value: at })
              );
            }
            return at;
          });

    const progress = (status: ProgramJournalStatus): AttemptProgress => ({
      mode: plan.mode,
      callCount: plan.calls.length,
      calls: [...landed.values()].sort((a, b) => a.index - b.index),
      durable: {
        backend: api.backend,
        status,
        resumed: ctx.resumed,
        replayedCalls,
        executedCalls,
        outcomeUnknownCalls,
        journaledCalls: journal.entries.length + executedCalls + outcomeUnknownCalls,
        startedAt,
      },
    });

    const auditResult = (metadata: Readonly<Record<string, unknown>>) =>
      appendProcessWormGatedEffect({
        type: "TOOL_CALL_RESULT",
        timestamp: new Date().toISOString(),
        sessionId: input.sessionId ?? "",
        metadata: {
          source: "execute_program",
          programId,
          journal: api.backend,
          ...metadata,
          ...(input.orgId ? { orgId: input.orgId } : {}),
          ...(input.actor ? { actor: input.actor } : {}),
        },
      }).pipe(
        Effect.asVoid,
        Effect.mapError(
          (e) =>
            new DurableProgramRefusal({
              programId,
              code: "worm_append_failed",
              message: e instanceof Error ? e.message : String(e),
              fixHint:
                "Process WORM append failed (CLAWQL_TIER=regulated or CLAWQL_WORM_REQUIRED=1). Fix the trail and resume.",
            })
        )
      );

    const diverged = (index: number, why: string) =>
      Effect.fail(
        new DurableProgramRefusal({
          programId,
          code: "journal_divergence",
          message: `program journal ${programId} call ${index}: ${why}`,
          fixHint: "The journal no longer matches its plan; start a new program.",
        })
      );

    // Journaled and counted together, so a parked result reports exactly what landed.
    const land = (
      index: number,
      call: ProgramPlanCall,
      outcome: ProgramCallOutcome,
      kind: "executed" | "outcome_unknown"
    ) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const completedAt = yield* nowIsoEffect;
          yield* journalEffect(
            api.appendEntry(programId, toJournalEntry(index, call, outcome, completedAt))
          );
          if (kind === "executed") executedCalls++;
          else outcomeUnknownCalls++;
          landed.set(index, outcome.record);
        })
      );

    const durableHost = yield* memoizeRiskEffect(host, plan);

    const hooks: ProgramCallHooks<DurableProgramRefusal> = {
      replay: (index, call) =>
        Effect.gen(function* () {
          const entry = entries.get(index);
          if (entry !== undefined) {
            if (!entryMatchesCall(entry, call, index)) {
              return yield* diverged(index, "journaled entry does not match the plan call");
            }
            if (host.replayed !== undefined) {
              yield* host
                .replayed(
                  { index, tool: call.tool, operationId: entry.operationId, ok: entry.result.ok },
                  { programId }
                )
                .pipe(
                  Effect.mapError(
                    (e) =>
                      new DurableProgramRefusal({
                        programId,
                        code: "replay_label_failed",
                        message: `replaying call ${index}: ${e.message}`,
                        fixHint:
                          "Journaled results are withheld until the host can label them; resume again.",
                      })
                  )
                );
            }
            yield* auditResult({
              toolName: call.tool,
              operationId: entry.operationId,
              ok: entry.result.ok,
              status: entry.result.status,
              index,
              replayed: true,
            });
            replayedCalls++;
            const outcome = replayedOutcome(programId, call, index, entry);
            landed.set(index, outcome.record);
            return Option.some(outcome);
          }
          if (replayOnly) {
            return yield* diverged(index, "completed journal has no entry for this call");
          }
          const intent = intents.get(index);
          if (intent !== undefined) {
            if (
              call.tool !== "execute" ||
              intent.callId !== callIdFor(call, index) ||
              intent.operationId !== call.operationId
            ) {
              return yield* diverged(index, "journaled intent does not match the plan call");
            }
            const outcome = outcomeUnknown(programId, call, index, intent);
            yield* land(index, call, outcome, "outcome_unknown");
            yield* auditResult({
              toolName: "execute",
              operationId: call.operationId,
              ok: false,
              status: "outcome_unknown",
              index,
            });
            return Option.some(outcome);
          }
          if (call.tool === "sleep") {
            // Claim-path §2: journal wake deadline before waiting; resume re-arms
            // remaining delay. Completed sleep lands here so runOne does not re-sleep.
            const wakeKey = nondetSleepWakeAtKey(index);
            const journaledWake = journal.nondet.find((n) => n.key === wakeKey)?.value;
            let wakeAt =
              typeof journaledWake === "string" && Number.isFinite(Date.parse(journaledWake))
                ? journaledWake
                : undefined;
            if (wakeAt === undefined) {
              const now = yield* nowIsoEffect;
              wakeAt = new Date(Date.parse(now) + call.durationMs).toISOString();
              yield* journalEffect(api.appendNondet(programId, { key: wakeKey, value: wakeAt }));
            }
            const remainingMs = Math.max(0, Date.parse(wakeAt) - Date.now());
            yield* Effect.sleep(Duration.millis(remainingMs));
            const outcome = sleepOutcome(programId, call, index, wakeAt);
            yield* land(index, call, outcome, "executed");
            yield* auditResult({
              toolName: "sleep",
              ok: true,
              status: "slept",
              index,
              wakeAt,
            });
            if (crashAfter !== undefined && crashAfter > 0 && executedCalls >= crashAfter) {
              return yield* Effect.die(
                new ProgramCrashSimulated({ programId, afterCalls: executedCalls })
              );
            }
            return Option.some(outcome);
          }
          if (call.tool === "model_call") {
            // Claim-path §2: journal request digest before the host call; land
            // the response as an entry. Resume replays the entry (no re-request).
            // Interrupted mid-call with no entry falls through to runOne → one
            // re-request (explicit recovery rule).
            const digestKey = nondetModelCallRequestDigestKey(index);
            const expectedDigest = canonicalizeForHash(journaledArgs(call));
            const journaledDigest = journal.nondet.find((n) => n.key === digestKey)?.value;
            if (journaledDigest === undefined) {
              yield* journalEffect(
                api.appendNondet(programId, { key: digestKey, value: expectedDigest })
              );
            } else if (journaledDigest !== expectedDigest) {
              return yield* diverged(
                index,
                "journaled model_call requestDigest does not match the plan call"
              );
            }
            if (durableHost.modelCall === undefined) {
              return yield* Effect.fail(
                new DurableProgramRefusal({
                  programId,
                  code: "invalid_plan",
                  message: `model_call requires host.modelCall`,
                  fixHint: "Wire ProgramHost.modelCall to the inference gateway.",
                })
              );
            }
            return Option.none();
          }
          if (call.tool === "await_approval") {
            // Claim-path §2: observe-only wait on a parked mandate. Journal the
            // executionId; park while pending; land once the mandate settles.
            // Never consumes — Review / resume / submit_program_proposals do that.
            const waitKey = nondetAwaitApprovalKey(index);
            const journaledId = journal.nondet.find((n) => n.key === waitKey)?.value;
            if (journaledId === undefined) {
              yield* journalEffect(
                api.appendNondet(programId, { key: waitKey, value: call.executionId })
              );
            } else if (journaledId !== call.executionId) {
              return yield* diverged(
                index,
                "journaled await_approval executionId does not match the plan call"
              );
            }
            if (durableHost.pendingStatus === undefined) {
              return yield* Effect.fail(
                new DurableProgramRefusal({
                  programId,
                  code: "invalid_plan",
                  message: `await_approval requires host.pendingStatus`,
                  fixHint: "Wire pendingStatus to the mandate store (observe-only).",
                })
              );
            }
            const status = yield* durableHost.pendingStatus(call.executionId).pipe(
              Effect.mapError(
                (e) =>
                  new DurableProgramRefusal({
                    programId,
                    code: "journal_unavailable",
                    message: `await_approval status lookup failed: ${e.message}`,
                    fixHint: "Fix mandate store access and resume the program.",
                  })
              )
            );
            if (status === "pending") {
              return yield* Effect.fail(
                new DurableProgramRefusal({
                  programId,
                  code: "awaiting_approval",
                  message: `program ${programId} waiting on pending execution ${call.executionId}`,
                  fixHint:
                    "Approve or decline the mandate in Review, then resume with execute_program { programId }.",
                })
              );
            }
            const terminalOk = status === "approved" || status === "completed";
            const callStatus = status === null ? "mandate_missing" : status;
            const outcome = awaitApprovalOutcome(
              programId,
              call,
              index,
              callStatus,
              terminalOk,
              terminalOk
                ? undefined
                : status === null
                  ? `pending execution ${call.executionId} not found`
                  : `mandate ${status}`
            );
            yield* land(index, call, outcome, "executed");
            yield* auditResult({
              toolName: "await_approval",
              ok: terminalOk,
              status: callStatus,
              index,
              executionId: call.executionId,
            });
            if (crashAfter !== undefined && crashAfter > 0 && executedCalls >= crashAfter) {
              return yield* Effect.die(
                new ProgramCrashSimulated({ programId, afterCalls: executedCalls })
              );
            }
            return Option.some(outcome);
          }
          if (call.tool === "execute" && (yield* mayRunAsWriteEffect(call, durableHost))) {
            const intentAt = yield* nowIsoEffect;
            yield* journalEffect(
              api.appendIntent(programId, {
                index,
                callId: callIdFor(call, index),
                operationId: call.operationId,
                startedAt: intentAt,
              })
            );
          }
          return Option.none();
        }),
      completed: (index, call, outcome) =>
        Effect.gen(function* () {
          yield* land(index, call, outcome, "executed");
          if (crashAfter !== undefined && crashAfter > 0 && executedCalls >= crashAfter) {
            return yield* Effect.die(
              new ProgramCrashSimulated({ programId, afterCalls: executedCalls })
            );
          }
        }),
    };

    const run = runProgramPlanEffect(
      {
        programId,
        plan,
        timeoutMs: yield* resolveProgramTimeoutMsEffect(input.timeoutMs, ctx.caps),
        maxOutputBytes: ctx.caps.maxOutputBytes,
        sessionId: input.sessionId,
        orgId: input.orgId,
        actor: input.actor,
        startedAtMs: ctx.startedAtMs,
        honesty: DURABLE_PROGRAM_HONESTY,
        auditMetadata: { durable: true, resumed: ctx.resumed, journal: api.backend },
        hooks,
        env: ctx.env,
      },
      durableHost
    );

    const outcome = yield* (
      replayOnly
        ? run
        : Effect.onInterrupt(run, () =>
            api.markStatus(programId, "parked").pipe(Effect.catch(() => Effect.void))
          )
    ).pipe(Effect.result);

    if (Result.isFailure(outcome)) {
      const refusal: DurableProgramRefusal =
        outcome.failure instanceof DurableProgramRefusal
          ? outcome.failure
          : new DurableProgramRefusal({
              programId,
              code: "worm_append_failed",
              message:
                outcome.failure instanceof Error
                  ? outcome.failure.message
                  : String(outcome.failure),
              fixHint:
                "Process WORM append failed (CLAWQL_TIER=regulated or CLAWQL_WORM_REQUIRED=1). Fix the trail and resume.",
            });
      if (refusal.code === "journal_divergence") {
        yield* api
          .markStatus(programId, "failed", { error: refusal.message })
          .pipe(Effect.catch(() => Effect.void));
      }
      if (refusal.code === "awaiting_approval") {
        yield* api.markStatus(programId, "parked").pipe(Effect.catch(() => Effect.void));
        const parkedProgress = progress("parked");
        return {
          ok: false,
          programId,
          result: null,
          calls: parkedProgress.calls,
          diagnostics: {
            interpreter: "plan-runner-v0" as const,
            honesty: DURABLE_PROGRAM_HONESTY,
            programId,
            callCount: parkedProgress.callCount,
            elapsedMs: Date.now() - ctx.startedAtMs,
            mode: parkedProgress.mode,
            code: "awaiting_approval",
            error: refusal.message,
            fixHint: refusal.fixHint ?? PARKED_HINT,
            durable: parkedProgress.durable,
          },
        };
      }
      const status = refusal.code === "journal_divergence" ? "failed" : journal.status;
      return refusalResult(refusal, Date.now() - ctx.startedAtMs, progress(status));
    }

    const result = outcome.success;
    const parked = result.diagnostics.timedOut === true;
    const status: ProgramJournalStatus = parked ? "parked" : "completed";
    if (!replayOnly) {
      const marked = yield* api.markStatus(programId, status).pipe(Effect.result);
      if (Result.isFailure(marked)) {
        return refusalResult(
          journalRefusal(marked.failure),
          Date.now() - ctx.startedAtMs,
          progress(journal.status)
        );
      }
    }
    const done = progress(status);
    return parked
      ? {
          ...result,
          calls: done.calls,
          diagnostics: { ...result.diagnostics, fixHint: PARKED_HINT, durable: done.durable },
        }
      : { ...result, diagnostics: { ...result.diagnostics, durable: done.durable } };
  });
}

/**
 * Start or resume a durable program on the {@link ProgramJournalService} in context.
 *
 * With `source` and no journal for `programId`, a journal is created and the plan
 * runs. With a journal, the program resumes: `source`, when given, must match the
 * journaled one, and the caller must present the session key that created it
 * (another caller gets `program_not_found`). A completed program replays its result
 * without calling the host or writing the journal. Refusals return `ok: false` with
 * `diagnostics.code`.
 */
export function runDurableProgramEffect(
  input: DurableProgramInput,
  host: ProgramHost,
  env: NodeJS.ProcessEnv = process.env,
  options: DurableProgramRunOptions = {}
): Effect.Effect<ExecuteProgramResult, never, ProgramJournalService> {
  return Effect.gen(function* () {
    const startedAtMs = Date.now();
    const elapsed = () => Date.now() - startedAtMs;
    return yield* Effect.gen(function* () {
      const api = yield* ProgramJournalService;
      const caps = yield* resolveProgramCapsEffect(env);
      const owner = yield* Effect.sync(() => resolveSessionLabelKey(input.sessionId, env));

      if (input.source === undefined && input.programId === undefined) {
        return yield* new DurableProgramRefusal({
          programId: "",
          code: "program_source_required",
          message: "source is required to start a program",
          fixHint: "Pass a JSON plan as source, or the programId of a program to resume.",
        });
      }
      const programId =
        input.programId === undefined
          ? yield* newProgramIdEffect()
          : yield* Effect.mapError(validateProgramIdEffect(input.programId), journalRefusal);

      let started: { readonly plan: ProgramPlan; readonly sourceHash: string } | undefined;
      if (input.source !== undefined) {
        const prepared = yield* prepareProgramPlanEffect(input.source, caps);
        if (!prepared.ok) {
          return yield* new DurableProgramRefusal({
            programId,
            code: "invalid_plan",
            message: prepared.error,
            fixHint: prepared.fixHint,
            mode: prepared.mode,
          });
        }
        started = { plan: prepared.plan, sourceHash: yield* hashProgramSourceEffect(input.source) };
      }

      const attempt = (journal: ProgramJournal, resumed: boolean) =>
        runAttemptEffect({
          api,
          journal,
          resumed,
          host,
          env,
          caps,
          input,
          options,
          startedAtMs,
        });

      const notFound = new DurableProgramRefusal({
        programId,
        code: "program_not_found",
        message: `no durable program ${programId} for this session`,
        fixHint: "Pass source to start a program under this id.",
      });

      return yield* api.withLease(
        programId,
        Effect.gen(function* () {
          const existing = yield* journalEffect(api.load(programId));
          if (existing === null) {
            if (started === undefined) return yield* notFound;
            const created = yield* journalEffect(api.create({ programId, owner, ...started }));
            return yield* attempt(created, false);
          }
          if (existing.owner !== owner) return yield* notFound;
          if (started !== undefined && started.sourceHash !== existing.sourceHash) {
            return yield* new DurableProgramRefusal({
              programId,
              code: "program_source_mismatch",
              message: `source does not match the journaled source of ${programId}`,
              fixHint: "Resume with the original source (or omit source), or use a new programId.",
            });
          }
          if (existing.status === "failed") {
            return yield* new DurableProgramRefusal({
              programId,
              code: "program_failed",
              message: existing.lastError ?? `program ${programId} failed`,
              fixHint: "A failed program cannot resume; start a new program.",
            });
          }
          const capped = yield* checkProgramPlanCapsEffect(existing.plan, caps);
          if (!capped.ok) {
            return yield* new DurableProgramRefusal({
              programId,
              code: "invalid_plan",
              message: capped.error,
              fixHint: capped.fixHint,
              mode: capped.mode,
            });
          }
          return yield* attempt(existing, true);
        })
      );
    }).pipe(
      Effect.mapError((e) => (e instanceof DurableProgramRefusal ? e : journalRefusal(e))),
      Effect.catch((refusal) => Effect.sync(() => refusalResult(refusal, elapsed())))
    );
  });
}

/** Resume a parked or crashed program from its journal; the plan comes from the journal. */
export function resumeProgramEffect(
  programId: string,
  host: ProgramHost,
  env: NodeJS.ProcessEnv = process.env,
  options: ResumeProgramOptions = {}
): Effect.Effect<ExecuteProgramResult, never, ProgramJournalService> {
  const { sessionId, timeoutMs, ...runOptions } = options;
  return runDurableProgramEffect({ programId, sessionId, timeoutMs }, host, env, runOptions);
}

/** {@link runDurableProgramEffect} on the journal `env` configures (MCP host boundary). */
export function executeDurableProgramEffect(
  input: DurableProgramInput,
  host: ProgramHost,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<ExecuteProgramResult> {
  return Effect.gen(function* () {
    const startedAtMs = Date.now();
    return yield* runDurableProgramEffect(input, host, env).pipe(
      Effect.provide(programJournalLayer(env)),
      Effect.catch((e) =>
        Effect.sync(() => refusalResult(journalRefusal(e), Date.now() - startedAtMs))
      )
    );
  });
}

export class DurableProgramRunnerService extends Context.Service<
  DurableProgramRunnerService,
  {
    readonly run: (
      input: DurableProgramInput,
      host: ProgramHost,
      env?: NodeJS.ProcessEnv,
      options?: DurableProgramRunOptions
    ) => Effect.Effect<ExecuteProgramResult>;
    readonly resume: (
      programId: string,
      host: ProgramHost,
      env?: NodeJS.ProcessEnv,
      options?: ResumeProgramOptions
    ) => Effect.Effect<ExecuteProgramResult>;
  }
>()("clawql/DurableProgramRunnerService") {}

/** Durable runner over the {@link ProgramJournalService} it is built with. */
export const DurableProgramRunnerLive: Layer.Layer<
  DurableProgramRunnerService,
  never,
  ProgramJournalService
> = Layer.effect(
  DurableProgramRunnerService,
  Effect.gen(function* () {
    const journal = yield* ProgramJournalService;
    return DurableProgramRunnerService.of({
      run: (input, host, env, options) =>
        Effect.provideService(
          runDurableProgramEffect(input, host, env, options),
          ProgramJournalService,
          journal
        ),
      resume: (programId, host, env, options) =>
        Effect.provideService(
          resumeProgramEffect(programId, host, env, options),
          ProgramJournalService,
          journal
        ),
    });
  })
);
