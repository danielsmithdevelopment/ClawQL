/**
 * Load WebMCP page tools as searchable/executable operations (WebMCP-as-source).
 * Pages register tools via `navigator.modelContext.registerTool()`; Core discovers
 * them over CDP and proxies execute calls back into the browser.
 *
 * @see https://webmachinelearning.github.io/webmcp/
 */

import { assertSafeSourceFetchUrlResolvedEffect } from "clawql-core";
import { Effect } from "effect";
import { isHostedGatewayMode } from "../config/hosted-gateway-mode.js";
import type { Operation } from "./operation-types.js";
import { normalizeOperationId } from "./spec-kind.js";
import type { CustomSourceEntry } from "./custom-sources-types.js";
import { tryLoadableSourceId } from "./custom-sources-security.js";
import {
  discoverWebmcpToolsEffect,
  openWebmcpPageSessionEffect,
  resolveWebmcpCdpUrl,
} from "../webmcp/webmcp-browser.js";
import { registerWebmcpSourceBinding } from "./webmcp-source-registry.js";

function toolToOperation(
  entry: CustomSourceEntry,
  toolName: string,
  description: string
): Operation {
  const id = normalizeOperationId("webmcp", entry.id, toolName);
  return {
    id,
    method: "WEBMCP",
    path: `/webmcp/${entry.id}/${toolName}`,
    flatPath: `webmcp/${entry.id}/${toolName}`,
    description: description || `WebMCP tool ${toolName} from ${entry.name}`,
    resource: entry.id,
    parameters: {
      arguments: {
        type: "object",
        location: "query",
        required: false,
        description: "JSON object passed to the page WebMCP tool",
      },
    },
    scopes: [],
    specLabel: entry.id,
    protocolKind: "webmcp",
    nativeWebmcp: {
      sourceId: entry.id,
      toolName,
      pageUrl: entry.url?.trim() ?? entry.webmcpPageUrl?.trim() ?? "",
    },
  };
}

function loadWebmcpSourceOperationsEffect(
  entries: CustomSourceEntry[]
): Effect.Effect<Operation[], Error> {
  return Effect.gen(function* () {
    const webmcpEntries = entries.filter((e) => e.kind === "webmcp");
    const ops: Operation[] = [];

    for (const entry of webmcpEntries) {
      if (!tryLoadableSourceId(entry.id)) {
        console.error(
          `[spec-loader] Quarantined WebMCP source "${entry.id}" (reserved or invalid IFC id)`
        );
        continue;
      }
      const pageUrl = entry.url?.trim() || entry.webmcpPageUrl?.trim();
      if (!pageUrl) {
        console.error(`[spec-loader] WebMCP source "${entry.id}" skipped: missing page URL`);
        continue;
      }

      if (isHostedGatewayMode()) {
        const allowed = yield* Effect.result(assertSafeSourceFetchUrlResolvedEffect(pageUrl));
        if (allowed._tag === "Failure") {
          console.error(
            `[spec-loader] WebMCP source "${entry.id}" refused:`,
            allowed.failure.message
          );
          continue;
        }
      }

      const cdpUrl = resolveWebmcpCdpUrl(entry.webmcpCdpUrl);
      const readyMs = entry.webmcpReadyMs ?? 2_000;

      const sessionResult = yield* Effect.result(
        openWebmcpPageSessionEffect({ cdpUrl, pageUrl, readyMs })
      );
      if (sessionResult._tag === "Failure") {
        console.error(
          `[spec-loader] WebMCP source "${entry.id}" connect failed:`,
          sessionResult.failure.message
        );
        continue;
      }

      const session = sessionResult.success;
      const toolsResult = yield* Effect.result(discoverWebmcpToolsEffect(session));
      if (toolsResult._tag === "Failure") {
        console.error(
          `[spec-loader] WebMCP source "${entry.id}" discovery failed:`,
          toolsResult.failure.message
        );
        yield* Effect.tryPromise({
          try: () => session.close(),
          catch: () => new Error("close failed"),
        }).pipe(Effect.catch(() => Effect.void));
        continue;
      }

      const tools = toolsResult.success;
      registerWebmcpSourceBinding({
        sourceId: entry.id,
        pageUrl,
        cdpUrl,
        session,
      });

      for (const tool of tools) {
        ops.push(toolToOperation(entry, tool.name, tool.description || tool.title || ""));
      }

      console.error(
        `[spec-loader] WebMCP source "${entry.id}": ${tools.length} tool(s) from ${pageUrl} via ${cdpUrl}`
      );
    }

    return ops;
  });
}

/** Load WebMCP page tools into the operation index (async host boundary). */
export async function loadWebmcpSourceOperations(
  entries: CustomSourceEntry[]
): Promise<Operation[]> {
  return Effect.runPromise(loadWebmcpSourceOperationsEffect(entries));
}
