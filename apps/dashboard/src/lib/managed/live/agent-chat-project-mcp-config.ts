/**
 * Stored shape for per-repository MCP servers and skill paths.
 * Kept separate from the registry module to avoid an import cycle.
 */

export const PROJECT_MCP_MAX_SERVERS = 8;
export const PROJECT_MCP_MAX_SKILL_PATHS = 16;
export const PROJECT_MCP_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

const PROJECT_MCP_COMMAND_LIMIT = 500;
const PROJECT_MCP_SHELL_METACHARACTERS = /[|&;<>$`(){}[\]!*?#~\\\n\r]/;

/**
 * Customer MCP commands are argv only. The program must be a PATH name.
 * Shell pipelines and metacharacters are refused.
 */
export function parseProjectMcpCommand(raw: string): {
  readonly command: string;
  readonly args: readonly string[];
} {
  const command = raw.trim();
  if (!command) {
    throw new Error("MCP command is required.");
  }
  if (command.length > PROJECT_MCP_COMMAND_LIMIT) {
    throw new Error("MCP command is too long.");
  }
  if (PROJECT_MCP_SHELL_METACHARACTERS.test(command) || command.includes("|")) {
    throw new Error(
      "MCP command must be a program and arguments. Shell pipelines and shell metacharacters are refused."
    );
  }
  const argv = command.split(/\s+/).filter((part) => part.length > 0);
  const binary = argv[0] ?? "";
  if (
    !binary ||
    binary.includes("/") ||
    binary.includes("\\") ||
    binary === "." ||
    binary === ".."
  ) {
    throw new Error("MCP command must name a program on PATH.");
  }
  if (!/^[A-Za-z0-9._+-]+$/.test(binary)) {
    throw new Error("MCP command must name a program on PATH.");
  }
  return { command, args: argv.slice(1) };
}

export type AgentChatProjectMcpServer = {
  readonly name: string;
  readonly url: string | null;
  readonly command: string | null;
};

export function normalizeProjectMcpServers(raw: unknown): AgentChatProjectMcpServer[] {
  if (!Array.isArray(raw)) return [];
  const out: AgentChatProjectMcpServer[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (out.length >= PROJECT_MCP_MAX_SERVERS) break;
    const normalized = normalizeOneProjectMcpServer(item);
    if (!normalized) continue;
    const key = normalized.name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
  }
  return out;
}

export function normalizeSkillPathList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (out.length >= PROJECT_MCP_MAX_SKILL_PATHS) break;
    if (typeof item !== "string") continue;
    const path = item.trim();
    if (!path || path.length > 500 || path.includes("\0")) continue;
    if (seen.has(path)) continue;
    seen.add(path);
    out.push(path);
  }
  return out;
}

export function parseProjectMcpServersInput(raw: unknown): AgentChatProjectMcpServer[] {
  if (raw == null) return [];
  if (!Array.isArray(raw)) {
    throw new Error("mcpServers must be a list.");
  }
  if (raw.length > PROJECT_MCP_MAX_SERVERS) {
    throw new Error(`At most ${PROJECT_MCP_MAX_SERVERS} MCP servers can be stored.`);
  }
  const out: AgentChatProjectMcpServer[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (item && typeof item === "object" && "name" in item) {
      const rawName = String((item as { name?: unknown }).name ?? "")
        .trim()
        .toLowerCase();
      if (rawName === "clawql") {
        throw new Error("The name clawql is reserved for the Ontologiql gateway.");
      }
    }
    if (item && typeof item === "object" && "command" in item) {
      const commandRaw = String((item as { command?: unknown }).command ?? "").trim();
      const urlRaw = String((item as { url?: unknown }).url ?? "").trim();
      if (commandRaw && !urlRaw) {
        parseProjectMcpCommand(commandRaw);
      }
    }
    const normalized = normalizeOneProjectMcpServer(item);
    if (!normalized) {
      throw new Error("Each MCP server needs a name and either a URL or a command.");
    }
    const key = normalized.name.toLowerCase();
    if (seen.has(key)) {
      throw new Error(`Duplicate MCP server name: ${normalized.name}`);
    }
    seen.add(key);
    out.push(normalized);
  }
  return out;
}

export function parseSkillPathListInput(raw: unknown, label: string): string[] {
  if (raw == null) return [];
  if (!Array.isArray(raw)) {
    throw new Error(`${label} must be a list.`);
  }
  if (raw.length > PROJECT_MCP_MAX_SKILL_PATHS) {
    throw new Error(`At most ${PROJECT_MCP_MAX_SKILL_PATHS} ${label} can be stored.`);
  }
  return normalizeSkillPathList(raw);
}

function normalizeOneProjectMcpServer(raw: unknown): AgentChatProjectMcpServer | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  const name = typeof row.name === "string" ? row.name.trim() : "";
  if (!PROJECT_MCP_NAME_RE.test(name) || name.toLowerCase() === "clawql") return null;
  const urlRaw = typeof row.url === "string" ? row.url.trim() : "";
  const commandRaw = typeof row.command === "string" ? row.command.trim() : "";
  if (urlRaw && commandRaw) return null;
  if (urlRaw) {
    const url = normalizeHttpUrl(urlRaw);
    if (!url) return null;
    return { name, url, command: null };
  }
  if (commandRaw) {
    try {
      const parsed = parseProjectMcpCommand(commandRaw);
      return { name, url: null, command: parsed.command };
    } catch {
      return null;
    }
  }
  return null;
}

function normalizeHttpUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username || url.password) return null;
    return url.toString();
  } catch {
    return null;
  }
}
