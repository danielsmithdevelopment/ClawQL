/**
 * Read-only program runner (ADR 0015 v0) — host-callback JSON plan executor.
 *
 * Governing rule: a program may never see or do more than individual
 * search/execute calls. Writes (risk policy mandate/block) are rejected as calls;
 * a plan proposes them instead (`proposals`), and the gateway runs them later
 * through normal execute (see program-proposals.ts / program-submit.ts).
 */

import { randomBytes } from "node:crypto";
import { appendProcessWormGatedEffect } from "../audit/worm-append-gated.js";
import { Context, Duration, Effect, Layer, Option, Result } from "effect";
import { resolveSessionLabelKey } from "../ifc/session-label-store.js";
import type { PendingExecutionStatus } from "../pending/pending-execution-types.js";
import type { ExecuteInputDecoded, SearchInputDecoded } from "../schema/search-execute-schema.js";
import type { OperationRisk, OperationRiskPolicy } from "../risk/operation-risk-types.js";
import {
  resolveProgramCapsEffect,
  resolveProgramTimeoutMsEffect,
  type ProgramCaps,
} from "./program-caps.js";
import { programIfcHostEffect, type ProgramOperationInfo } from "./program-ifc.js";
import type { ProgramJournalBackend, ProgramJournalStatus } from "./program-journal.js";
import {
  parseProgramPlanEffect,
  type ProgramPlan,
  type ProgramPlanCall,
  type ProgramPlanMode,
  type ProgramPlanProposal,
} from "./program-plan.js";
import {
  currentProgramProposalStoreEffect,
  programProposalRecordTtlMsEffect,
  type ProgramProposalRecord,
} from "./program-proposal-store.js";
import { resolveProgramProposalsEffect, type ResolvedProposal } from "./program-proposals.js";

export type ProgramHostExecuteResult = {
  readonly content: readonly { readonly type: "text"; readonly text: string }[];
};

export type ProgramHostSearchResult = {
  readonly formattedText: string;
};

/** A plan call served from the durable journal instead of the host. */
export type ProgramReplayedCall = {
  readonly index: number;
  readonly tool: "execute" | "search" | "sleep" | "await_approval" | "model_call";
  readonly operationId?: string;
  readonly ok: boolean;
};

export type ProgramHostModelCallInput = {
  readonly prompt: string;
  readonly model?: string;
};

export type ProgramHostModelCallResult = {
  readonly text: string;
  readonly model?: string;
};

/**
 * Host-injected callbacks — production wires these to the same ExecuteService /
 * SearchService paths as the MCP tools (gate, IFC, audit).
 */
export type ProgramHost = {
  readonly execute: (
    input: ExecuteInputDecoded,
    ctx: { readonly programId: string }
  ) => Effect.Effect<ProgramHostExecuteResult, Error>;
  readonly search: (
    input: SearchInputDecoded,
    ctx: { readonly programId: string }
  ) => Effect.Effect<ProgramHostSearchResult, Error>;
  /**
   * Resolve operation risk before calling execute. Return `null` when the
   * operationId is unknown (runner fails closed).
   */
  readonly resolveRisk: (operationId: string) => Effect.Effect<
    {
      readonly found: boolean;
      readonly policy?: OperationRiskPolicy;
      readonly risk?: OperationRisk;
      /**
       * Lets session IFC tell reads from writes and label them. Without it a call
       * counts as both an unknown-source read and a write (fail closed).
       */
      readonly operation?: ProgramOperationInfo;
    },
    Error
  >;
  /**
   * Bookkeeping for a replayed call, e.g. re-accumulating session IFC read labels
   * that died with a crashed process. A failure fails the attempt rather than
   * handing back data the session has not been labeled for.
   */
  readonly replayed?: (
    call: ProgramReplayedCall,
    ctx: { readonly programId: string }
  ) => Effect.Effect<void, Error>;
  /**
   * Observe-only mandate status for plan `await_approval` (never consumes).
   * Return `null` when the execution id is unknown.
   */
  readonly pendingStatus?: (
    executionId: string
  ) => Effect.Effect<PendingExecutionStatus | null, Error>;
  /**
   * Host model/LLM call for plan `model_call`. Durable runner journals the
   * response and replays it on resume; crash mid-call with no entry re-requests.
   */
  readonly modelCall?: (
    input: ProgramHostModelCallInput,
    ctx: { readonly programId: string }
  ) => Effect.Effect<ProgramHostModelCallResult, Error>;
};

export type ExecuteProgramInput = {
  readonly source: string;
  readonly timeoutMs?: number;
  readonly sessionId?: string;
  /** Read from the request when the program started. */
  readonly orgId?: string;
  /** The person on that same request, read before the first wait. */
  readonly actor?: string;
};

export type ProgramCallRecord = {
  readonly index: number;
  readonly id?: string;
  readonly tool: "execute" | "search" | "sleep" | "await_approval" | "model_call";
  readonly operationId?: string;
  readonly query?: string;
  readonly ok: boolean;
  readonly programId: string;
  readonly error?: string;
  readonly status?: string;
  readonly resultPreview?: string;
  /** Served from the durable journal; the host was not called again. */
  readonly replayed?: boolean;
};

export type DurableProgramDiagnostics = {
  readonly backend: ProgramJournalBackend;
  readonly status: ProgramJournalStatus;
  readonly resumed: boolean;
  readonly replayedCalls: number;
  readonly executedCalls: number;
  /** Writes in flight when an earlier attempt stopped — reported, never re-run. */
  readonly outcomeUnknownCalls: number;
  readonly journaledCalls: number;
  /** Wall clock of the first attempt (a journaled nondeterministic value). */
  readonly startedAt?: string;
};

export type ExecuteProgramDiagnostics = {
  readonly interpreter: "plan-runner-v0";
  readonly honesty: string;
  readonly programId: string;
  readonly mode?: "parallel" | "sequential";
  readonly callCount: number;
  readonly elapsedMs: number;
  readonly timedOut?: boolean;
  readonly truncated?: boolean;
  readonly fixHint?: string;
  readonly error?: string;
  /** Machine-readable refusal code (durable runner), e.g. `program_not_found`. */
  readonly code?: string;
  readonly durable?: DurableProgramDiagnostics;
  readonly proposalCount?: number;
  /** How returned proposals get run (they never run inside the program). */
  readonly nextStep?: string;
};

export type ExecuteProgramResult = {
  readonly ok: boolean;
  readonly programId: string;
  readonly result: unknown;
  readonly calls: readonly ProgramCallRecord[];
  readonly diagnostics: ExecuteProgramDiagnostics;
};

/**
 * Durability hooks for {@link runProgramPlanEffect}: `replay` may serve a call
 * from a journal (the host is not called); `completed` persists a host-served
 * call before the program moves on.
 */
export type ProgramCallHooks<E> = {
  readonly replay: (
    index: number,
    call: ProgramPlanCall
  ) => Effect.Effect<Option.Option<ProgramCallOutcome>, E>;
  readonly completed: (
    index: number,
    call: ProgramPlanCall,
    outcome: ProgramCallOutcome
  ) => Effect.Effect<void, E>;
};

export type ProgramPlanRunInput<E> = {
  readonly programId: string;
  readonly plan: ProgramPlan;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly sessionId?: string;
  /** The company of the request that started or resumed the program, read when it did. */
  readonly orgId?: string;
  /** The person on that same request, read before the first wait. */
  readonly actor?: string;
  /** Start of the attempt for `elapsedMs` (defaults to when the plan starts running). */
  readonly startedAtMs?: number;
  /** Replaces the v0 honesty line in diagnostics. */
  readonly honesty?: string;
  /** Extra metadata on the program-level WORM events. */
  readonly auditMetadata?: Readonly<Record<string, unknown>>;
  readonly hooks?: ProgramCallHooks<E>;
  /** Session IFC flags (`CLAWQL_ENABLE_SESSION_IFC`, allow-list); defaults to `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
};

export type PreparedProgramPlan =
  | { readonly ok: true; readonly plan: ProgramPlan }
  | {
      readonly ok: false;
      readonly error: string;
      readonly fixHint?: string;
      readonly mode?: ProgramPlanMode;
    };

const HONESTY =
  "v0 plan runner; OpenCode vendor is next. source must be a JSON plan of parallel/sequential read executes — not free-form JS.";

const WRITE_REJECT_HINT =
  'Programs never perform writes. Move this call to plan.proposals ({ "id": "W1", "operationId": "...", "args": {} }) and submit them afterwards, or use plain execute (with mandate/resume).';

const PROPOSALS_NEXT_STEP =
  "Programs never run writes. Submit with submit_program_proposals { programId } (or run each ready proposal with execute); every proposal goes through gate, risk, session IFC, and mandate like a plain execute.";

export function newProgramIdEffect(): Effect.Effect<string> {
  return Effect.sync(() => `prog_${randomBytes(12).toString("hex")}`);
}

function previewText(text: string, max = 400): string {
  if (text.length <= max) return text;
  return text.slice(0, max) + "…";
}

function looksOkJson(text: string): { ok: boolean; status?: string; error?: string } {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object") {
      const o = parsed as Record<string, unknown>;
      if (o.ok === false) {
        return {
          ok: false,
          status: typeof o.status === "string" ? o.status : undefined,
          error:
            typeof o.error === "string"
              ? o.error
              : typeof o.reason === "string"
                ? o.reason
                : undefined,
        };
      }
      if (
        o.status === "mandate_required" ||
        o.status === "blocked" ||
        o.status === "pending_approval"
      ) {
        return {
          ok: false,
          status: String(o.status),
          error: typeof o.reason === "string" ? o.reason : undefined,
        };
      }
      if ("error" in o && o.error) {
        return { ok: false, error: String(o.error) };
      }
    }
  } catch {
    /* non-JSON treated as ok */
  }
  return { ok: true };
}

/** Fail closed: only explicit `allow` may run inside a program. */
function isReadAllowPolicy(policy: OperationRiskPolicy | undefined): boolean {
  return policy === "allow";
}

function utf8ByteLength(s: string): number {
  return Buffer.byteLength(s, "utf8");
}

function truncateResult(
  result: unknown,
  maxBytes: number
): { result: unknown; truncated: boolean } {
  const json = JSON.stringify(result);
  if (utf8ByteLength(json) <= maxBytes) return { result, truncated: false };
  return {
    result: {
      truncated: true,
      byteCount: utf8ByteLength(json),
      limit: maxBytes,
      preview: json.slice(0, Math.min(json.length, 2048)) + "…[TRUNCATED]",
    },
    truncated: true,
  };
}

/** One plan call as the program observed it. */
export type ProgramCallOutcome = {
  readonly record: ProgramCallRecord;
  readonly value: unknown;
};

function failResult(
  programId: string,
  calls: readonly ProgramCallRecord[],
  diagnostics: Omit<ExecuteProgramDiagnostics, "interpreter" | "honesty" | "programId"> & {
    readonly fixHint?: string;
    readonly error?: string;
    readonly honesty?: string;
  }
): ExecuteProgramResult {
  return {
    ok: false,
    programId,
    result: null,
    calls,
    diagnostics: {
      interpreter: "plan-runner-v0",
      honesty: HONESTY,
      programId,
      ...diagnostics,
    },
  };
}

function planProposals(plan: ProgramPlan): readonly ProgramPlanProposal[] {
  return plan.proposals ?? [];
}

/** Reject plans that exceed the tool-call or proposal cap (checked again when a journal resumes). */
export function checkProgramPlanCapsEffect(
  plan: ProgramPlan,
  caps: ProgramCaps
): Effect.Effect<PreparedProgramPlan> {
  return Effect.sync(() => {
    if (plan.calls.length > caps.maxToolCalls) {
      return {
        ok: false as const,
        mode: plan.mode,
        error: `plan exceeds max tool calls (${plan.calls.length} > ${caps.maxToolCalls})`,
        fixHint: "Split into multiple programs or raise CLAWQL_PROGRAM_MAX_TOOL_CALLS.",
      };
    }
    const proposals = planProposals(plan).length;
    if (proposals > caps.maxProposals) {
      return {
        ok: false as const,
        mode: plan.mode,
        error: `plan exceeds max proposals (${proposals} > ${caps.maxProposals})`,
        fixHint: "Split into multiple programs or raise CLAWQL_PROGRAM_MAX_PROPOSALS.",
      };
    }
    return { ok: true as const, plan };
  });
}

/** Validate `source` against caps and decode the v0 JSON plan. */
export function prepareProgramPlanEffect(
  source: string,
  caps: ProgramCaps
): Effect.Effect<PreparedProgramPlan> {
  return Effect.gen(function* () {
    if (source.length > caps.maxSourceLength) {
      return {
        ok: false as const,
        error: `source exceeds max length (${source.length} > ${caps.maxSourceLength})`,
        fixHint: `Shrink the JSON plan or raise CLAWQL_PROGRAM_MAX_SOURCE_LENGTH (hard cap still applies).`,
      };
    }

    const planOrErr = yield* parseProgramPlanEffect(source);
    if ("ok" in planOrErr && planOrErr.ok === false) {
      return { ok: false as const, error: planOrErr.error, fixHint: planOrErr.fixHint };
    }
    const plan = planOrErr as Exclude<typeof planOrErr, { ok: false }>;

    if (plan.calls.length === 0 && planProposals(plan).length === 0) {
      return {
        ok: false as const,
        mode: plan.mode,
        error: "plan.calls is empty",
        fixHint: "Add at least one read execute or search call, or a proposal.",
      };
    }
    return yield* checkProgramPlanCapsEffect(plan, caps);
  });
}

export function runProgramEffect(
  input: ExecuteProgramInput,
  host: ProgramHost,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<ExecuteProgramResult, Error> {
  return Effect.gen(function* () {
    const started = Date.now();
    const programId = yield* newProgramIdEffect();
    const caps = yield* resolveProgramCapsEffect(env);
    const source = typeof input.source === "string" ? input.source : "";

    const prepared = yield* prepareProgramPlanEffect(source, caps);
    if (!prepared.ok) {
      return failResult(programId, [], {
        callCount: 0,
        elapsedMs: Date.now() - started,
        mode: prepared.mode,
        error: prepared.error,
        fixHint: prepared.fixHint,
      });
    }

    return yield* runProgramPlanEffect(
      {
        programId,
        plan: prepared.plan,
        timeoutMs: yield* resolveProgramTimeoutMsEffect(input.timeoutMs, caps),
        maxOutputBytes: caps.maxOutputBytes,
        sessionId: input.sessionId,
        orgId: input.orgId,
        actor: input.actor,
        startedAtMs: started,
        env,
      },
      host
    );
  });
}

/**
 * Run a validated plan under `programId`: per-call gate + host path, timeout,
 * output cap. With `hooks`, calls may be replayed from and journaled to a
 * durable store (see durable-runner.ts).
 */
export function runProgramPlanEffect<E = never>(
  input: ProgramPlanRunInput<E>,
  host: ProgramHost
): Effect.Effect<ExecuteProgramResult, E | Error> {
  return Effect.gen(function* () {
    const started = input.startedAtMs ?? Date.now();
    const { programId, plan, timeoutMs, maxOutputBytes, hooks } = input;
    const honesty = input.honesty ?? HONESTY;
    const env = input.env ?? process.env;

    const auditProgram = (
      entry: Parameters<typeof appendProcessWormGatedEffect>[0]
    ): ReturnType<typeof appendProcessWormGatedEffect> =>
      appendProcessWormGatedEffect({
        ...entry,
        metadata: {
          ...entry.metadata,
          ...(input.orgId ? { orgId: input.orgId } : {}),
          ...(input.actor ? { actor: input.actor } : {}),
        },
      });

    yield* auditProgram({
      type: "TOOL_CALL_ATTEMPT",
      timestamp: new Date().toISOString(),
      sessionId: input.sessionId ?? "",
      metadata: {
        source: "execute_program",
        programId,
        mode: plan.mode,
        callCount: plan.calls.length,
        interpreter: "plan-runner-v0",
        ...input.auditMetadata,
      },
    });

    const gatedHost = yield* programIfcHostEffect(plan, host, env);

    const runOne = (
      call: ProgramPlanCall,
      index: number
    ): Effect.Effect<ProgramCallOutcome, Error> =>
      Effect.gen(function* () {
        if (call.tool === "sleep") {
          yield* auditProgram({
            type: "TOOL_CALL_ATTEMPT",
            timestamp: new Date().toISOString(),
            sessionId: input.sessionId ?? "",
            metadata: {
              source: "execute_program",
              programId,
              toolName: "sleep",
              durationMs: call.durationMs,
              index,
            },
          });
          yield* Effect.sleep(Duration.millis(call.durationMs));
          const value = { ok: true as const, sleptMs: call.durationMs };
          const record: ProgramCallRecord = {
            index,
            id: call.id,
            tool: "sleep",
            ok: true,
            programId,
            status: "slept",
            resultPreview: previewText(JSON.stringify(value)),
          };
          yield* auditProgram({
            type: "TOOL_CALL_RESULT",
            timestamp: new Date().toISOString(),
            sessionId: input.sessionId ?? "",
            metadata: {
              source: "execute_program",
              programId,
              toolName: "sleep",
              ok: true,
              status: "slept",
              index,
            },
          });
          return { record, value };
        }

        if (call.tool === "await_approval") {
          yield* auditProgram({
            type: "TOOL_CALL_ATTEMPT",
            timestamp: new Date().toISOString(),
            sessionId: input.sessionId ?? "",
            metadata: {
              source: "execute_program",
              programId,
              toolName: "await_approval",
              executionId: call.executionId,
              index,
            },
          });
          if (gatedHost.pendingStatus === undefined) {
            const record: ProgramCallRecord = {
              index,
              id: call.id,
              tool: "await_approval",
              ok: false,
              programId,
              status: "await_approval_unavailable",
              error: "host does not expose pendingStatus for await_approval",
            };
            return {
              record,
              value: {
                ok: false,
                status: record.status,
                executionId: call.executionId,
                error: record.error,
              },
            };
          }
          const status = yield* gatedHost
            .pendingStatus(call.executionId)
            .pipe(Effect.catch(() => Effect.succeed(null as PendingExecutionStatus | null)));
          const terminalOk = status === "approved" || status === "completed";
          const terminalFail =
            status === "declined" ||
            status === "expired" ||
            status === "failed" ||
            status === "outcome_unknown" ||
            status === null;
          const waiting = status === "pending";
          const ok = terminalOk;
          const callStatus = waiting
            ? "awaiting_approval"
            : terminalOk
              ? status
              : status === null
                ? "mandate_missing"
                : status;
          const value = {
            ok,
            status: callStatus,
            executionId: call.executionId,
            pendingStatus: status,
          };
          const record: ProgramCallRecord = {
            index,
            id: call.id,
            tool: "await_approval",
            ok,
            programId,
            status: callStatus,
            ...(terminalFail && !waiting
              ? {
                  error:
                    status === null
                      ? `pending execution ${call.executionId} not found`
                      : `mandate ${status}`,
                }
              : {}),
            resultPreview: previewText(JSON.stringify(value)),
          };
          yield* auditProgram({
            type: "TOOL_CALL_RESULT",
            timestamp: new Date().toISOString(),
            sessionId: input.sessionId ?? "",
            metadata: {
              source: "execute_program",
              programId,
              toolName: "await_approval",
              ok,
              status: callStatus,
              index,
            },
          });
          return { record, value };
        }

        if (call.tool === "model_call") {
          yield* auditProgram({
            type: "TOOL_CALL_ATTEMPT",
            timestamp: new Date().toISOString(),
            sessionId: input.sessionId ?? "",
            metadata: {
              source: "execute_program",
              programId,
              toolName: "model_call",
              model: call.model,
              index,
            },
          });
          if (gatedHost.modelCall === undefined) {
            const record: ProgramCallRecord = {
              index,
              id: call.id,
              tool: "model_call",
              ok: false,
              programId,
              status: "model_call_unavailable",
              error: "host does not expose modelCall for model_call",
            };
            return {
              record,
              value: {
                ok: false,
                status: record.status,
                error: record.error,
              },
            };
          }
          const attempted = yield* gatedHost
            .modelCall(
              { prompt: call.prompt, ...(call.model !== undefined ? { model: call.model } : {}) },
              { programId }
            )
            .pipe(Effect.result);
          const err = Result.isFailure(attempted)
            ? attempted.failure instanceof Error
              ? attempted.failure.message
              : String(attempted.failure)
            : undefined;
          const out = Result.isSuccess(attempted) ? attempted.success : { text: "" };
          const ok = err === undefined;
          const value = {
            ok,
            text: out.text,
            ...(out.model !== undefined ? { model: out.model } : {}),
            ...(call.model !== undefined ? { requestedModel: call.model } : {}),
            ...(err !== undefined ? { error: err } : {}),
          };
          const record: ProgramCallRecord = {
            index,
            id: call.id,
            tool: "model_call",
            ok,
            programId,
            status: ok ? "modelled" : "model_call_failed",
            ...(err !== undefined ? { error: err } : {}),
            resultPreview: previewText(JSON.stringify(value)),
          };
          yield* auditProgram({
            type: "TOOL_CALL_RESULT",
            timestamp: new Date().toISOString(),
            sessionId: input.sessionId ?? "",
            metadata: {
              source: "execute_program",
              programId,
              toolName: "model_call",
              ok,
              status: record.status,
              index,
            },
          });
          return { record, value };
        }

        if (call.tool === "search") {
          yield* auditProgram({
            type: "TOOL_CALL_ATTEMPT",
            timestamp: new Date().toISOString(),
            sessionId: input.sessionId ?? "",
            metadata: {
              source: "execute_program",
              programId,
              toolName: "search",
              query: call.query,
              index,
            },
          });

          const out = yield* gatedHost
            .search({ query: call.query, limit: call.limit ?? 5 }, { programId })
            .pipe(
              Effect.catch((e) =>
                Effect.succeed({
                  formattedText: JSON.stringify({
                    ok: false,
                    error: e instanceof Error ? e.message : String(e),
                  }),
                })
              )
            );
          const look = looksOkJson(out.formattedText);
          const record: ProgramCallRecord = {
            index,
            id: call.id,
            tool: "search",
            query: call.query,
            ok: look.ok,
            programId,
            error: look.error,
            status: look.status,
            resultPreview: previewText(out.formattedText),
          };
          yield* auditProgram({
            type: "TOOL_CALL_RESULT",
            timestamp: new Date().toISOString(),
            sessionId: input.sessionId ?? "",
            metadata: {
              source: "execute_program",
              programId,
              toolName: "search",
              ok: look.ok,
              index,
            },
          });
          let value: unknown = out.formattedText;
          try {
            value = JSON.parse(out.formattedText);
          } catch {
            /* keep string */
          }
          return { record, value };
        }

        // execute — read-only gate before host path
        const riskInfo = yield* gatedHost
          .resolveRisk(call.operationId)
          .pipe(Effect.catch(() => Effect.succeed({ found: false as const })));
        if (!riskInfo.found) {
          const record: ProgramCallRecord = {
            index,
            id: call.id,
            tool: "execute",
            operationId: call.operationId,
            ok: false,
            programId,
            error: `Unknown operationId: ${call.operationId}`,
            status: "unknown_operation",
          };
          return {
            record,
            value: {
              ok: false,
              error: record.error,
              fixHint: "Call search first, or use plain execute for discovery errors.",
            },
          };
        }
        if (!isReadAllowPolicy(riskInfo.policy)) {
          const policyLabel = riskInfo.policy ?? "unknown";
          const record: ProgramCallRecord = {
            index,
            id: call.id,
            tool: "execute",
            operationId: call.operationId,
            ok: false,
            programId,
            error: `Write rejected in program mode (risk policy: ${policyLabel})`,
            status: "program_write_rejected",
          };
          yield* auditProgram({
            type: "TOOL_CALL_RESULT",
            timestamp: new Date().toISOString(),
            sessionId: input.sessionId ?? "",
            metadata: {
              source: "execute_program",
              programId,
              toolName: "execute",
              operationId: call.operationId,
              ok: false,
              status: "program_write_rejected",
              risk: riskInfo.risk,
              index,
            },
          });
          return {
            record,
            value: {
              ok: false,
              status: "program_write_rejected",
              operationId: call.operationId,
              risk: riskInfo.risk,
              reason: record.error,
              fixHint: WRITE_REJECT_HINT,
            },
          };
        }

        yield* auditProgram({
          type: "TOOL_CALL_ATTEMPT",
          timestamp: new Date().toISOString(),
          sessionId: input.sessionId ?? "",
          metadata: {
            source: "execute_program",
            programId,
            toolName: "execute",
            operationId: call.operationId,
            index,
          },
        });

        const out = yield* gatedHost
          .execute(
            {
              operationId: call.operationId,
              args: call.args ?? {},
              fields: call.fields,
              where: call.where,
            },
            { programId }
          )
          .pipe(
            Effect.catch((e) =>
              Effect.succeed({
                content: [
                  {
                    type: "text" as const,
                    text: JSON.stringify({
                      ok: false,
                      error: e instanceof Error ? e.message : String(e),
                    }),
                  },
                ],
              })
            )
          );
        const text = out.content[0]?.text ?? "";
        const look = looksOkJson(text);
        const record: ProgramCallRecord = {
          index,
          id: call.id,
          tool: "execute",
          operationId: call.operationId,
          ok: look.ok,
          programId,
          error: look.error,
          status: look.status,
          resultPreview: previewText(text),
        };
        yield* auditProgram({
          type: "TOOL_CALL_RESULT",
          timestamp: new Date().toISOString(),
          sessionId: input.sessionId ?? "",
          metadata: {
            source: "execute_program",
            programId,
            toolName: "execute",
            operationId: call.operationId,
            ok: look.ok,
            index,
          },
        });
        let value: unknown = text;
        try {
          value = JSON.parse(text);
        } catch {
          /* keep string */
        }
        return { record, value };
      });

    const step = (
      call: ProgramPlanCall,
      index: number
    ): Effect.Effect<ProgramCallOutcome, E | Error> =>
      hooks === undefined
        ? runOne(call, index)
        : Effect.gen(function* () {
            const replayed = yield* hooks.replay(index, call);
            if (Option.isSome(replayed)) return replayed.value;
            const outcome = yield* runOne(call, index);
            yield* hooks.completed(index, call, outcome);
            return outcome;
          });

    const body =
      plan.mode === "parallel"
        ? Effect.all(
            plan.calls.map((c, i) => step(c, i)),
            { concurrency: "unbounded" }
          )
        : Effect.gen(function* () {
            const acc: ProgramCallOutcome[] = [];
            for (let i = 0; i < plan.calls.length; i++) {
              acc.push(yield* step(plan.calls[i]!, i));
            }
            return acc;
          });

    const proposalPlan = planProposals(plan);
    const work = Effect.gen(function* () {
      const runOut = yield* body;
      if (proposalPlan.length === 0) return { runOut, resolved: undefined };
      const resolved = yield* resolveProgramProposalsEffect({
        proposals: proposalPlan,
        calls: runOut.map((r) => ({
          id: r.record.id ?? `call_${r.record.index}`,
          tool: r.record.tool,
          operationId: r.record.operationId,
          ok: r.record.ok,
          value: r.value,
        })),
        lookup: gatedHost.resolveRisk,
        sessionId: input.sessionId,
        env,
      });
      return { runOut, resolved };
    });

    const timed = yield* Effect.timeoutOption(work, Duration.millis(timeoutMs));
    const elapsedMs = Date.now() - started;
    if (Option.isNone(timed)) {
      return failResult(programId, [], {
        callCount: plan.calls.length,
        elapsedMs,
        mode: plan.mode,
        timedOut: true,
        error: `program timed out after ${timeoutMs}ms`,
        fixHint: "Raise timeoutMs (capped) or reduce fan-out / sequential depth.",
        honesty,
      });
    }
    const { runOut, resolved } = timed.value;

    const calls = runOut.map((r) => r.record);
    const callsOk = calls.every((c) => c.ok);
    const results = runOut.map((r) => ({
      id: r.record.id ?? `call_${r.record.index}`,
      tool: r.record.tool,
      operationId: r.record.operationId,
      ok: r.record.ok,
      value: r.value,
    }));
    const { result: readResult, truncated } = truncateResult(
      { mode: plan.mode, results },
      maxOutputBytes
    );

    const resolvedProposals = resolved?.proposals ?? [];
    if (
      resolvedProposals.length > 0 &&
      utf8ByteLength(JSON.stringify(resolvedProposals)) > maxOutputBytes
    ) {
      return failResult(programId, calls, {
        callCount: calls.length,
        elapsedMs,
        mode: plan.mode,
        proposalCount: resolvedProposals.length,
        error: `proposals exceed max output bytes (${maxOutputBytes})`,
        fixHint: "Propose fewer or smaller writes, or raise CLAWQL_PROGRAM_MAX_OUTPUT_BYTES.",
        honesty,
      });
    }
    const proposals =
      resolvedProposals.length === 0
        ? resolvedProposals
        : yield* recordProgramProposalsEffect({
            programId,
            sessionId: input.sessionId,
            env,
            programLabels: resolved?.programLabels ?? [],
            proposals: resolvedProposals,
          });
    const allOk = callsOk && proposals.every((p) => p.status !== "rejected");
    // Proposals stay outside the read-result truncation; their size is capped above.
    const result =
      proposals.length > 0 ? { ...(readResult as Record<string, unknown>), proposals } : readResult;

    yield* auditProgram({
      type: "TOOL_CALL_RESULT",
      timestamp: new Date().toISOString(),
      sessionId: input.sessionId ?? "",
      metadata: {
        source: "execute_program",
        programId,
        ok: allOk,
        callCount: calls.length,
        truncated,
        interpreter: "plan-runner-v0",
        ...(proposals.length > 0
          ? {
              proposalCount: proposals.length,
              proposals: proposals.map((p) => ({
                id: p.id,
                operationId: p.operationId,
                status: p.status,
                argsHash: p.argsHash,
              })),
            }
          : {}),
        ...input.auditMetadata,
      },
    });

    return {
      ok: allOk,
      programId,
      result,
      calls,
      diagnostics: {
        interpreter: "plan-runner-v0",
        honesty,
        programId,
        mode: plan.mode,
        callCount: calls.length,
        elapsedMs,
        truncated: truncated || undefined,
        ...(proposals.length > 0
          ? { proposalCount: proposals.length, nextStep: PROPOSALS_NEXT_STEP }
          : {}),
        error: allOk
          ? undefined
          : callsOk
            ? "one or more proposals were rejected"
            : "one or more program calls failed",
        fixHint: allOk
          ? undefined
          : callsOk
            ? "Inspect result.proposals[].error / fixHint; rejected proposals are never submitted."
            : "Inspect calls[].error / status; fall back to single search/execute as needed.",
      },
    };
  });
}

/**
 * Keep a program's proposals for submit_program_proposals. The first record for a
 * programId wins, so a resumed (durable) program never resets leaves already submitted.
 */
function recordProgramProposalsEffect(opts: {
  readonly programId: string;
  readonly sessionId?: string;
  readonly env: NodeJS.ProcessEnv;
  readonly programLabels: ProgramProposalRecord["programLabels"];
  readonly proposals: readonly ResolvedProposal[];
}): Effect.Effect<readonly ResolvedProposal[]> {
  return Effect.gen(function* () {
    const store = yield* currentProgramProposalStoreEffect;
    const owner = resolveSessionLabelKey(opts.sessionId, opts.env);
    const now = Date.now();
    const ttlMs = yield* programProposalRecordTtlMsEffect(opts.env);
    const stored = yield* store.withProgramLock(
      owner,
      opts.programId,
      store.putIfAbsent({
        programId: opts.programId,
        owner,
        createdAtMs: now,
        expiresAtMs: now + ttlMs,
        programLabels: opts.programLabels,
        proposals: opts.proposals,
        leaves: {},
      })
    );
    return stored.proposals;
  });
}

export class ProgramRunnerService extends Context.Service<
  ProgramRunnerService,
  {
    readonly run: (
      input: ExecuteProgramInput,
      host: ProgramHost,
      env?: NodeJS.ProcessEnv
    ) => Effect.Effect<ExecuteProgramResult, Error>;
  }
>()("clawql/ProgramRunnerService") {}

export const ProgramRunnerLive = Layer.succeed(
  ProgramRunnerService,
  ProgramRunnerService.of({
    run: (input, host, env) => runProgramEffect(input, host, env),
  })
);

/** Sync façade for thin MCP host boundary. */
export function runProgram(
  input: ExecuteProgramInput,
  host: ProgramHost,
  env: NodeJS.ProcessEnv = process.env
): Promise<ExecuteProgramResult> {
  return Effect.runPromise(runProgramEffect(input, host, env));
}
