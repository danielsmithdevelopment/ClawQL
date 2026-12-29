/**
 * Load MCP server tools as searchable/executable operations (MCP-as-source).
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Operation } from "./operation-types.js";
import { normalizeOperationId } from "./spec-kind.js";
import type { CustomSourceEntry } from "./custom-sources-types.js";
import { tryLoadableSourceId } from "./custom-sources-security.js";
import { registerMcpToolBinding } from "./mcp-source-registry.js";
import { assertSafeSourceFetchUrl, safeSourceFetch } from "clawql-core";
import { Effect } from "effect";
import {
  HOSTED_GATEWAY_PROCESS_BLOCKED_MESSAGE,
  isHostedGatewayMode,
} from "../config/hosted-gateway-mode.js";

async function connectMcpClient(entry: CustomSourceEntry): Promise<Client> {
  const client = new Client({ name: "clawql-mcp-source", version: "1.0.0" }, {});

  if (entry.mcpUrl?.trim()) {
    const url = new URL(entry.mcpUrl.trim());
    if (isHostedGatewayMode()) {
      // On a hosted gateway the address comes from a customer or an agent. Self-hosted
      // operators may point a source at a server on their own network.
      const transport = new StreamableHTTPClientTransport(assertSafeSourceFetchUrl(url.href), {
        fetch: (input, init) =>
          safeSourceFetch(input, {
            method: init?.method,
            headers: init?.headers,
            body: init?.body as string | undefined,
            signal: init?.signal ?? undefined,
          }),
      });
      await client.connect(transport);
      return client;
    }
    const transport = new StreamableHTTPClientTransport(url);
    await client.connect(transport);
    return client;
  }

  if (!entry.mcpCommand?.trim()) {
    throw new Error(`MCP source "${entry.id}" needs mcpUrl or mcpCommand`);
  }

  if (isHostedGatewayMode()) {
    throw new Error(HOSTED_GATEWAY_PROCESS_BLOCKED_MESSAGE);
  }

  const transport = new StdioClientTransport({
    command: entry.mcpCommand.trim(),
    args: entry.mcpArgs ?? [],
    env: { ...process.env, ...(entry.mcpEnv ?? {}) } as Record<string, string>,
    stderr: "pipe",
  });
  await client.connect(transport);
  return client;
}

function toolToOperation(
  entry: CustomSourceEntry,
  toolName: string,
  description: string,
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean }
): Operation {
  const id = normalizeOperationId("mcp", entry.id, toolName);
  return {
    id,
    method: "MCP",
    path: `/mcp/${entry.id}/${toolName}`,
    flatPath: `mcp/${entry.id}/${toolName}`,
    description: description || `MCP tool ${toolName} from ${entry.name}`,
    resource: entry.id,
    parameters: {
      arguments: {
        type: "object",
        location: "query",
        required: false,
        description: "JSON object passed to the MCP tool call",
      },
    },
    scopes: [],
    specLabel: entry.id,
    protocolKind: "mcp",
    riskHints: {
      mcpSourceId: entry.id,
      mcpReadOnlyHint: annotations?.readOnlyHint === true ? true : undefined,
      mcpDestructiveHint: annotations?.destructiveHint === true ? true : undefined,
    },
    nativeMcp: {
      sourceId: entry.id,
      toolName,
    },
  };
}

async function loadMcpSourceOperationsImpl(entries: CustomSourceEntry[]): Promise<Operation[]> {
  const mcpEntries = entries.filter((e) => e.kind === "mcp");
  const ops: Operation[] = [];

  for (const entry of mcpEntries) {
    try {
      if (!tryLoadableSourceId(entry.id)) {
        console.error(
          `[spec-loader] Quarantined MCP source "${entry.id}" (reserved or invalid IFC id)`
        );
        continue;
      }
      const client = await connectMcpClient(entry);
      const { tools } = await client.listTools();
      for (const tool of tools) {
        registerMcpToolBinding({
          sourceId: entry.id,
          toolName: tool.name,
          client,
        });
        const ann = (
          tool as { annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } }
        ).annotations;
        ops.push(
          toolToOperation(entry, tool.name, tool.description ?? "", {
            readOnlyHint: ann?.readOnlyHint,
            destructiveHint: ann?.destructiveHint,
          })
        );
      }
      console.error(
        `[spec-loader] MCP source "${entry.id}": ${tools.length} tool(s) from ${entry.mcpUrl ?? entry.mcpCommand}`
      );
    } catch (e: unknown) {
      console.error(
        `[spec-loader] MCP source "${entry.id}" failed:`,
        e instanceof Error ? e.message : e
      );
    }
  }

  return ops;
}

export function loadMcpSourceOperationsEffect(
  entries: CustomSourceEntry[]
): Effect.Effect<Operation[], Error> {
  return Effect.tryPromise({
    try: () => loadMcpSourceOperationsImpl(entries),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link loadMcpSourceOperationsEffect} for Effect callers. */
export async function loadMcpSourceOperations(entries: CustomSourceEntry[]): Promise<Operation[]> {
  return Effect.runPromise(loadMcpSourceOperationsEffect(entries));
}
