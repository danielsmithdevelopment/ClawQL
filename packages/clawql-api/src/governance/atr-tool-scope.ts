/**
 * Map MCP tool names to ATR scope families (audit Pass 2 S3 / T3).
 * Virtual keys carry execute/search/memory; a narrow `core` allowlist covers
 * session utilities every non-empty scope may use.
 */

export type AtrToolScopeDecision =
  { readonly allow: true } | { readonly allow: false; readonly reason: string };

/** Explicit always-allowed core tools (audit T3 — not every read/passthrough). */
const CORE_TOOL_NAMES = new Set([
  "cache",
  "docs_search",
  "audit",
  "resume",
  "console_link",
  // Fixed section names and a link, like console_link.
  "clawql_console",
  // Three display preferences of the key's own user. Changing them needs execute.
  "clawql_settings_read",
]);

/** ChatGPT tools whose name does not say which permission their result or effect needs. */
const CHATGPT_TOOL_FAMILY: ReadonlyMap<string, string> = new Map([
  ["clawql_settings_update", "execute"],
  // The list belongs to the person, not the key, so it can hold calls made with their other keys.
  ["clawql_evidence", "execute"],
  ["clawql_mentions_search", "memory"],
  ["clawql_open_file", "memory"],
]);

/**
 * Resolve the ATR family for a tool name.
 * - execute / proxy_call → execute
 * - search → search
 * - memory_* / read_around → memory (vault note companions)
 * - ChatGPT extension tools → {@link CHATGPT_TOOL_FAMILY} or core
 * - data_* → data
 * - document tools → documents
 * - web_* → web
 * - narrow core allowlist → core
 * - otherwise the tool name itself
 */
export function atrScopeFamilyForTool(toolName: string): string {
  if (toolName === "execute" || toolName.startsWith("execute_") || toolName === "proxy_call") {
    return "execute";
  }
  if (toolName === "search" || toolName.startsWith("search_")) {
    return "search";
  }
  if (toolName.startsWith("memory_") || toolName === "read_around") {
    return "memory";
  }
  const chatgptFamily = CHATGPT_TOOL_FAMILY.get(toolName);
  if (chatgptFamily) return chatgptFamily;
  if (toolName.startsWith("data_") || toolName === "clawql_sql") {
    return "data";
  }
  if (
    toolName.startsWith("inspect_") ||
    toolName.startsWith("extract_") ||
    toolName.startsWith("convert_") ||
    toolName.startsWith("classify_") ||
    toolName.startsWith("langextract") ||
    toolName === "ingest_external_knowledge"
  ) {
    return "documents";
  }
  if (toolName.startsWith("web_")) {
    return "web";
  }
  if (CORE_TOOL_NAMES.has(toolName) || toolName.startsWith("skills_")) {
    return "core";
  }
  if (toolName.startsWith("agent_chat_")) {
    return "agent_chat";
  }
  return toolName;
}

/**
 * @param tokens - undefined = no ATR context (stdio / unscoped host) → allow;
 *   [] = authenticated with empty scope → deny;
 *   includes `*` → allow all;
 *   otherwise family / tool name / implicit `core` for any non-empty scope.
 */
export function decideAtrToolScope(
  toolName: string,
  tokens: readonly string[] | undefined
): AtrToolScopeDecision {
  if (tokens === undefined) return { allow: true };
  if (tokens.includes("*")) return { allow: true };
  if (tokens.length === 0) {
    return {
      allow: false,
      reason: `Tool "${toolName}" refused: authenticated session has empty ATR scope`,
    };
  }
  const family = atrScopeFamilyForTool(toolName);
  if (tokens.includes(family) || tokens.includes(toolName)) return { allow: true };
  if (family === "core") return { allow: true };
  // Agent Chat turn tokens carry execute/search/memory. Handlers still require tokenUse.
  if (
    family === "agent_chat" &&
    tokens.includes("execute") &&
    tokens.includes("search") &&
    tokens.includes("memory")
  ) {
    return { allow: true };
  }
  return {
    allow: false,
    reason: `Tool "${toolName}" is outside session ATR scope [${tokens.join(", ")}]`,
  };
}
