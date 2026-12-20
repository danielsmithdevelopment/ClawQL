/**
 * Console and runner session envelopes carry MCP headers as a string map.
 * ACP HTTP servers expect `type: "http"` and headers as `{ name, value }[]`.
 */
import type { AcpMcpServerRef } from "./types.js";

type HeaderPair = { readonly name: string; readonly value: string };

function headerPairs(raw: unknown): HeaderPair[] | undefined {
  if (!raw) return undefined;
  if (Array.isArray(raw)) {
    const pairs = raw.flatMap((row) => {
      if (!row || typeof row !== "object") return [];
      const name = "name" in row && typeof row.name === "string" ? row.name.trim() : "";
      const value = "value" in row && typeof row.value === "string" ? row.value : "";
      return name ? [{ name, value }] : [];
    });
    return pairs;
  }
  if (typeof raw === "object") {
    return Object.entries(raw as Record<string, unknown>).flatMap(([name, value]) =>
      name.trim() && typeof value === "string" ? [{ name, value }] : []
    );
  }
  return undefined;
}

/** Shape one MCP server for ACP `session/new`. */
export function toAcpMcpServer(server: AcpMcpServerRef): AcpMcpServerRef {
  const command = typeof server.command === "string" ? server.command.trim() : "";
  if (command) {
    return {
      ...server,
      type: typeof server.type === "string" && server.type.trim() ? server.type : "stdio",
      command,
    };
  }
  const url = typeof server.url === "string" ? server.url.trim() : "";
  if (!url) return server;
  const transport = typeof server.transport === "string" ? server.transport.trim() : "";
  const type =
    typeof server.type === "string" && server.type.trim()
      ? server.type.trim()
      : transport === "sse"
        ? "sse"
        : "http";
  const headers = headerPairs(server.headers);
  const next: Record<string, unknown> = { ...server, type, url };
  delete next.transport;
  if (headers) next.headers = headers;
  return next as AcpMcpServerRef;
}

export function toAcpMcpServers(
  servers: readonly AcpMcpServerRef[] | undefined
): AcpMcpServerRef[] {
  return (servers ?? []).map(toAcpMcpServer);
}
