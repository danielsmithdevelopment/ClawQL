/**
 * Per-repository MCP servers and skill paths for Agent Chat (P12).
 *
 * An org admin records these on the repository registry. Commands and paths
 * are never read from the checkout. Customer-attached MCP servers stay
 * Outside gateway unless their traffic actually passes through the ClawQL
 * gateway. This slice does not proxy customer servers, so they are labeled
 * Outside gateway.
 */
import { realpath } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";

import type { AcpMcpServerRef } from "clawql-agents";
import { Effect } from "effect";

import { isPathContained } from "@/lib/managed/live/agent-chat-workspace-invariant";
import type { AgentChatMcpInjection } from "@/lib/managed/live/agent-chat-mcp-inject";
import {
  parseProjectMcpCommand,
  type AgentChatProjectMcpServer,
} from "@/lib/managed/live/agent-chat-project-mcp-config";
import {
  findAgentChatRegisteredRepositoryByFullNameEffect,
  getAgentChatRegisteredRepositoryEffect,
  type AgentChatRegisteredRepository,
} from "@/lib/managed/live/agent-chat-repository-registry";

export {
  PROJECT_MCP_MAX_SERVERS,
  PROJECT_MCP_MAX_SKILL_PATHS,
  PROJECT_MCP_NAME_RE,
  normalizeProjectMcpServers,
  normalizeSkillPathList,
  parseProjectMcpCommand,
  parseProjectMcpServersInput,
  parseSkillPathListInput,
  type AgentChatProjectMcpServer,
} from "@/lib/managed/live/agent-chat-project-mcp-config";

export type AgentChatProjectMcpConfig = {
  readonly mcpServers: readonly AgentChatProjectMcpServer[];
  readonly skillPaths: readonly string[];
  readonly skillAllowlist: readonly string[];
};

export type AgentChatResolvedProjectTurn = {
  readonly servers: readonly AcpMcpServerRef[];
  readonly additionalDirectories: readonly string[];
  readonly customerNotes: readonly string[];
  readonly skillNotes: readonly string[];
};

export function emptyProjectMcpConfig(): AgentChatProjectMcpConfig {
  return { mcpServers: [], skillPaths: [], skillAllowlist: [] };
}

export function projectMcpConfigFromRepository(
  row: AgentChatRegisteredRepository | null | undefined
): AgentChatProjectMcpConfig {
  if (!row) return emptyProjectMcpConfig();
  return {
    mcpServers: row.mcpServers,
    skillPaths: row.skillPaths,
    skillAllowlist: row.skillAllowlist,
  };
}

export function acpServerFromProjectMcp(server: AgentChatProjectMcpServer): AcpMcpServerRef {
  if (server.url) {
    return {
      name: server.name,
      url: server.url,
      transport: "streamable-http",
    };
  }
  const parsed = parseProjectMcpCommand(server.command ?? "");
  const parts = splitRecordedCommand(parsed.command);
  return {
    name: server.name,
    command: parts[0] ?? parsed.command,
    args: parts.slice(1),
  };
}

export function customerMcpJournalNote(server: AgentChatProjectMcpServer): string {
  const target = server.url ?? server.command ?? "";
  return `${server.name} (${target}) is Outside gateway. This server's traffic does not pass through the Ontologiql gateway, so NativeToolGate does not apply to it.`;
}

export function splitRecordedCommand(command: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (const ch of command) {
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        parts.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current) parts.push(current);
  return parts;
}

function envSkillAllowlist(env: NodeJS.ProcessEnv): string[] {
  const raw = env.CLAWQL_AGENT_CHAT_SKILL_ALLOWLIST?.trim() ?? "";
  if (!raw) return [];
  return raw
    .split(":")
    .map((part) => part.trim())
    .filter(Boolean);
}

async function realpathOrResolved(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

/**
 * Resolve one admin-recorded skill path. Relative paths stay inside the
 * session workspace. Absolute paths must stay inside the workspace or an
 * admin allowlist prefix. Path escape is refused.
 */
export async function resolveProjectSkillPath(input: {
  readonly recordedPath: string;
  readonly workspaceAbs: string;
  readonly allowlist: readonly string[];
}): Promise<string> {
  const recorded = input.recordedPath.trim();
  if (!recorded || recorded.includes("\0")) {
    throw new Error("Skill path is empty or invalid.");
  }
  if (recorded.split(/[/\\]/).includes("..")) {
    throw new Error("Skill path must not escape the session workspace or allowlist.");
  }
  const workspaceAbs = resolve(input.workspaceAbs);
  const candidate = isAbsolute(recorded) ? resolve(recorded) : resolve(workspaceAbs, recorded);
  const resolvedCandidate = await realpathOrResolved(candidate);
  const workspaceReal = await realpathOrResolved(workspaceAbs);
  if (isPathContained(workspaceReal, resolvedCandidate)) {
    return resolvedCandidate;
  }
  for (const prefix of input.allowlist) {
    const allowed = await realpathOrResolved(prefix);
    if (isPathContained(allowed, resolvedCandidate)) {
      return resolvedCandidate;
    }
  }
  throw new Error("Skill path must stay inside the session workspace or an admin allowlist.");
}

export const resolveProjectSkillDirectoriesEffect = (input: {
  readonly skillPaths: readonly string[];
  readonly workspaceAbs: string;
  readonly skillAllowlist: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<readonly string[], Error> =>
  Effect.tryPromise({
    try: async () => {
      const env = input.env ?? process.env;
      const allowlist = [...input.skillAllowlist, ...envSkillAllowlist(env)];
      const resolved: string[] = [];
      for (const recorded of input.skillPaths) {
        resolved.push(
          await resolveProjectSkillPath({
            recordedPath: recorded,
            workspaceAbs: input.workspaceAbs,
            allowlist,
          })
        );
      }
      return resolved;
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

export const loadRegisteredRepositoryForSessionEffect = (input: {
  readonly orgId: string;
  readonly repositoryId?: string | null;
  readonly fullName?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatRegisteredRepository | null, Error> =>
  Effect.gen(function* () {
    const repositoryId = input.repositoryId?.trim() || "";
    if (repositoryId) {
      return yield* getAgentChatRegisteredRepositoryEffect({
        orgId: input.orgId,
        repositoryId,
        env: input.env,
      });
    }
    const fullName = input.fullName?.trim() || "";
    if (!fullName) return null;
    return yield* findAgentChatRegisteredRepositoryByFullNameEffect({
      orgId: input.orgId,
      fullName,
      env: input.env,
    });
  });

export const resolveProjectTurnAttachmentsEffect = (input: {
  readonly orgId: string;
  readonly repositoryId?: string | null;
  readonly fullName?: string | null;
  readonly workspaceAbs: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatResolvedProjectTurn, Error> =>
  Effect.gen(function* () {
    const registered = yield* loadRegisteredRepositoryForSessionEffect(input);
    const config = projectMcpConfigFromRepository(registered);
    const servers = config.mcpServers.map(acpServerFromProjectMcp);
    const additionalDirectories =
      config.skillPaths.length === 0
        ? []
        : yield* resolveProjectSkillDirectoriesEffect({
            skillPaths: config.skillPaths,
            workspaceAbs: input.workspaceAbs,
            skillAllowlist: config.skillAllowlist,
            env: input.env,
          });
    return {
      servers,
      additionalDirectories,
      customerNotes: config.mcpServers.map(customerMcpJournalNote),
      skillNotes:
        additionalDirectories.length > 0
          ? [
              `Attached admin-recorded skill paths: ${config.skillPaths.join(", ")}. Skills stay nav-hidden for launch.`,
            ]
          : [],
    };
  });

export function mergeProjectMcpInjection(
  gateway: AgentChatMcpInjection,
  project: AgentChatResolvedProjectTurn
): AgentChatMcpInjection {
  return {
    ...gateway,
    servers: [...gateway.servers, ...project.servers],
  };
}
