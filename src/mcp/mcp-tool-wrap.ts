import { Effect } from "effect";
import {
  accumulateNativeToolReadAfterSuccess,
  auditToolCall,
  gateNativeToolBeforeInvoke,
  markPendingCompleted,
  NATIVE_TOOL_GOVERNANCE_MODULE_ID,
  recordBeforeHandler,
  scrubTextWithEnvSecretsSync,
  scrubUnknownWithEnvSecretsSync,
  setToolCallRefusalReason,
} from "clawql-api";
import { stateDatabaseUrl } from "clawql-core";
import { runMcpProxyBeforeCallTool } from "../composition/clawql-api-adapters.js";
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
 * the durable record of the call, ephemeral ring audit, and OTEL spans.
 *
 * Heavy packages (payments, observability, audit append) load only on the paths that need them
 * so equal-arm / Core-only compositions keep a smaller cold RSS (§11.1).
 */
export function wrapRegisteredMcpToolHandler<TArgs extends unknown[], TResult>(
  toolName: string,
  handler: (...args: TArgs) => Promise<TResult>
): (...args: TArgs) => Promise<TResult> {
  const handle = async (...args: TArgs): Promise<TResult> => {
    const mcpCtxStart = getMcpRequestContext();
    const { sessionBlocksOutboundTools, toolMaySendDataOut, LOCAL_ONLY_OUTBOUND_ERROR } =
      await import("./local-only-outbound.js");
    if (toolMaySendDataOut(toolName) && (await sessionBlocksOutboundTools())) {
      const result = {
        content: [{ type: "text" as const, text: LOCAL_ONLY_OUTBOUND_ERROR }],
        isError: true,
      } as TResult;
      await auditWrappedTool(toolName, args[0], "blocked", result, LOCAL_ONLY_OUTBOUND_ERROR);
      return result;
    }
    const scopeDecision = decideAtrToolScope(toolName, mcpCtxStart?.atrScopeTokens);
    if (!scopeDecision.allow) {
      const reason = scrubTextWithEnvSecretsSync(scopeDecision.reason);
      const result = {
        content: [{ type: "text" as const, text: reason }],
        isError: true,
      } as TResult;
      await auditWrappedTool(toolName, args[0], "blocked", result, reason);
      return result;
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

      if (looksLikePaymentToolResultError(err)) {
        const [{ isMppMcpJsonRpcPaymentError }, { isX402McpPaymentError }] = await Promise.all([
          import("clawql-payments/mpp"),
          import("clawql-payments/x402"),
        ]);
        if (isMppMcpJsonRpcPaymentError(err)) {
          setToolCallRefusalReason("Payment is required before this call can run");
          const result = scrubToolResult(err.toToolResult() as TResult);
          await auditWrappedTool(toolName, args[0], "payment_required", result);
          return result;
        }
        if (isX402McpPaymentError(err)) {
          setToolCallRefusalReason("Payment is required before this call can run");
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
        await auditWrappedTool(toolName, args[0], "blocked", nativeBlock as TResult, detail);
        // With the company chain in Postgres, the record of this call says it already.
        if (!stateDatabaseUrl()) {
          const { appendPolicyDenyAuditSafe } = await import("./policy-deny-audit.js");
          await appendPolicyDenyAuditSafe({ orgId: mcpCtxGate?.tenantId, toolName, detail });
        }
        return nativeBlock as TResult;
      }
      consumedExecutionId = decision.consumedExecutionId;
    } catch (err: unknown) {
      const errDetail = scrubDetail(err instanceof Error ? err.message : String(err))!;
      await auditWrappedTool(toolName, args[0], "thrown", undefined, errDetail);
      throw err;
    }

    try {
      await recordBeforeHandler(toolName, args[0]);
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
      await auditWrappedTool(toolName, args[0], resultLooksError(result) ? "error" : "ok", result);
      return ok ? stampSuccessfulClawqlToolReceipt(toolName, result) : result;
    } catch (err: unknown) {
      const errDetail = scrubDetail(err instanceof Error ? err.message : String(err))!;
      if (consumedExecutionId) {
        await markPendingCompleted(consumedExecutionId, { ok: false, error: errDetail });
      }
      await auditWrappedTool(toolName, args[0], "thrown", undefined, errDetail);
      throw err;
    }
  };
  return wrapMcpToolHandler(toolName, (...args: TArgs) =>
    auditToolCall(toolName, args[0], () => handle(...args))
  );
}
