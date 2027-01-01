/// <reference lib="es2024.string" />
/**
 * One durable record for every agent tool call: allowed, refused or held for approval.
 *
 * A call is handled inside {@link auditToolCall}. The gates and handlers do not have to report
 * anything: a call that returns without having been allowed is recorded as refused or held, from
 * its result. The code that starts the real work calls {@link recordToolCallAllowed} first.
 *
 * Where a record goes:
 * - WORM, when it is on: the decision, and later the outcome of an allowed call. When entries are
 *   required, the first entry says `requested`: whether the call may run depends on that very
 *   save, and a saved entry cannot be changed. The outcome entry says `allowed` or `refused`.
 * - The company audit chain, when it is in Postgres: one entry per call, plus one for the outcome
 *   of a call that was held. The console Audit page reads only this chain.
 *
 * Company, person, key and session come from the verified request context, never from arguments.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { isWormEnabled, isWormRequired } from "clawql-audit/enabled";
import {
  getMcpRequestContext,
  stateDatabaseUrl,
  tenantScopedSessionId,
  type McpRequestContext,
} from "clawql-core";
import { Effect } from "effect";
import { hashPendingArgs } from "../pending/args-hash.js";
import { isExecutePathTool, NATIVE_TOOL_POLICY } from "../governance/native-tool-policy.js";
import { scrubTextWithEnvSecretsSync } from "../redaction/secret-value-scrub.js";
import { loadSpec } from "../spec/spec-loader.js";
import { loadClawqlAuditEffect } from "./clawql-audit-lazy.js";
import { appendToolCallToCompanyChain } from "./tool-call-chain.js";
import { reportUnsavedToolCall } from "./tool-call-audit-health.js";

export type ToolCallDecision = "allowed" | "refused" | "held";

/** Who made the call, from the verified session. */
export type ToolCallIdentity = Pick<
  McpRequestContext,
  "orgId" | "tenantId" | "sub" | "keyId" | "ownerUserId" | "sessionId" | "tokenUse"
>;

export type ToolCallRecord = {
  readonly callId: string;
  readonly toolName: string;
  readonly operationId?: string;
  readonly argsHash: string;
  readonly decision: ToolCallDecision;
  readonly reason?: string;
  readonly executionId?: string;
  readonly orgId?: string;
  readonly person?: string;
  readonly ownerUserId?: string;
  readonly keyId?: string;
  readonly sessionId?: string;
  readonly at: string;
};

export type ToolCall = {
  readonly callId: string;
  readonly toolName: string;
  operationId?: string;
  /** Set when the operation was found, before it runs. */
  operationExists?: boolean;
  /** What the agent typed, to keep it out of the reason. */
  unknownOperation?: string;
  readonly argsHash: string;
  readonly identity: ToolCallIdentity;
  /** From an approved call: the id of the approval it uses. */
  executionId?: string;
  /** A fixed reason from a gate, when the text for the agent repeats arguments. */
  reason?: string;
  /** Set when the decision is being saved, so a call is recorded once. */
  recorded: Promise<void> | null;
  allowed: boolean;
  /** The handler wrapper has taken over the call the MCP server opened. */
  entered: boolean;
};

const calls = new AsyncLocalStorage<ToolCall>();

const REASON_MAX = 300;
const NAME_MAX = 200;

/** A WORM store that does not answer must not hold up the calls of every company. */
const WORM_LIMIT_MS = 5_000;

const FAILED_BEFORE = "The call failed before it ran";
const RECORD_NOT_SAVED = "The audit entry could not be saved";
const NOT_SAVED =
  "This call did not run because its audit entry could not be saved. Try again later.";

export class ToolCallAuditError extends Error {
  readonly _tag = "ToolCallAuditError";
  constructor(cause: unknown) {
    super(NOT_SAVED, { cause });
    this.name = "ToolCallAuditError";
  }
}

/** WORM and Postgres refuse text with NUL or with half of a surrogate pair. */
const clean = (text: string, max: number): string =>
  scrubTextWithEnvSecretsSync(text.toWellFormed())
    .replace(/[\s\p{Cc}]+/gu, " ")
    .trim()
    .slice(0, max)
    .toWellFormed();

/**
 * Tool and operation names stay readable after a company is deleted. An agent can type anything
 * there, so a name is only kept when it exists.
 */
const UNKNOWN = "unknown";

const registeredTools = new Set<string>();

/** For calls that are refused before an MCP server sees them. */
export function rememberToolNames(names: readonly string[]): void {
  for (const name of names) registeredTools.add(name);
}

const isTool = (name: string): boolean =>
  registeredTools.has(name) || isExecutePathTool(name) || Object.hasOwn(NATIVE_TOOL_POLICY, name);

async function checkOperationName(call: ToolCall): Promise<void> {
  const typed = call.operationId;
  if (!typed || call.operationExists) return;
  const exists = await loadSpec().then(
    ({ operations }) => operations.some(({ id }) => id === typed),
    () => false
  );
  if (exists) return;
  call.operationId = UNKNOWN;
  call.unknownOperation = typed;
}

function argsRecord(args: unknown): Record<string, unknown> {
  return args && typeof args === "object" && !Array.isArray(args)
    ? (args as Record<string, unknown>)
    : {};
}

/** `execute` and `proxy_call` decide inside the handler, just before the operation runs. */
const runsOperations = (toolName: string): boolean =>
  toolName === "execute" || toolName === "proxy_call";

/** The same hash as the approval of a held call, so both can be matched. */
function describeCall(toolName: string, args: unknown): Pick<ToolCall, "operationId" | "argsHash"> {
  const { approvedExecutionId: _approval, ...rest } = argsRecord(args);
  if (!runsOperations(toolName)) {
    return { argsHash: hashPendingArgs({ operationId: `native.${toolName}`, args: rest }) };
  }
  const operationId = clean(String(rest.operationId ?? ""), NAME_MAX);
  return {
    ...(operationId ? { operationId } : {}),
    argsHash: hashPendingArgs({
      operationId: String(rest.operationId ?? ""),
      args: argsRecord(rest.args),
      fields: Array.isArray(rest.fields) ? (rest.fields as string[]) : undefined,
      where: typeof rest.where === "string" ? rest.where : undefined,
    }),
  };
}

function openCall(
  toolName: string,
  args: unknown,
  identity: ToolCallIdentity = getMcpRequestContext() ?? {}
): ToolCall {
  const approval = argsRecord(args).approvedExecutionId ?? argsRecord(args).executionId;
  return {
    callId: randomUUID(),
    toolName: clean(toolName, NAME_MAX),
    ...describeCall(toolName, args),
    identity,
    ...(typeof approval === "string" && approval.trim()
      ? { executionId: clean(approval, NAME_MAX) }
      : {}),
    recorded: null,
    allowed: false,
    entered: false,
  };
}

function toRecord(call: ToolCall, decision: ToolCallDecision, reason?: string): ToolCallRecord {
  const { identity } = call;
  const given = call.reason ?? reason;
  const text =
    call.unknownOperation && given && clean(given, Infinity).includes(call.unknownOperation)
      ? "Unknown operation"
      : given;
  return {
    callId: call.callId,
    toolName: call.toolName,
    ...(call.operationId ? { operationId: call.operationId } : {}),
    argsHash: call.argsHash,
    decision,
    ...(text ? { reason: clean(text, REASON_MAX) } : {}),
    ...(call.executionId ? { executionId: call.executionId } : {}),
    orgId: identity.orgId?.trim() || identity.tenantId?.trim() || undefined,
    person: identity.sub?.trim() || undefined,
    ownerUserId: identity.ownerUserId?.trim() || undefined,
    keyId: identity.keyId?.trim() || undefined,
    sessionId: tenantScopedSessionId(identity),
    at: new Date().toISOString(),
  };
}

const hosted = (env: NodeJS.ProcessEnv = process.env): boolean =>
  /^(1|true|yes|on)$/i.test(env.CLAWQL_MANAGED_MULTI_TENANT?.trim() ?? "");

/**
 * Hosted WORM refuses personal fields without a company, because there is no key to encrypt
 * them. Such a call is still saved, without those fields and marked.
 */
function wormMetadata(
  record: ToolCallRecord,
  extra: Readonly<Record<string, unknown>>
): Record<string, unknown> {
  const open = {
    source: "tool_call",
    correlationId: record.callId,
    toolName: record.toolName,
    operationId: record.operationId,
    decision: record.decision,
  };
  if (hosted() && !record.orgId) {
    return { ...open, category: "no_company", ...("ok" in extra ? { ok: extra.ok } : {}) };
  }
  return {
    ...open,
    orgId: record.orgId,
    sub: record.person,
    ...(record.person ? { actor: record.person } : {}),
    ownerUserId: record.ownerUserId,
    keyId: record.keyId,
    argsHash: record.argsHash,
    reason: record.reason,
    executionId: record.executionId,
    ...extra,
  };
}

const appendWorm = (
  type: "TOOL_CALL_ATTEMPT" | "TOOL_CALL_RESULT",
  record: ToolCallRecord,
  extra: Readonly<Record<string, unknown>> = {}
): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    if (!isWormEnabled()) return;
    const audit = yield* loadClawqlAuditEffect();
    const saved = yield* audit
      .appendProcessWormEffect({
        type,
        timestamp: type === "TOOL_CALL_ATTEMPT" ? record.at : new Date().toISOString(),
        sessionId: record.sessionId ?? "",
        ...(record.keyId ? { virtualKeyId: record.keyId } : {}),
        metadata: {
          ...wormMetadata(record, extra),
          ...(type === "TOOL_CALL_ATTEMPT" && record.decision === "allowed" && isWormRequired()
            ? { decision: "requested" }
            : {}),
        },
      })
      .pipe(Effect.mapError((error) => new Error(error.reason, { cause: error })));
    if (!saved) {
      return yield* Effect.fail(
        new Error("the WORM trail is not running or refused the entry (see the server log)")
      );
    }
    if (
      isWormRequired() &&
      audit.processWormWaitsForRemote() &&
      !saved.backendAcks.includes("remote")
    ) {
      return yield* Effect.fail(new Error("the entry could not be copied to the remote store"));
    }
  }).pipe(
    Effect.timeoutOrElse({
      duration: `${WORM_LIMIT_MS} millis`,
      orElse: () =>
        Effect.fail(
          new Error(
            `the WORM trail did not confirm the entry within ${WORM_LIMIT_MS / 1000} seconds`
          )
        ),
    })
  );

const appendChain = (record: ToolCallRecord): Effect.Effect<void, Error> =>
  record.orgId && stateDatabaseUrl()
    ? appendToolCallToCompanyChain(record.orgId, {
        id: `aud_tool_${record.callId}`,
        action:
          record.decision === "allowed"
            ? "tool.call"
            : record.decision === "held"
              ? "tool.held"
              : "tool.refused",
        tone: record.decision === "allowed" ? "ok" : "warn",
        actor: record.person ?? (record.keyId ? `key ${record.keyId}` : "unknown"),
        outcome: outcomeText(record),
        writtenAt: record.at,
        details: {
          toolName: record.toolName,
          operationId: record.operationId,
          decision: record.decision,
          reason: record.reason,
          argsHash: record.argsHash,
          executionId: record.executionId,
          sessionId: record.sessionId,
          keyId: record.keyId,
          ownerUserId: record.ownerUserId,
        },
      })
    : Effect.void;

const label = (record: Pick<ToolCallRecord, "toolName" | "operationId">): string =>
  record.operationId ? `${record.toolName} ${record.operationId}` : record.toolName;

function outcomeText(record: ToolCallRecord): string {
  if (record.decision === "allowed") return `Allowed: ${label(record)}`;
  const reason = record.reason ? `. ${record.reason}` : "";
  return record.decision === "held"
    ? `Waiting for approval: ${label(record)}${reason}`
    : `Refused: ${label(record)}${reason}`;
}

const reported =
  (store: "worm" | "chain") =>
  (write: Effect.Effect<void, Error>): Effect.Effect<Error | null> =>
    write.pipe(
      Effect.as(null),
      Effect.catch((error) =>
        Effect.sync(() => {
          reportUnsavedToolCall(store, error);
          return error;
        })
      )
    );

/**
 * Save one decision. A failed save is always reported. It stops the call only when entries are
 * required, and then the company chain must not say that the call was allowed.
 */
const saveEffect = (record: ToolCallRecord): Effect.Effect<void, ToolCallAuditError> =>
  Effect.gen(function* () {
    const worm = appendWorm("TOOL_CALL_ATTEMPT", record).pipe(reported("worm"));
    if (!isWormRequired()) {
      yield* Effect.all([worm, appendChain(record).pipe(reported("chain"))], { concurrency: 2 });
      return;
    }
    const wormError = yield* worm;
    const chainError = yield* appendChain(
      wormError && record.decision === "allowed"
        ? { ...record, decision: "refused", reason: RECORD_NOT_SAVED }
        : record
    ).pipe(reported("chain"));
    const error = wormError ?? chainError;
    if (error) return yield* Effect.fail(new ToolCallAuditError(error));
  });

function save(call: ToolCall, decision: ToolCallDecision, reason?: string): Promise<void> {
  call.recorded ??= checkOperationName(call).then(() =>
    Effect.runPromise(saveEffect(toRecord(call, decision, reason)))
  );
  return call.recorded;
}

/**
 * Call this directly before the real work starts. Rejects when the record is required and could
 * not be saved: the work must not start then. Does nothing outside of {@link auditToolCall}.
 */
export async function recordToolCallAllowed(call = calls.getStore()): Promise<void> {
  if (!call) return;
  call.operationExists = true;
  await save(call, "allowed");
  call.allowed = true;
}

/** A reason without arguments, for a refusal whose text for the agent repeats them. */
export function setToolCallRefusalReason(reason: string): void {
  const call = calls.getStore();
  if (call) call.reason = reason;
}

type DerivedDecision = {
  readonly decision: ToolCallDecision;
  readonly reason?: string;
  readonly executionId?: string;
};

/** What a returned result says about a call that was never reported as allowed. */
function decisionFromResult(result: unknown): DerivedDecision {
  const { isError, content } = (result ?? {}) as { isError?: unknown; content?: unknown };
  const first = Array.isArray(content) ? (content[0] as { text?: unknown } | undefined) : undefined;
  const text = typeof first?.text === "string" ? first.text : "";
  let body: Record<string, unknown> = {};
  try {
    body = argsRecord(JSON.parse(text));
  } catch {
    /* plain text */
  }
  const words = [body.reason, body.error, body.status].find(
    (value): value is string => typeof value === "string" && value.trim() !== ""
  );
  if (body.status === "mandate_required" && body.parked === true) {
    return {
      decision: "held",
      reason: words,
      ...(typeof body.executionId === "string" ? { executionId: body.executionId } : {}),
    };
  }
  if (body.status === "mandate_required" && String(body.mechanism ?? "").startsWith("park_")) {
    return { decision: "held", reason: words, executionId: String(body.executionId ?? "") };
  }
  const refused =
    isError === true || body.ok === false || body.denied === true || Boolean(body.error);
  if (!refused) return { decision: "allowed" };
  // The MCP SDK repeats argument values in this message.
  if (text.includes("-32602")) {
    return { decision: "refused", reason: "Unknown tool or invalid arguments" };
  }
  return { decision: "refused", reason: words ?? text };
}

/** Error texts can repeat arguments or provider data, so only their hash is kept. */
function outcomeOf(result: unknown): { readonly ok: boolean; readonly detail?: string } {
  if (decisionFromResult(result).decision === "allowed") return { ok: true };
  const text = JSON.stringify((result as { content?: unknown }).content ?? null);
  const hash = createHash("sha256").update(text).digest("hex").slice(0, 16);
  return { ok: false, detail: `error_body_sha256_16=${hash};len=${text.length}` };
}

/**
 * The outcome goes to WORM only, and a failed save cannot stop anything any more: the work is
 * done, or the call was refused because its first entry could not be saved.
 */
const saveOutcome = (call: ToolCall, ok: boolean, detail?: string): Promise<void> => {
  const record: ToolCallRecord = call.allowed
    ? toRecord(call, "allowed")
    : { ...toRecord(call, "refused"), reason: RECORD_NOT_SAVED };
  return Effect.runPromise(
    appendWorm("TOOL_CALL_RESULT", record, { ok: call.allowed && ok, detail }).pipe(
      reported("worm"),
      Effect.asVoid
    )
  );
};

/** The call failed with an exception, before or after it was allowed. */
export async function closeFailedToolCall(call: ToolCall): Promise<void> {
  if (!call.recorded) await save(call, "refused", FAILED_BEFORE);
  else await saveOutcome(call, false);
}

/** The call returned. If nothing allowed it before, its result says what was decided. */
export async function closeToolCall(call: ToolCall, result: unknown): Promise<void> {
  if (call.recorded) {
    const { ok, detail } = outcomeOf(result);
    return saveOutcome(call, ok, call.allowed ? detail : undefined);
  }
  const derived = decisionFromResult(result);
  if (derived.executionId) call.executionId = clean(derived.executionId, NAME_MAX);
  await save(call, derived.decision, derived.reason);
  if (derived.decision !== "allowed") return;
  call.allowed = true;
  await saveOutcome(call, true);
}

/**
 * Run a tool call and make sure it leaves its record. Used by the MCP server for every call and
 * by the handler wrappers. A wrapper inside an open call for the same tool belongs to that call.
 */
export async function auditToolCall<T>(
  toolName: string,
  args: unknown,
  run: () => Promise<T>,
  options: { readonly from: "wrapper" } | { readonly from: "server"; readonly isTool: boolean } = {
    from: "wrapper",
  }
): Promise<T> {
  const current = calls.getStore();
  if (current && !current.entered && current.toolName === clean(toolName, NAME_MAX)) {
    current.entered = true;
    try {
      return await run();
    } catch (error) {
      // The MCP SDK turns this into a result whose text can repeat arguments.
      if (!current.recorded) current.reason ??= FAILED_BEFORE;
      throw error;
    }
  }
  const exists = options.from === "wrapper" || options.isTool;
  const call = openCall(exists ? toolName : UNKNOWN, args);
  call.entered = options.from === "wrapper";
  return calls.run(call, async () => {
    let result: T;
    try {
      result = await run();
    } catch (error) {
      await closeFailedToolCall(call);
      throw error;
    }
    await closeToolCall(call, result);
    return result;
  });
}

/**
 * The call an operation belongs to. `execute` and `proxy_call` have one already. An operation
 * that something else starts, such as a program or an automation, gets its own, and the caller
 * has to close it.
 */
export function operationCall(input: {
  readonly operationId: string;
  readonly args?: unknown;
  readonly fields?: readonly string[];
  readonly where?: string;
  readonly approvedExecutionId?: string;
}): { readonly call: ToolCall; readonly own: boolean } {
  const call = calls.getStore();
  return call && runsOperations(call.toolName) && !call.recorded
    ? { call, own: false }
    : { call: openCall("execute", input), own: true };
}

/**
 * For the wrappers: tools that do their work in the handler are recorded before it starts.
 * `resume` only declines over MCP, so a request to approve is left to the handler to refuse.
 */
export async function recordBeforeHandler(toolName: string, args: unknown): Promise<void> {
  if (runsOperations(toolName)) return;
  if (toolName === "resume" && argsRecord(args).decision === "approve") return;
  await recordToolCallAllowed();
}

/** Calls that were refused before the MCP server saw them, for example by a plan limit. */
export async function recordRefusedToolCalls(
  body: unknown,
  identity: ToolCallIdentity,
  reason: string
): Promise<void> {
  for (const message of Array.isArray(body) ? body : [body]) {
    const { method, params } = argsRecord(message);
    if (method !== "tools/call") continue;
    const { name, arguments: args } = argsRecord(params);
    const toolName = typeof name === "string" && isTool(name) ? name : UNKNOWN;
    // The call is refused either way, so a failed save is only reported.
    await save(openCall(toolName, args, identity), "refused", reason).catch(() => {});
  }
}

/** The later outcome of a call that was held: one more entry in the company chain. */
export const recordHeldCallOutcomeEffect = (input: {
  readonly orgId?: string | null;
  readonly executionId: string;
  readonly operationId: string;
  readonly argsHash: string;
  readonly outcome: "done" | "failed" | "declined";
}): Effect.Effect<void> =>
  Effect.suspend(() => {
    const orgId = input.orgId?.trim();
    if (!orgId || !stateDatabaseUrl()) return Effect.void;
    const identity = getMcpRequestContext() ?? {};
    const words = {
      done: "Ran after approval",
      failed: "Failed after approval",
      declined: "Declined, did not run",
    }[input.outcome];
    return appendToolCallToCompanyChain(orgId, {
      id: `aud_tool_${randomUUID()}`,
      action: "tool.result",
      tone: input.outcome === "done" ? "ok" : "warn",
      actor: identity.sub?.trim() || (identity.keyId ? `key ${identity.keyId}` : "operator"),
      outcome: `${words}: ${input.operationId}`,
      writtenAt: new Date().toISOString(),
      details: {
        operationId: input.operationId,
        executionId: input.executionId,
        argsHash: input.argsHash,
        result: input.outcome,
        sessionId: tenantScopedSessionId(identity),
        keyId: identity.keyId,
      },
    }).pipe(reported("chain"), Effect.asVoid);
  });
