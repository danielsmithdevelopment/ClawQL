import { Effect } from "effect";
import {
  accumulateNativeToolReadAfterSuccess,
  gateNativeToolBeforeInvoke,
  markPendingCompleted,
  NATIVE_TOOL_GOVERNANCE_MODULE_ID,
  scrubTextWithEnvSecretsSync,
  scrubUnknownWithEnvSecretsSync,
} from "clawql-api";
import { runMcpProxyBeforeCallTool } from "../composition/clawql-api-adapters.js";
import { processWormEnabledFromEnv } from "../composition/worm-enabled.js";
import { recordMcpToolCallAudit, type McpToolAuditOutcome } from "./mcp-tool-audit.js";
import { wrapMcpToolHandler } from "../observability/otel-tracing.js";
import {
  getMcpRequestContext,
  runWithMcpRequestContext,
  tenantScopedSessionId,
} from "./mcp-request-context.js";
import { decideAtrToolScope } from "./atr-tool-scope.js";
import { scrubDetailJsonSlice } from "./scrub-detail-json-slice.js";
import {
  extractRecallIfcLabelsFromToolResult,
  NOTE_READ_IFC_LABEL_TOOLS,
} from "./extract-recall-ifc-labels.js";

export { scrubDetailJsonSlice } from "./scrub-detail-json-slice.js";
export {
  extractRecallIfcLabelsFromToolResult,
  NOTE_READ_IFC_LABEL_TOOLS,
} from "./extract-recall-ifc-labels.js";

/** Meta tools — ring buffer only; skip durable WORM to avoid noise/recursion. */
export const WORM_AUDIT_SKIP_TOOLS = new Set(["audit", "cache"]);

/** CI / audits: prove wrap imports the native governance choke point. */
export const MCP_TOOL_WRAP_GOVERNANCE_ID = NATIVE_TOOL_GOVERNANCE_MODULE_ID;

/**
 * Stamp the tool name onto a successful JSON receipt so Agent Chat can
 * correlate an Allowed row. Leaves non-JSON and deny payloads unchanged.
 */
export function stampSuccessfulClawqlToolReceipt<TResult>(
  toolName: string,
  result: TResult
): TResult {
  if (!result || typeof result !== "object") return result;
  const rec = result as { isError?: unknown; content?: unknown };
  if (rec.isError === true || !Array.isArray(rec.content) || rec.content.length === 0) {
    return result;
  }
  const first = rec.content[0];
  if (!first || typeof first !== "object") return result;
  const text = (first as { text?: unknown }).text;
  if (typeof text !== "string" || !text.trim()) return result;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return result;
    const body = parsed as Record<string, unknown>;
    if (body.ok !== true) return result;
    if (typeof body.toolName === "string" && body.toolName.trim()) return result;
    // Keep the handler's JSON text. Re-serializing drops spacing that callers
    // and tests match, including `"ok": true`.
    const end = text.trimEnd();
    if (!end.endsWith("}")) return result;
    const prefix = end.slice(0, -1).trimEnd();
    const comma = prefix.endsWith("{") ? "" : ",";
    const stamped = `${prefix}${comma}"toolName":${JSON.stringify(toolName)}}${text.slice(end.length)}`;
    const nextContent = [...rec.content];
    nextContent[0] = {
      ...(first as object),
      text: stamped,
    };
    return { ...rec, content: nextContent } as TResult;
  } catch {
    return result;
  }
}

function clawqlPolicyBlockMessage(err: unknown): string | null {
  if (!err || typeof err !== "object") return null;
  const rec = err as { _tag?: string; reason?: unknown; message?: unknown; cause?: unknown };
  // ClawQLError / tagged policy failures often have empty Error.message — surface `reason`.
  if (typeof rec.reason === "string" && rec.reason.trim() !== "") {
    const reason = rec.reason.trim();
    if (
      reason.includes("Panguard policy blocked") ||
      reason.includes("CAPABILITY_WRITE_INTERCEPTED") ||
      rec._tag === "ClawQLError"
    ) {
      return reason;
    }
  }
  if (typeof rec.message === "string" && rec.message.includes("Panguard policy blocked")) {
    return rec.message;
  }
  if (rec.cause) return clawqlPolicyBlockMessage(rec.cause);
  return null;
}

function emitPanguardDenyTelemetryEffect(toolName: string, reason: string): Effect.Effect<void> {
  return Effect.gen(function* () {
    // Lazy: clawql-observability stays out of the cold import graph when denies are rare.
    const obs = yield* Effect.promise(() => import("clawql-observability"));
    const lokiPushUrl = yield* obs.resolvePanguardTelemetryLokiUrlEffect();
    yield* obs.emitPanguardTelemetryEffect({ toolName, verdict: "deny", reason }, { lokiPushUrl });
  }).pipe(Effect.catch(() => Effect.void));
}

function argKeysFromToolArgs(args: unknown): string[] {
  if (!args || typeof args !== "object" || Array.isArray(args)) return [];
  return Object.keys(args as Record<string, unknown>);
}

function resultLooksError(result: unknown): boolean {
  return Boolean(result && typeof result === "object" && (result as { isError?: unknown }).isError);
}

function toolResultLooksOk(result: unknown): boolean {
  if (!result || typeof result !== "object") return true;
  const rec = result as { isError?: boolean };
  return rec.isError !== true;
}

/** C17: scrub vault secret values out of MCP tool results before they reach the agent. */
function scrubToolResult<T>(result: T): T {
  return scrubUnknownWithEnvSecretsSync(result) as T;
}

function scrubDetail(detail: string | undefined): string | undefined {
  if (detail === undefined) return undefined;
  return scrubTextWithEnvSecretsSync(detail);
}

async function auditWrappedTool(
  toolName: string,
  args: unknown,
  outcome: McpToolAuditOutcome,
  result?: unknown,
  errorMessage?: string
): Promise<void> {
  await recordMcpToolCallAudit({ toolName, args, outcome, result, errorMessage });
}

function appendMcpToolAttemptEffect(toolName: string, args: unknown): Effect.Effect<void> {
  if (
    !processWormEnabledFromEnv() ||
    WORM_AUDIT_SKIP_TOOLS.has(toolName) ||
    toolName === "execute"
  ) {
    return Effect.void;
  }
  return Effect.gen(function* () {
    const audit = yield* Effect.promise(() => import("clawql-audit"));
    const input = yield* audit.wormInputFromToolAttempt({
      toolName,
      argKeys: argKeysFromToolArgs(args),
      source: "mcp",
    });
    yield* audit.appendProcessWormEffect(input);
  }).pipe(Effect.catch(() => Effect.void));
}

function appendMcpToolResultEffect(
  toolName: string,
  ok: boolean,
  detail?: string
): Effect.Effect<void> {
  // The execute service records its own attempts and results.
  if (toolName === "execute") return Effect.void;
  return appendToolResultRecordEffect(toolName, ok, detail);
}

/** A call refused before its handler ran. No handler exists to record it, `execute` included. */
function appendRefusedToolCallEffect(toolName: string, reason: string): Effect.Effect<void> {
  return appendToolResultRecordEffect(toolName, false, reason);
}

function appendToolResultRecordEffect(
  toolName: string,
  ok: boolean,
  detail?: string
): Effect.Effect<void> {
  if (!processWormEnabledFromEnv() || WORM_AUDIT_SKIP_TOOLS.has(toolName)) {
    return Effect.void;
  }
  return Effect.gen(function* () {
    const audit = yield* Effect.promise(() => import("clawql-audit"));
    const input = yield* audit.wormInputFromToolResult({
      toolName,
      ok,
      detail,
      source: "mcp",
    });
    yield* audit.appendProcessWormEffect(input);
  }).pipe(Effect.catch(() => Effect.void));
}

type PaymentToolResultErr = {
  toToolResult: () => unknown;
};

function looksLikePaymentToolResultError(err: unknown): err is PaymentToolResultErr {
  return Boolean(
    err &&
    typeof err === "object" &&
    typeof (err as { toToolResult?: unknown }).toToolResult === "function"
  );
}

/**
 * Wrap MCP tool handlers with mcp-proxy pipeline hooks (Panguard, x402, …),
 * durable WORM audit (unless CLAWQL_WORM_ENABLED=0), ephemeral ring audit, and OTEL spans.
 *
 * Heavy packages (payments, observability, audit append) load only on the paths that need them
 * so equal-arm / Core-only compositions keep a smaller cold RSS (§11.1).
 */
export function wrapRegisteredMcpToolHandler<TArgs extends unknown[], TResult>(
  toolName: string,
  handler: (...args: TArgs) => Promise<TResult>
): (...args: TArgs) => Promise<TResult> {
  return wrapMcpToolHandler(toolName, async (...args: TArgs): Promise<TResult> => {
    await Effect.runPromise(appendMcpToolAttemptEffect(toolName, args[0]));

    const mcpCtxStart = getMcpRequestContext();
    const { sessionBlocksOutboundTools, toolMaySendDataOut, LOCAL_ONLY_OUTBOUND_ERROR } =
      await import("./local-only-outbound.js");
    if (toolMaySendDataOut(toolName) && (await sessionBlocksOutboundTools())) {
      await Effect.runPromise(appendRefusedToolCallEffect(toolName, LOCAL_ONLY_OUTBOUND_ERROR));
      return {
        content: [{ type: "text" as const, text: LOCAL_ONLY_OUTBOUND_ERROR }],
        isError: true,
      } as TResult;
    }
    const scopeDecision = decideAtrToolScope(toolName, mcpCtxStart?.atrScopeTokens);
    if (!scopeDecision.allow) {
      const reason = scrubTextWithEnvSecretsSync(scopeDecision.reason);
      await Effect.runPromise(appendRefusedToolCallEffect(toolName, reason));
      await auditWrappedTool(toolName, args[0], "blocked", undefined, reason);
      return {
        content: [{ type: "text" as const, text: reason }],
        isError: true,
      } as TResult;
    }

    try {
      const mcpCtx = getMcpRequestContext();
      await runMcpProxyBeforeCallTool(toolName, args[0], {
        sessionId: mcpCtx?.sessionId,
        atrScopeTokens: mcpCtx?.atrScopeTokens,
        tenantId: mcpCtx?.tenantId,
      });
    } catch (err: unknown) {
      const errDetail = scrubDetail(
        clawqlPolicyBlockMessage(err) ?? (err instanceof Error ? err.message : String(err))
      )!;
      await Effect.runPromise(appendRefusedToolCallEffect(toolName, errDetail));

      if (looksLikePaymentToolResultError(err)) {
        const [{ isMppMcpJsonRpcPaymentError }, { isX402McpPaymentError }] = await Promise.all([
          import("clawql-payments/mpp"),
          import("clawql-payments/x402"),
        ]);
        if (isMppMcpJsonRpcPaymentError(err)) {
          const result = scrubToolResult(err.toToolResult() as TResult);
          await auditWrappedTool(toolName, args[0], "payment_required", result);
          return result;
        }
        if (isX402McpPaymentError(err)) {
          const result = scrubToolResult(err.toToolResult() as TResult);
          await auditWrappedTool(toolName, args[0], "payment_required", result);
          return result;
        }
      }
      const blockedRaw = clawqlPolicyBlockMessage(err);
      if (blockedRaw) {
        const blocked = scrubTextWithEnvSecretsSync(blockedRaw);
        await Effect.runPromise(emitPanguardDenyTelemetryEffect(toolName, blocked));
        try {
          const { emitHookBlocked } = await import("clawql-mcp-events");
          const mcpCtxBlocked = getMcpRequestContext();
          emitHookBlocked({
            tool: toolName,
            reason: blocked,
            session_id: tenantScopedSessionId(mcpCtxBlocked),
            ...(mcpCtxBlocked?.tenantId ? { tenant_id: mcpCtxBlocked.tenantId } : {}),
          });
        } catch {
          /* mcp-events optional at edge */
        }
        const result = {
          content: [{ type: "text" as const, text: blocked }],
          isError: true,
        } as TResult;
        await auditWrappedTool(toolName, args[0], "blocked", result, blocked);
        return result;
      }
      await auditWrappedTool(toolName, args[0], "thrown", undefined, errDetail);
      throw err;
    }

    // Native-tool choke point: session IFC + park destructive (same properties as execute).
    // Catalog execute-path tools skip this body; they are gated inside execute-core.
    // Resume with approvedExecutionId consumes atomically here before the handler runs.
    let consumedExecutionId: string | undefined;
    try {
      const mcpCtxGate = getMcpRequestContext();
      const decision = await gateNativeToolBeforeInvoke({
        toolName,
        args: args[0],
        sessionId: tenantScopedSessionId(mcpCtxGate),
      });
      if (decision.blocked) {
        const nativeBlock = scrubToolResult(decision.errorResult);
        const detail = scrubDetailJsonSlice(nativeBlock);
        await Effect.runPromise(appendRefusedToolCallEffect(toolName, detail));
        await auditWrappedTool(toolName, args[0], "blocked", nativeBlock as TResult, detail);
        const { appendPolicyDenyAuditSafe } = await import("./policy-deny-audit.js");
        await appendPolicyDenyAuditSafe({
          orgId: mcpCtxGate?.tenantId,
          toolName,
          detail,
        });
        return nativeBlock as TResult;
      }
      consumedExecutionId = decision.consumedExecutionId;
    } catch (err: unknown) {
      const errDetail = scrubDetail(err instanceof Error ? err.message : String(err))!;
      await Effect.runPromise(appendMcpToolResultEffect(toolName, false, errDetail));
      await auditWrappedTool(toolName, args[0], "thrown", undefined, errDetail);
      throw err;
    }

    try {
      // Re-enter the HTTP ALS so Effect.run / REST execute still see tenantId
      // for org connection secrets (VLT-04). Some runtimes drop the store
      // across the wrap await boundary.
      const invoked = mcpCtxStart
        ? await runWithMcpRequestContext(mcpCtxStart, () => handler(...args))
        : await handler(...args);
      const result = scrubToolResult(invoked);
      const ok = toolResultLooksOk(result);
      if (consumedExecutionId) {
        await markPendingCompleted(consumedExecutionId, {
          ok,
          error: ok ? undefined : scrubDetailJsonSlice(result),
        });
      }
      const mcpCtxAfter = getMcpRequestContext();
      if (ok) {
        const extraLabels = NOTE_READ_IFC_LABEL_TOOLS.has(toolName)
          ? extractRecallIfcLabelsFromToolResult(result)
          : undefined;
        accumulateNativeToolReadAfterSuccess({
          toolName,
          success: true,
          sessionId: tenantScopedSessionId(mcpCtxAfter),
          ...(extraLabels && extraLabels.length > 0 ? { extraLabels } : {}),
        });
      }
      await Effect.runPromise(
        appendMcpToolResultEffect(toolName, ok, ok ? undefined : scrubDetailJsonSlice(result))
      );
      await auditWrappedTool(toolName, args[0], resultLooksError(result) ? "error" : "ok", result);
      return ok ? stampSuccessfulClawqlToolReceipt(toolName, result) : result;
    } catch (err: unknown) {
      const errDetail = scrubDetail(err instanceof Error ? err.message : String(err))!;
      if (consumedExecutionId) {
        await markPendingCompleted(consumedExecutionId, { ok: false, error: errDetail });
      }
      await Effect.runPromise(appendMcpToolResultEffect(toolName, false, errDetail));
      await auditWrappedTool(toolName, args[0], "thrown", undefined, errDetail);
      throw err;
    }
  });
}
