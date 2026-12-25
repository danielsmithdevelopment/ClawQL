/**
 * One check for every MCP tool that can send session text outside this process.
 * Local reads stay allowed so a session can still open the note it already holds.
 */
import {
  decideDocumentRelease,
  destinationFromAiProvider,
  getMcpRequestContext,
  isDocumentNote,
  loadDocumentDataPolicyEffect,
  tenantScopedSessionId,
} from "clawql-core";
import { Effect } from "effect";

export const LOCAL_ONLY_OUTBOUND_ERROR =
  "This session read local-only document text, so calls that send data outside are refused.";

const LOCAL_READ_TOOLS = new Set([
  "search",
  "docs_search",
  "cache",
  "audit",
  "skills_list",
  "skills_get",
  "memory_recall",
  "memory_edit",
  "memory_ingest",
  "read_around",
  "console_link",
  "clawql_settings_read",
  "clawql_mentions_search",
  "clawql_console",
  "agent_chat_list_threads",
  "agent_chat_wait_child",
]);

export function toolMaySendDataOut(toolName: string): boolean {
  if (LOCAL_READ_TOOLS.has(toolName)) return false;
  if (toolName.startsWith("search_") || toolName.startsWith("skills_")) return false;
  if (toolName.startsWith("inspect_")) return false;
  return true;
}

export async function sessionBlocksOutboundTools(): Promise<boolean> {
  const mcpCtx = getMcpRequestContext();
  const sessionId = tenantScopedSessionId(mcpCtx);
  if (!sessionId) return false;
  const { getSessionLabelsSync } = await import("clawql-api");
  const labelList = [...getSessionLabelsSync(sessionId)];
  const policy = await Effect.runPromise(
    loadDocumentDataPolicyEffect({
      orgId: mcpCtx?.orgId ?? mcpCtx?.tenantId,
    })
  );
  const destination = destinationFromAiProvider(mcpCtx?.aiProvider);
  const documentSession = isDocumentNote({ labels: labelList });
  return (
    labelList.some((label) => label.trim().toLowerCase() === "data:local-only") ||
    (documentSession && policy.documents !== "cloud_allowed") ||
    (documentSession &&
      destination.kind === "third-party" &&
      !!destination.provider &&
      !decideDocumentRelease({
        policy,
        labels: labelList,
        isDocument: true,
        destination,
      }).release)
  );
}
