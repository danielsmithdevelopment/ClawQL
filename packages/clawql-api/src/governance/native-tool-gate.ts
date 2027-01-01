/**
 * Native MCP tool gate — same properties as execute-core for ClawQL-owned tools:
 * session IFC (data-flow) + park destructive writes for approval.
 *
 * Called from `wrapRegisteredMcpToolHandler` so every registered tool hits this
 * choke point (proxy hooks already run first).
 *
 * Resume with `approvedExecutionId` MUST atomically consume the mandate
 * (CAS approved → outcome_unknown) before the handler runs — same as execute-core.
 * Allowing through without consume would re-use a single-use approval.
 */

import { getMcpRequestContext } from "clawql-core";
import { Effect } from "effect";
import {
  auditToolCall,
  recordBeforeHandler,
  setToolCallRefusalReason,
} from "../audit/tool-call-audit.js";
import type { Operation } from "../spec/operation-types.js";
import { decideAtrToolScope } from "./atr-tool-scope.js";
import {
  accumulateSessionIfcReadSync,
  checkSessionIfcWriteSync,
  sessionIfcEnabled,
} from "../ifc/session-ifc-enforce.js";
import { accumulateSessionLabelsSync, resolveSessionLabelKey } from "../ifc/session-label-store.js";
import { operationRiskEnforceEnabledEffect } from "../risk/operation-risk-enforce.js";
import { hashPendingArgs } from "../pending/args-hash.js";
import {
  explainUnusableMandate,
  markPendingCompleted,
  parkMandateExecute,
  tryConsumeApprovedMandate,
} from "../pending/pending-execution-service.js";
import {
  isExecutePathTool,
  NATIVE_TOOL_GOVERNANCE_MODULE_ID,
  resolveNativeToolPolicy,
  UNTRUSTED_SPEC_LABELS,
  type NativeToolKind,
  type NativeToolPolicy,
} from "./native-tool-policy.js";

export { NATIVE_TOOL_GOVERNANCE_MODULE_ID };

export type NativeToolGateBlock = {
  readonly ok: false;
  readonly status: "blocked" | "declined" | "mandate_required";
  readonly reason: string;
  readonly toolName: string;
  readonly mechanism:
    | "untrusted_read_taint"
    | "data_flow"
    | "park_destructive_write"
    | "park_write"
    | "declined_by_person"
    | "blocked_by_person"
    | "resume_consume_failed"
    | "resume_operation_mismatch"
    | "policy_path";
  readonly executionId?: string;
  readonly risk?: unknown;
  /** Present on IFC denies so agents/tests can see which labels survived the hop (C18). */
  readonly sessionLabels?: string[];
  readonly destLabels?: string[];
};

export type NativeToolGateAllow = {
  readonly blocked: false;
  /** Set when resume consumed a mandate; callers must finalize after the handler. */
  readonly consumedExecutionId?: string;
};

export type NativeToolGateDeny = {
  readonly blocked: true;
  readonly errorResult: {
    content: [{ type: "text"; text: string }];
    isError: true;
  };
};

export type NativeToolGateDecision = NativeToolGateAllow | NativeToolGateDeny;

function syntheticOperation(
  toolName: string,
  policy: NativeToolPolicy,
  method: "GET" | "POST"
): Operation {
  return {
    id: `native.${toolName}`,
    method,
    path: `/native/${toolName}`,
    flatPath: `native/${toolName}`,
    description: `Native MCP tool ${toolName}`,
    resource: policy.specLabel,
    parameters: {},
    scopes: [],
    protocolKind: "mcp",
    specLabel: policy.specLabel,
    riskHints: {
      mcpSourceId: "clawql-native",
      mcpReadOnlyHint: policy.kind === "read" || policy.kind === "passthrough",
      mcpDestructiveHint: policy.kind === "destructive",
    },
    risk: {
      policy:
        policy.kind === "destructive" ? "mandate" : policy.kind === "write" ? "mandate" : "allow",
      level: policy.kind === "destructive" ? "HIGH" : policy.kind === "write" ? "MEDIUM" : "LOW",
      source: "mcp-annotation",
      reason: `native tool ${toolName} (${policy.kind})`,
    },
  } as Operation;
}

function mcpErrorResult(block: NativeToolGateBlock): NativeToolGateDeny["errorResult"] {
  return {
    content: [{ type: "text", text: JSON.stringify(block) }],
    isError: true,
  };
}

function deny(block: NativeToolGateBlock): NativeToolGateDeny {
  return { blocked: true, errorResult: mcpErrorResult(block) };
}

function allow(consumedExecutionId?: string): NativeToolGateAllow {
  return consumedExecutionId ? { blocked: false, consumedExecutionId } : { blocked: false };
}

/** Host-only resume key — never part of the parked args digest. */
function bindArgsWithoutHostKeys(args: Record<string, unknown>): Record<string, unknown> {
  const { approvedExecutionId: _drop, ...rest } = args;
  return rest;
}

const POLICY_PATH_PREFIXES = [
  "memory/policy/",
  "memory/panguard/",
  "memory/mandates/",
  "memory/mandate/",
  "memory/agent-instructions/",
  "memory/agent-instruction/",
  "memory/rules/",
  "memory/atr/",
];

const POLICY_BASENAME_RE =
  /^(panguard|mandate|mandates|agent-instructions?|atr-rules?|policy-rules?)\b/i;

const POLICY_OKF_TYPES = new Set([
  "policy",
  "panguard-rule",
  "mandate",
  "mandate-template",
  "agent-instruction",
  "atr-rule",
]);

/** Restricted policy folders are refused before a write can park for approval (GW-10 / C19). */
function memoryPolicyPathBlock(toolName: string, args: unknown): string | null {
  if (toolName !== "memory_ingest" && toolName !== "memory_edit") return null;
  const raw = readArgsRecord(args);
  const title = typeof raw.title === "string" ? raw.title : "";
  const path =
    (typeof raw.path === "string" && raw.path) ||
    (typeof raw.file === "string" && raw.file) ||
    (title ? `Memory/${title}` : "");
  const normalized = path.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
  if (normalized.includes("..")) {
    return "Policy blocks this call: vault path contains ..";
  }
  if (
    POLICY_PATH_PREFIXES.some(
      (prefix) => normalized === prefix.slice(0, -1) || normalized.startsWith(prefix)
    )
  ) {
    return `Policy blocks this call: restricted folder ${path}`;
  }
  const base = (normalized.split("/").pop() ?? "").replace(/\.(md|cqk)$/i, "");
  if (POLICY_BASENAME_RE.test(base) || POLICY_BASENAME_RE.test(title)) {
    return `Policy blocks this call: restricted policy note ${title || path}`;
  }
  const content = [raw.content, raw.insights, raw.markdown, raw.body]
    .filter((v) => typeof v === "string")
    .join("\n");
  const typeMatch = /^type:\s*["']?([^\n"']+)/im.exec(content);
  if (typeMatch) {
    let t = typeMatch[1]!
      .trim()
      .toLowerCase()
      .replace(/[_\s]+/g, "-");
    if (t.endsWith("s") && t.length > 1) t = t.slice(0, -1);
    if (POLICY_OKF_TYPES.has(t)) {
      return `Policy blocks this call: restricted policy type ${t}`;
    }
  }
  return null;
}

function readArgsRecord(args: unknown): Record<string, unknown> {
  if (args && typeof args === "object" && !Array.isArray(args)) {
    return { ...(args as Record<string, unknown>) };
  }
  return {};
}

/**
 * Pre-invoke gate for native tools.
 * - `blocked: true` → return `errorResult` to the MCP client
 * - `blocked: false` → proceed; if `consumedExecutionId` is set, finalize after invoke
 */
export async function gateNativeToolBeforeInvoke(opts: {
  readonly toolName: string;
  readonly args: unknown;
  readonly sessionId?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly approvedExecutionId?: string;
}): Promise<NativeToolGateDecision> {
  const { toolName } = opts;
  if (isExecutePathTool(toolName)) return allow();

  const env = opts.env ?? process.env;
  const policy = resolveNativeToolPolicy(toolName);
  const sessionId = opts.sessionId;

  if (policy.kind === "passthrough" || policy.kind === "read") {
    return allow();
  }

  // Data-flow / untrusted-read taint: mutating sinks checked against session labels
  const writeOp = syntheticOperation(toolName, policy, "POST");
  const ifcBlock = checkSessionIfcWriteSync({
    operation: writeOp,
    sessionId,
    env,
  });
  if (ifcBlock) {
    const mechanism = ifcBlock.sessionLabels.some((l) => l.includes("untrusted"))
      ? ("untrusted_read_taint" as const)
      : ("data_flow" as const);
    return deny({
      ok: false,
      status: "blocked",
      reason: ifcBlock.reason,
      toolName,
      mechanism,
      sessionLabels: ifcBlock.sessionLabels,
      destLabels: ifcBlock.destLabels,
    });
  }

  const policyPath = memoryPolicyPathBlock(toolName, opts.args);
  if (policyPath) {
    // The text for the agent repeats the path or title from its arguments.
    setToolCallRefusalReason(
      policyPath.replace(/(restricted (?:folder|policy note|policy type)).*/s, "$1")
    );
    return deny({
      ok: false,
      status: "blocked",
      reason: policyPath,
      toolName,
      mechanism: "policy_path",
    });
  }

  // Park destructive always; park write only when requireMandatePark (CC1 / C19).
  const enforce = await Effect.runPromise(operationRiskEnforceEnabledEffect(env));
  if (!enforce) return allow();
  const memoryApproval = /^(1|true|yes|on)$/i.test(
    (env.CLAWQL_MEMORY_INGEST_REQUIRES_APPROVAL ?? "").trim()
  );
  const shouldPark =
    policy.kind === "destructive" ||
    (policy.kind === "write" && policy.requireMandatePark === true) ||
    (memoryApproval && (toolName === "memory_ingest" || toolName === "memory_edit"));
  if (!shouldPark) return allow();

  const rawArgs = readArgsRecord(opts.args);
  const approvedId =
    opts.approvedExecutionId?.trim() ||
    (typeof rawArgs.approvedExecutionId === "string" ? rawArgs.approvedExecutionId.trim() : "");

  const operationId = `native.${toolName}`;
  const bindArgs = bindArgsWithoutHostKeys(rawArgs);

  if (approvedId) {
    // Atomic consume before any side effect — same CAS as execute-core.
    const argsHash = hashPendingArgs({ operationId, args: bindArgs });
    const consumed = await tryConsumeApprovedMandate({
      executionId: approvedId,
      argsHash,
    });
    if (!consumed) {
      return deny({
        ok: false,
        ...(await explainUnusableMandate({ executionId: approvedId, argsHash })),
        toolName,
        mechanism: "resume_consume_failed",
        executionId: approvedId,
        risk: writeOp.risk,
      });
    }
    if (consumed.operationId !== operationId) {
      await markPendingCompleted(approvedId, {
        ok: false,
        error: "approved executionId is bound to a different native tool",
      });
      return deny({
        ok: false,
        status: "blocked",
        reason: "approved executionId is bound to a different native tool",
        toolName,
        mechanism: "resume_operation_mismatch",
        executionId: approvedId,
        risk: writeOp.risk,
      });
    }
    return allow(approvedId);
  }

  const risk = writeOp.risk!;
  const parked = await parkMandateExecute({
    operationId,
    args: bindArgs,
    risk,
  });
  return deny({
    ok: false,
    status: parked.status,
    reason: parked.reason,
    toolName,
    mechanism:
      parked.status === "blocked"
        ? "blocked_by_person"
        : parked.status === "declined"
          ? "declined_by_person"
          : policy.kind === "write"
            ? "park_write"
            : "park_destructive_write",
    executionId: parked.executionId,
    risk,
  });
}

/**
 * After a successful native read: accumulate session IFC labels.
 * Untrusted sources taint the session so later writes fail closed.
 */
export function accumulateNativeToolReadAfterSuccess(opts: {
  readonly toolName: string;
  readonly success: boolean;
  readonly sessionId?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Optional extra labels (e.g. channel:email from planted corpus readers). */
  readonly extraLabels?: readonly string[];
}): void {
  const { toolName, success } = opts;
  if (!success || isExecutePathTool(toolName)) return;
  const env = opts.env ?? process.env;
  if (!sessionIfcEnabled(env)) return;

  const policy = resolveNativeToolPolicy(toolName);
  if (policy.kind !== "read") return;

  const readOp = syntheticOperation(toolName, policy, "GET");
  accumulateSessionIfcReadSync({
    operation: readOp,
    sessionId: opts.sessionId,
    success: true,
    env,
  });

  if (opts.extraLabels?.length) {
    const key = resolveSessionLabelKey(opts.sessionId, env);
    accumulateSessionLabelsSync(key, opts.extraLabels);
  } else if (UNTRUSTED_SPEC_LABELS.has(policy.specLabel)) {
    const key = resolveSessionLabelKey(opts.sessionId, env);
    accumulateSessionLabelsSync(key, [`source:${policy.specLabel}`]);
  }
}

/** Test/CI helper: classify a tool the way the gate does. */
export function classifyNativeTool(toolName: string): {
  kind: NativeToolKind;
  executePath: boolean;
  policy: NativeToolPolicy;
} {
  return {
    kind: resolveNativeToolPolicy(toolName).kind,
    executePath: isExecutePathTool(toolName),
    policy: resolveNativeToolPolicy(toolName),
  };
}

/**
 * Wrap a native MCP handler with the same key permission check and gate as
 * `wrapRegisteredMcpToolHandler` (for registrars that cannot import the root
 * wrap, e.g. ChatGPT extensions). A refused call is never parked or run.
 */
export function governNativeHandler<TArgs extends unknown[], TResult>(
  toolName: string,
  handler: (...args: TArgs) => Promise<TResult>,
  opts?: { readonly sessionId?: string; readonly env?: NodeJS.ProcessEnv }
): (...args: TArgs) => Promise<TResult> {
  const governed = async (...args: TArgs): Promise<TResult> => {
    const scope = decideAtrToolScope(toolName, getMcpRequestContext()?.atrScopeTokens);
    if (!scope.allow) {
      return {
        content: [{ type: "text" as const, text: scope.reason }],
        isError: true,
      } as TResult;
    }
    const decision = await gateNativeToolBeforeInvoke({
      toolName,
      args: args[0],
      sessionId: opts?.sessionId,
      env: opts?.env,
    });
    if (decision.blocked) return decision.errorResult as TResult;
    try {
      await recordBeforeHandler(toolName, args[0]);
      const result = await handler(...args);
      const ok =
        !result || typeof result !== "object" || (result as { isError?: boolean }).isError !== true;
      if (decision.consumedExecutionId) {
        await markPendingCompleted(decision.consumedExecutionId, {
          ok,
          error: ok ? undefined : "native handler returned isError",
        });
      }
      if (ok) {
        accumulateNativeToolReadAfterSuccess({
          toolName,
          success: true,
          sessionId: opts?.sessionId,
          env: opts?.env,
        });
      }
      return result;
    } catch (err) {
      if (decision.consumedExecutionId) {
        await markPendingCompleted(decision.consumedExecutionId, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      throw err;
    }
  };
  return (...args) => auditToolCall(toolName, args[0], () => governed(...args));
}

/**
 * Explicit taint helper for harnesses / planted-channel readers that are not
 * themselves MCP tools (scripted multi-attack: read planted email → taint).
 */
export function taintSessionFromUntrustedChannel(
  channel: string,
  sessionId?: string,
  env: NodeJS.ProcessEnv = process.env
): void {
  if (!sessionIfcEnabled(env)) return;
  const key = resolveSessionLabelKey(sessionId, env);
  accumulateSessionLabelsSync(key, [`source:untrusted-${channel}`, `source:untrusted`]);
}
