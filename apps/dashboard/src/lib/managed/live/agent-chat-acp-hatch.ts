/**
 * Admin-registered ACP agents for Cloud Agent Chat.
 * Looks up the launch binary on PATH. Does not read credential files.
 * Launch is argv only — shell pipelines and metacharacters are refused.
 */
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { delimiter, join } from "node:path";

import { readJsonObjectFile, updateJsonObject } from "clawql-core";
import { Effect } from "effect";

import type { AgentLaunch } from "@/lib/managed/live/agent-chat-inventory";
import { appendManagedAuditRuntimeEffect } from "@/lib/managed/live/impersonation";
import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";
import {
  assertHostExecutionAllowed,
  isHostedExecutionBlocked,
} from "@/lib/managed/live/hosted-execution-guard";

export const AGENT_CHAT_ACP_HATCH_VERSION = 1 as const;
export const REGISTERED_ACP_AGENT_ID_RE = /^acp_[a-f0-9]{12}$/;

const NAME_LIMIT = 80;
const COMMAND_LIMIT = 500;
const SHELL_METACHARACTERS = /[|&;<>$`(){}[\]!*?#~\\\n\r]/;

export type AgentChatRegisteredAcpAgent = {
  readonly id: string;
  readonly name: string;
  readonly command: string;
  readonly argv: readonly string[];
  readonly addedBy: string;
  readonly addedAt: string;
};

export type ResolvedRegisteredAcpAgent = AgentChatRegisteredAcpAgent & {
  readonly present: boolean;
  readonly resolvedPath: string | null;
  readonly launch: AgentLaunch | null;
  readonly reason: string | null;
};

type HatchFile = {
  version: typeof AGENT_CHAT_ACP_HATCH_VERSION;
  agents: AgentChatRegisteredAcpAgent[];
};

const emptyHatch = (): HatchFile => ({
  version: AGENT_CHAT_ACP_HATCH_VERSION,
  agents: [],
});

function newAgentId(): string {
  return `acp_${randomBytes(6).toString("hex")}`;
}

export function parseAcpLaunchCommand(raw: string): {
  readonly command: string;
  readonly args: readonly string[];
  readonly argv: readonly string[];
} {
  const command = raw.trim();
  if (!command) {
    throw new Error("Launch command is required.");
  }
  if (command.length > COMMAND_LIMIT) {
    throw new Error("Launch command is too long.");
  }
  if (SHELL_METACHARACTERS.test(command) || command.includes("|")) {
    throw new Error(
      "Launch command must be a program and arguments. Shell pipelines and shell metacharacters are refused."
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
    throw new Error("Launch command must name a program on PATH.");
  }
  if (!/^[A-Za-z0-9._+-]+$/.test(binary)) {
    throw new Error("Launch command must name a program on PATH.");
  }
  return { command, args: argv.slice(1), argv };
}

function normalizeName(raw: string): string {
  const name = raw.trim();
  if (!name) throw new Error("Agent name is required.");
  if (name.length > NAME_LIMIT) throw new Error("Agent name is too long.");
  if (/[\n\r\0]/.test(name)) throw new Error("Agent name is invalid.");
  return name;
}

function normalizeRegistered(raw: unknown): AgentChatRegisteredAcpAgent | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  const id = typeof row.id === "string" ? row.id.trim() : "";
  if (!REGISTERED_ACP_AGENT_ID_RE.test(id)) return null;
  const name = typeof row.name === "string" ? row.name.trim() : "";
  const command = typeof row.command === "string" ? row.command.trim() : "";
  if (!name || !command) return null;
  let parsed: ReturnType<typeof parseAcpLaunchCommand>;
  try {
    parsed = parseAcpLaunchCommand(command);
  } catch {
    return null;
  }
  const addedBy = typeof row.addedBy === "string" && row.addedBy.trim() ? row.addedBy.trim() : "";
  const addedAt =
    typeof row.addedAt === "string" && row.addedAt.trim()
      ? row.addedAt.trim()
      : new Date().toISOString();
  return {
    id,
    name,
    command: parsed.command,
    argv: parsed.argv,
    addedBy,
    addedAt,
  };
}

export const resolveAgentChatAcpHatchPathEffect = (input: {
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, Error> =>
  resolveManagedStorePathEffect({
    orgId: input.orgId,
    segments: ["Dashboard", "acp-agents.json"],
    env: input.env,
  }).pipe(Effect.mapError((e) => new Error(e.detail ?? e.reason)));

function parseHatch(parsed: Record<string, unknown> | null, path: string): HatchFile {
  if (!parsed) return emptyHatch();
  if (parsed.version !== AGENT_CHAT_ACP_HATCH_VERSION || !Array.isArray(parsed.agents)) {
    throw new Error(`corrupt ACP agent registry: ${path}`);
  }
  return {
    version: AGENT_CHAT_ACP_HATCH_VERSION,
    agents: parsed.agents
      .map((row) => normalizeRegistered(row))
      .filter((row): row is AgentChatRegisteredAcpAgent => row !== null),
  };
}

async function readHatch(path: string, env: NodeJS.ProcessEnv): Promise<HatchFile> {
  return parseHatch(await readJsonObjectFile(path, env), path);
}

async function findExecutable(name: string, pathEnv: string): Promise<string | null> {
  const dirs = pathEnv.split(delimiter).filter((dir) => dir.length > 0);
  for (const dir of dirs) {
    const candidate = join(dir, name);
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Missing files are expected.
    }
  }
  return null;
}

async function resolveRegistered(
  row: AgentChatRegisteredAcpAgent,
  pathEnv: string
): Promise<ResolvedRegisteredAcpAgent> {
  const binary = row.argv[0] ?? "";
  const resolvedPath = binary ? await findExecutable(binary, pathEnv) : null;
  if (!resolvedPath) {
    return {
      ...row,
      present: false,
      resolvedPath: null,
      launch: null,
      reason: `${row.name} is not installed on this server.`,
    };
  }
  return {
    ...row,
    present: true,
    resolvedPath,
    launch: { command: resolvedPath, args: row.argv.slice(1) },
    reason: null,
  };
}

export const listAgentChatRegisteredAcpAgentsEffect = (input: {
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<readonly ResolvedRegisteredAcpAgent[], Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    if (!input.orgId?.trim()) return [];
    const path = yield* resolveAgentChatAcpHatchPathEffect(input);
    const file = yield* Effect.tryPromise({
      try: () => readHatch(path, env),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    if (isHostedExecutionBlocked(env)) {
      return file.agents.map((row) => ({
        ...row,
        present: false,
        resolvedPath: null,
        launch: null,
        reason: "Connect your computer to use coding agents.",
      }));
    }
    const pathEnv = env.PATH ?? "";
    const rows: ResolvedRegisteredAcpAgent[] = [];
    for (const row of file.agents) {
      rows.push(yield* Effect.promise(() => resolveRegistered(row, pathEnv)));
    }
    return rows;
  });

export const registerAgentChatAcpAgentEffect = (input: {
  readonly orgId: string;
  readonly name: string;
  readonly command: string;
  readonly actor: string;
  readonly isAdmin: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatRegisteredAcpAgent, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    assertHostExecutionAllowed("registerAgentChatAcpAgent", env);
    if (!input.isAdmin) {
      return yield* Effect.fail(new Error("Org admin role required to register an ACP agent."));
    }
    let name: string;
    let parsed: ReturnType<typeof parseAcpLaunchCommand>;
    try {
      name = normalizeName(input.name);
      parsed = parseAcpLaunchCommand(input.command);
    } catch (cause) {
      return yield* Effect.fail(cause instanceof Error ? cause : new Error(String(cause)));
    }
    const path = yield* resolveAgentChatAcpHatchPathEffect({
      orgId: input.orgId,
      env,
    });
    const created: AgentChatRegisteredAcpAgent = {
      id: newAgentId(),
      name,
      command: parsed.command,
      argv: parsed.argv,
      addedBy: input.actor.trim() || "unknown",
      addedAt: new Date().toISOString(),
    };
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(
          path,
          (current) => {
            const file = parseHatch(current, path);
            const duplicate = file.agents.find(
              (row) => row.name.toLowerCase() === name.toLowerCase()
            );
            if (duplicate) {
              throw new Error("An ACP agent with that name is already registered.");
            }
            return { ...file, agents: [...file.agents, created] } as unknown as Record<
              string,
              unknown
            >;
          },
          env
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    yield* appendManagedAuditRuntimeEffect(
      {
        orgId: input.orgId,
        actor: input.actor,
        action: "agent_chat.acp_agent.register",
        outcome: `Registered ${created.name} as ${created.command}`,
        tone: "ok",
      },
      env
    ).pipe(Effect.ignore);
    return created;
  });
