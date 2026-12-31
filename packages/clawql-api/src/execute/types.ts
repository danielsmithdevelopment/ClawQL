import type { PendingRequester } from "../pending/pending-execution-types.js";
import type { McpRequestContext } from "clawql-core";

export type McpTextContent = { type: "text"; text: string };

export type ExecuteClawqlOperationParams = {
  operationId: string;
  args: Record<string, unknown>;
  fields?: readonly string[];
  /**
   * Optional JMESPath applied server-side after the provider response and before
   * `fields` projection. See {@link ./where-filter.js}.
   */
  where?: string;
  /**
   * After `clawql resume` / MCP `resume` approves a parked mandate call, pass the
   * pending `executionId` so execute may run that exact payload once.
   */
  approvedExecutionId?: string;
  /**
   * Optional MCP / API session id for session IFC (`CLAWQL_ENABLE_SESSION_IFC`).
   * When omitted, {@link ../ifc/session-label-store.js} resolves
   * `CLAWQL_SESSION_ID` / API key id.
   */
  sessionId?: string;
  /**
   * Managed org / tenant id from verified MCP claims. Hosts inject this so
   * execute can restore request ALS when Effect fibers drop AsyncLocalStorage.
   * Never decoded from agent-supplied MCP `execute` arguments.
   */
  tenantId?: string;
  /** Who asks, from the verified session, for a call that has to wait for approval. */
  requester?: PendingRequester;
  /** Host hook, awaited directly before the operation runs. If it rejects, nothing runs. */
  beforeRun?: () => Promise<void>;
  /**
   * The verified context of the MCP request, read before the first async step. Never take it from
   * the current AsyncLocalStorage inside an Effect: another request's can be current there.
   */
  requestContext?: McpRequestContext;
  /** Pending-execution home override (non-default CLAWQL_HOME stores). */
  home?: string;
};

export type ExecuteOperationResult = { ok: true; data: unknown } | { ok: false; error: string };

/** Minimal operation shape for the execute pipeline (mirrors `src/operation-types.ts`). */
export type ExecuteOperation = {
  id: string;
  specIndex?: number;
  specLabel?: string;
  protocolKind?: "openapi" | "graphql" | "grpc" | "mcp" | "cli";
  requestBody?: string;
  requestBodyContentType?: string;
  nativeGraphQL?: {
    sourceLabel: string;
    operationType: "query" | "mutation";
    fieldName: string;
  };
  nativeGrpc?: {
    sourceLabel: string;
    clientKey: string;
    rpcName: string;
  };
  nativeMcp?: {
    sourceId: string;
    toolName: string;
  };
  nativeCli?: {
    sourceId: string;
    command: string;
    args: string[];
    env: Record<string, string>;
  };
};
