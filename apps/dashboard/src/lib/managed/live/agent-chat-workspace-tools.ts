/**
 * Command, file editor, and typed-URL helpers for a session workspace.
 * Paths stay inside the asserted workspace leaf.
 */
import { relative, resolve, sep } from "node:path";

import { createHash, randomBytes } from "node:crypto";

import {
  browseContainedWorkspaceFiles,
  listContainedWorkspaceFiles,
  readContainedUtf8File,
  statContainedExistingPath,
  writeContainedUtf8File,
  type WorkspaceFilesListResult,
} from "clawql-agents";
import { Effect } from "effect";

import {
  runRecordedCommand,
  type AgentChatCommandResult,
} from "@/lib/managed/live/agent-chat-command-result";
import {
  invokeRunnerControlEffect,
  loadSessionForRunnerControlEffect,
  requireRunnerSessionForControl,
  RunnerControlError,
} from "@/lib/managed/live/agent-chat-runner-control";
import {
  AgentChatSessionForbiddenError,
  assertCanMutateAgentChatSession,
} from "@/lib/managed/live/agent-chat-session-lifecycle";
import { appendManagedAuditChainEntryEffect } from "@/lib/managed/live/audit-chain";
import { clockTime } from "@/lib/managed/live/impersonation";
import {
  getAgentChatRegisteredRepositoryEffect,
  resolveAgentChatRepoBaseDirEffect,
} from "@/lib/managed/live/agent-chat-repository-registry";
import { assertSessionWorkspaceEffect } from "@/lib/managed/live/agent-chat-workspace-invariant";
import {
  assertHostExecutionAllowed,
  isHostedExecutionBlocked,
} from "@/lib/managed/live/hosted-execution-guard";
import {
  getAgentChatSessionEffect,
  mutateAgentChatJournalEffect,
  type AgentChatSession,
  appendAgentChatActivity,
} from "@/lib/managed/live/agent-session-journal";

const FILE_CAP = 200;
export const TEXT_CAP = 200_000;

function textCapError(): Error {
  return new Error(`File is too large to edit here. The limit is ${TEXT_CAP} characters.`);
}

export function resolveWorkspaceRelativePath(workspaceAbs: string, relativePath: string): string {
  const cleaned = relativePath.replaceAll("\\", "/").replace(/^\/+/, "");
  if (!cleaned || cleaned.split("/").some((part) => part === ".." || part === "")) {
    throw new Error("Path must stay inside the session workspace.");
  }
  const abs = resolve(workspaceAbs, cleaned);
  const rel = relative(workspaceAbs, abs);
  if (!rel || rel.startsWith("..") || rel.includes(`..${sep}`)) {
    throw new Error("Path must stay inside the session workspace.");
  }
  return abs;
}

export function normalizePreviewUrl(raw: string): string {
  const url = new URL(raw.trim());
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Preview URL must be http or https.");
  }
  return url.toString();
}

async function sessionWorkspace(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<{ session: AgentChatSession; workspaceAbs: string }> {
  const session = await Effect.runPromise(
    getAgentChatSessionEffect({ id: input.sessionId, orgId: input.orgId, env: input.env })
  );
  if (!session || session.deletedAt) throw new Error("Session not found");
  const confirmed = await Effect.runPromise(
    assertSessionWorkspaceEffect({
      orgId: input.orgId,
      sessionId: input.sessionId,
      env: input.env,
      createIfMissing: true,
    })
  );
  return { session, workspaceAbs: confirmed.workspaceAbs };
}

async function saveCommandResult(
  orgId: string,
  env: NodeJS.ProcessEnv | undefined,
  sessionId: string,
  result: AgentChatCommandResult,
  kind: "setup" | "check" | "shell",
  wormEntryId: string | null
): Promise<AgentChatSession> {
  return Effect.runPromise(
    mutateAgentChatJournalEffect({
      orgId,
      env,
      mutate: (sessions) => {
        const current = sessions.find((session) => session.id === sessionId);
        if (!current) throw new Error("Session not found");
        const withResult: AgentChatSession = {
          ...current,
          lastCommandResult: { ...result, kind },
          updatedAt: new Date().toISOString(),
        };
        const next = appendAgentChatActivity(
          withResult,
          "status",
          result.passed ? `${kind} finished` : `${kind} did not pass`,
          `${result.command} exited ${result.exitCode ?? "without a status"}`,
          { wormEntryId }
        );
        return {
          sessions: sessions.map((session) => (session.id === sessionId ? next : session)),
          result: next,
        };
      },
    })
  );
}

const WORKSPACE_TOOL_AUDIT_ACTION = {
  setup: "agent_chat.setup",
  check: "agent_chat.check",
  shell: "agent_chat.shell",
} as const;

async function journalCommandInvocation(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly actor: string;
  readonly kind: "setup" | "check" | "shell";
  readonly command: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<string> {
  const worm = await Effect.runPromise(
    appendManagedAuditChainEntryEffect({
      env: input.env,
      entry: {
        id: `aud_${randomBytes(8).toString("hex")}`,
        orgId: input.orgId,
        time: clockTime(),
        actor: input.actor,
        action: WORKSPACE_TOOL_AUDIT_ACTION[input.kind],
        outcome: `About to run ${input.kind}: ${input.command}`.slice(0, 500),
        tone: "warn",
        details: { sessionId: input.sessionId, kind: input.kind },
      },
    })
  );
  await Effect.runPromise(
    mutateAgentChatJournalEffect({
      orgId: input.orgId,
      env: input.env,
      mutate: (sessions) => {
        const current = sessions.find((session) => session.id === input.sessionId);
        if (!current) throw new Error("Session not found");
        const next = appendAgentChatActivity(
          current,
          "status",
          `${input.kind} command`,
          input.command,
          { wormEntryId: worm.id }
        );
        return {
          sessions: sessions.map((session) => (session.id === input.sessionId ? next : session)),
          result: next,
        };
      },
    })
  );
  return worm.id;
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export async function browseAgentChatWorkspaceFiles(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly dir?: string;
  readonly query?: string;
  readonly actorUserId?: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<WorkspaceFilesListResult> {
  const env = input.env ?? process.env;
  const dir = input.dir?.trim() || undefined;
  const query = input.query?.trim() || undefined;
  if (isHostedExecutionBlocked(env)) {
    const session = await Effect.runPromise(
      loadSessionForRunnerControlEffect({
        orgId: input.orgId,
        sessionId: input.sessionId,
        env,
      })
    );
    const result = (await Effect.runPromise(
      invokeRunnerControlEffect({
        orgId: input.orgId,
        session,
        actorUserId: input.actorUserId ?? "",
        command: {
          kind: "workspace.files.list",
          ...(dir ? { dir } : {}),
          ...(query ? { query } : {}),
        },
        env,
      })
    )) as Partial<WorkspaceFilesListResult> | null;
    const paths = Array.isArray(result?.paths) ? result.paths : [];
    const directories = Array.isArray(result?.directories) ? result.directories : [];
    return {
      dir: typeof result?.dir === "string" ? result.dir : (dir ?? ""),
      query: typeof result?.query === "string" ? result.query : (query ?? ""),
      directories,
      paths,
      truncated: result?.truncated === true,
      totalSeen: typeof result?.totalSeen === "number" ? result.totalSeen : paths.length,
    };
  }
  assertHostExecutionAllowed("listAgentChatWorkspaceFiles", env);
  const { workspaceAbs } = await sessionWorkspace(input);
  return browseContainedWorkspaceFiles(workspaceAbs, {
    dir,
    query,
    skipNames: [".git", "node_modules"],
    limit: FILE_CAP,
  });
}

export async function listAgentChatWorkspaceFiles(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly dir?: string;
  readonly query?: string;
  readonly actorUserId?: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<readonly string[]> {
  const env = input.env ?? process.env;
  if (isHostedExecutionBlocked(env) || input.dir || input.query) {
    const listing = await browseAgentChatWorkspaceFiles(input);
    return listing.paths;
  }
  assertHostExecutionAllowed("listAgentChatWorkspaceFiles", env);
  const { workspaceAbs } = await sessionWorkspace(input);
  return listContainedWorkspaceFiles(workspaceAbs, {
    skipNames: [".git", "node_modules"],
    limit: FILE_CAP,
  });
}

export async function readAgentChatWorkspaceFile(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly path: string;
  readonly actorUserId?: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<{ readonly path: string; readonly content: string; readonly contentHash: string }> {
  const env = input.env ?? process.env;
  if (isHostedExecutionBlocked(env)) {
    const session = await Effect.runPromise(
      loadSessionForRunnerControlEffect({
        orgId: input.orgId,
        sessionId: input.sessionId,
        env,
      })
    );
    const result = (await Effect.runPromise(
      invokeRunnerControlEffect({
        orgId: input.orgId,
        session,
        actorUserId: input.actorUserId ?? "",
        command: { kind: "workspace.file.read", path: input.path },
        env,
      })
    )) as { readonly path?: string; readonly content?: string; readonly contentHash?: string } | null;
    if (
      !result ||
      typeof result.content !== "string" ||
      typeof result.contentHash !== "string"
    ) {
      throw new RunnerControlError(503, "Invalid file response from your computer.");
    }
    return {
      path: typeof result.path === "string" ? result.path : input.path,
      content: result.content,
      contentHash: result.contentHash,
    };
  }
  assertHostExecutionAllowed("readAgentChatWorkspaceFile", env);
  const { workspaceAbs } = await sessionWorkspace(input);
  const info = await statContainedExistingPath(workspaceAbs, input.path);
  if (!info.isFile) throw new Error("Not a file.");
  if (info.size > TEXT_CAP) throw textCapError();
  const content = await readContainedUtf8File(workspaceAbs, input.path);
  return { path: input.path, content, contentHash: sha256Text(content) };
}

export async function writeAgentChatWorkspaceFile(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly path: string;
  readonly content: string;
  readonly ifMatchContentHash?: string;
  readonly actorUserId?: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<{ readonly path: string; readonly contentHash: string }> {
  const env = input.env ?? process.env;
  if (isHostedExecutionBlocked(env)) {
    const session = await Effect.runPromise(
      loadSessionForRunnerControlEffect({
        orgId: input.orgId,
        sessionId: input.sessionId,
        env,
      })
    );
    requireRunnerSessionForControl({
      session,
      actorUserId: input.actorUserId ?? "",
    });
    const ifMatchContentHash = input.ifMatchContentHash?.trim() ?? "";
    if (!ifMatchContentHash) {
      throw new RunnerControlError(
        400,
        "ifMatchContentHash is required to save a file. Reload the file and try again."
      );
    }
    if (input.content.length > TEXT_CAP || Buffer.byteLength(input.content, "utf8") > TEXT_CAP) {
      throw new RunnerControlError(400, textCapError().message);
    }
    const result = (await Effect.runPromise(
      invokeRunnerControlEffect({
        orgId: input.orgId,
        session,
        actorUserId: input.actorUserId ?? "",
        command: {
          kind: "workspace.file.write",
          path: input.path,
          content: input.content,
          ifMatchContentHash,
        },
        env,
      })
    )) as { readonly path?: string; readonly contentHash?: string } | null;
    if (!result || typeof result.contentHash !== "string") {
      throw new RunnerControlError(503, "Invalid save response from your computer.");
    }
    return {
      path: typeof result.path === "string" ? result.path : input.path,
      contentHash: result.contentHash,
    };
  }
  assertHostExecutionAllowed("writeAgentChatWorkspaceFile", env);
  if (input.content.length > TEXT_CAP) throw textCapError();
  const { workspaceAbs } = await sessionWorkspace(input);
  await writeContainedUtf8File(workspaceAbs, input.path, input.content);
  return { path: input.path, contentHash: sha256Text(input.content) };
}

export async function runAgentChatWorkspaceCommand(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly command: string;
  readonly kind: "setup" | "check" | "shell";
  readonly actor: string;
  readonly actorUserId: string;
  readonly isAdmin: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<AgentChatSession> {
  assertHostExecutionAllowed("runAgentChatWorkspaceCommand", input.env ?? process.env);
  const { session, workspaceAbs } = await sessionWorkspace(input);
  if (input.kind === "shell" && !input.isAdmin) {
    throw new AgentChatSessionForbiddenError("Org admin role required to run a shell command.");
  }
  assertCanMutateAgentChatSession({
    session,
    actorUserId: input.actorUserId,
    isAdmin: input.isAdmin,
  });
  let command = input.command.trim();
  let cwd = workspaceAbs;
  if (input.kind === "setup" || input.kind === "check") {
    const repositoryId = session.repository?.repositoryId?.trim();
    if (!repositoryId) throw new Error("This thread has no registered repository commands.");
    const registered = await Effect.runPromise(
      getAgentChatRegisteredRepositoryEffect({
        orgId: input.orgId,
        repositoryId,
        env: input.env,
      })
    );
    const stored = input.kind === "setup" ? registered?.setupCommand : registered?.checkCommand;
    if (!stored) throw new Error(`No ${input.kind} command is stored for this repository.`);
    command = stored;
    if (input.kind === "setup" && session.repository?.materialization === "cow") {
      cwd = await Effect.runPromise(
        resolveAgentChatRepoBaseDirEffect({
          orgId: input.orgId,
          repositoryId,
          env: input.env,
        })
      );
    }
  }
  if (!command) throw new Error("A command is required.");
  const wormEntryId = await journalCommandInvocation({
    orgId: input.orgId,
    sessionId: input.sessionId,
    actor: input.actor,
    kind: input.kind,
    command,
    env: input.env,
  });
  const result = await runRecordedCommand({
    cwd,
    command,
    sessionId: input.sessionId,
    orgId: input.orgId,
    env: input.env,
  });
  return saveCommandResult(
    input.orgId,
    input.env,
    input.sessionId,
    result,
    input.kind,
    wormEntryId
  );
}

export async function setAgentChatPreviewUrl(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly previewUrl: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<AgentChatSession> {
  assertHostExecutionAllowed("setAgentChatPreviewUrl", input.env ?? process.env);
  const previewUrl = normalizePreviewUrl(input.previewUrl);
  return Effect.runPromise(
    mutateAgentChatJournalEffect({
      orgId: input.orgId,
      env: input.env,
      mutate: (sessions) => {
        const current = sessions.find((session) => session.id === input.sessionId);
        if (!current) throw new Error("Session not found");
        const next = { ...current, previewUrl, updatedAt: new Date().toISOString() };
        return {
          sessions: sessions.map((session) => (session.id === input.sessionId ? next : session)),
          result: next,
        };
      },
    })
  );
}
