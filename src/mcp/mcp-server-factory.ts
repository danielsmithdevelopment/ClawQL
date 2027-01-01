import { auditToolCall, rememberToolNames } from "clawql-api";
import type { Implementation } from "@modelcontextprotocol/sdk/types.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { finishBeforeProcessStop } from "clawql-core";
import { ensureClawqlApi } from "../composition/clawql-api-adapters.js";
import { assertNonnegotiableMcpToolsRegistered } from "./mcp-nonnegotiable-tools.js";
import { NPM_PACKAGE_VERSION } from "../host/npm-version.js";
import { registerTools, wireOptionalToolDeps } from "./tools.js";
import { warnUnmatchedBlockingHooks } from "./warn-unmatched-blocking-hooks.js";

const DEFAULT_INFO: Implementation = {
  name: "clawql-mcp",
  version: NPM_PACKAGE_VERSION,
};

type RequestHandler = (...args: unknown[]) => unknown;

/**
 * A tool call goes on when its client hangs up, but no request is open for it any more.
 * Without this, a stop would cut off an approved write halfway. The SDK has no hook around
 * the handler that `registerTool` installs, hence the access to its handlers.
 */
function finishToolCallsBeforeStop({ server }: McpServer): void {
  const handlers = (server as unknown as { _requestHandlers?: Map<string, RequestHandler> })
    ._requestHandlers;
  const handle = handlers?.get("tools/call");
  if (!handlers || !handle) throw new Error("MCP SDK: no tools/call handler to wait for at stop");
  handlers.set("tools/call", (...args) =>
    finishBeforeProcessStop(Promise.resolve(handle(...args)))
  );
}

/**
 * Sync construction — Core tools only unless {@link wireOptionalToolDeps} already ran.
 * Prefer {@link createRegisteredMcpServerAsync} for production (loads optional packages lazily).
 */
type CallToolHandler = (
  request: { readonly params: { readonly name: string; readonly arguments?: unknown } },
  extra: unknown
) => Promise<unknown>;

/**
 * Open the audit record where the server receives a call. That also covers calls that never
 * reach a handler: unknown tools, invalid arguments, and tools registered without a wrapper.
 */
function auditEveryToolCall(server: McpServer): void {
  const handlers = (
    server.server as unknown as { readonly _requestHandlers: Map<string, CallToolHandler> }
  )._requestHandlers;
  const handle = handlers.get("tools/call");
  if (!handle) throw new Error("The MCP server has no tools/call handler to audit");
  const { _registeredTools: registered } = server as unknown as {
    readonly _registeredTools: Readonly<Record<string, unknown>>;
  };
  rememberToolNames(Object.keys(registered));
  handlers.set("tools/call", (request, extra) =>
    auditToolCall(request.params.name, request.params.arguments, () => handle(request, extra), {
      from: "server",
      isTool: Object.hasOwn(registered, request.params.name),
    })
  );
}

export function createRegisteredMcpServer(serverInfo: Implementation = DEFAULT_INFO): McpServer {
  const server = new McpServer(serverInfo);
  registerTools(server);
  finishToolCallsBeforeStop(server);
  assertNonnegotiableMcpToolsRegistered(server);
  warnUnmatchedBlockingHooks(server);
  auditEveryToolCall(server);
  return server;
}

/** Production path — dynamic plugin composition + lazy optional tool packages (§11.1). */
export async function createRegisteredMcpServerAsync(
  serverInfo: Implementation = DEFAULT_INFO
): Promise<McpServer> {
  await ensureClawqlApi();
  await wireOptionalToolDeps();
  return createRegisteredMcpServer(serverInfo);
}
