/**
 * Shared operation shape for Discovery-derived and native OpenAPI specs.
 */

import type { OperationRisk, OperationRiskHints } from "../risk/operation-risk-types.js";

/** Set on `Operation.requestBody` when the spec uses an inline JSON schema (no `components/schemas` ref). */
export const INLINE_OPENAPI_REQUEST_BODY = "__clawql_inline_request_body__";

/** Execution path for merged operations (defaults to OpenAPI-derived REST / in-process GraphQL-from-OAI). */
export type ProtocolKind = "openapi" | "graphql" | "grpc" | "mcp" | "cli" | "webmcp";

export interface Operation {
  id: string;
  method: string;
  path: string;
  flatPath: string;
  description: string;
  resource: string;
  parameters: Record<string, ParameterInfo>;
  scopes: string[];
  requestBody?: string;
  /** Selected OpenAPI requestBody media type (e.g. multipart/form-data); drives REST `execute` body encoding. */
  requestBodyContentType?: string;
  responseBody?: string;
  /**
   * When multiple specs are loaded, index into `LoadedSpec.openapis` for this operation.
   */
  specIndex?: number;
  /** Short label for search results, e.g. `compute-v1`. */
  specLabel?: string;
  /**
   * Spec-derived risk (set at load). Surfaced in `search` and `execute` refusals.
   * @see docs/specs/risk/operation-risk-from-spec-v0.1.md
   */
  risk?: OperationRisk;
  /** Load-time hints for the risk classifier (MCP annotations, gRPC side-effect markers). */
  riskHints?: OperationRiskHints;
  /**
   * When set, `execute` uses this path instead of OpenAPI→GraphQL or REST.
   * Omitted or `openapi` keeps legacy behavior.
   */
  protocolKind?: ProtocolKind;
  /** Added by someone as a source, so its address is not one of the bundled providers'. */
  customSource?: boolean;
  /** An added source whose name a built-in or loaded provider also has. */
  sharesNameWithProvider?: boolean;
  /** Native GraphQL root field (HTTP introspection + HTTP execute). */
  nativeGraphQL?: {
    sourceLabel: string;
    operationType: "query" | "mutation";
    fieldName: string;
  };
  /** Native gRPC unary RPC from a loaded proto. */
  nativeGrpc?: {
    sourceLabel: string;
    /** Registry key for the shared `grpc.Client` (`${label}::${fqServiceName}`). */
    clientKey: string;
    /** Method name on the service client (camelCase RPC name). */
    rpcName: string;
  };
  /** Proxied MCP tool from a user-added MCP source. */
  nativeMcp?: {
    sourceId: string;
    toolName: string;
  };
  /** Subprocess CLI wrapper from a user-added CLI source. */
  nativeCli?: {
    sourceId: string;
    command: string;
    args: string[];
    env: Record<string, string>;
  };
  /** Proxied WebMCP tool from a page registered via navigator.modelContext. */
  nativeWebmcp?: {
    sourceId: string;
    toolName: string;
    pageUrl: string;
  };
}

export interface ParameterInfo {
  type: string;
  location: "path" | "query";
  required: boolean;
  description: string;
}
