/**
 * Command, file editor, and typed-URL helpers for a session workspace.
 * Paths stay inside the asserted workspace leaf.
 */
import { relative, resolve, sep } from "node:path";

import { randomBytes } from "node:crypto";

import {
  listContainedWorkspaceFiles,
  readContainedUtf8File,
  statContainedExistingPath,
  writeContainedUtf8File,
} from "clawql-agents";
import { Effect } from "effect";

import {
  runRecordedCommand,
  type AgentChatCommandResult,
} from "@/lib/managed/live/agent-chat-command-result";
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
import { invokeRunnerControlEffect } from "@/lib/managed/live/agent-chat-runner-control";
import {
  assertHostExecutionAllowed,
  isHostedExecutionBlocked,
} from "@/lib/managed/live/hosted-execution-guard";
import { getAgentChatSessionEffect } from "@/lib/managed/live/agent-session-journal";
import { Effect } from "effect";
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
        action: `agent_chat.${input.kind}`,
        outcome: `About to run ${input.kind}: ${input.command}`.slice(0, 500),
        tone: "warn",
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

export async function listAgentChatWorkspaceFiles(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly actorUserId?: string;
}): Promise<readonly string[]> {
  const env = input.env ?? process.env;
  const session = await Effect.runPromise(
    getAgentChatSessionEffect({ id: input.sessionId, orgId: input.orgId, env })
  );
  if (isHostedExecutionBlocked(env) && session?.runnerId?.trim()) {
    const payload = (await Effect.runPromise(
      invokeRunnerControlEffect({
        orgId: input.orgId,
        session,
        actorUserId: input.actorUserId?.trim() || session.createdByUserId || "",
        command: { kind: "workspace.files.list" },
        env,
      })
    )) as { paths?: string[] };
    return Array.isArray(payload?.paths) ? payload.paths : [];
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
  readonly env?: NodeJS.ProcessEnv;
  readonly actorUserId?: string;
}): Promise<{ readonly path: string; readonly content: string; readonly contentHash?: string }> {
  const env = input.env ?? process.env;
  const session = await Effect.runPromise(
    getAgentChatSessionEffect({ id: input.sessionId, orgId: input.orgId, env })
  );
  if (isHostedExecutionBlocked(env) && session?.runnerId?.trim()) {
    const payload = (await Effect.runPromise(
      invokeRunnerControlEffect({
        orgId: input.orgId,
        session,
        actorUserId: input.actorUserId?.trim() || session.createdByUserId || "",
        command: { kind: "workspace.file.read", path: input.path },
        env,
      })
    )) as { path?: string; content?: string; contentHash?: string };
    return {
      path: payload.path ?? input.path,
      content: payload.content ?? "",
      contentHash: payload.contentHash,
    };
  }
  assertHostExecutionAllowed("readAgentChatWorkspaceFile", env);
  const { workspaceAbs } = await sessionWorkspace(input);
  const info = await statContainedExistingPath(workspaceAbs, input.path);
  if (!info.isFile) throw new Error("Not a file.");
  if (info.size > TEXT_CAP) throw textCapError();
  return { path: input.path, content: await readContainedUtf8File(workspaceAbs, input.path) };
}

export async function writeAgentChatWorkspaceFile(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly path: string;
  readonly content: string;
  readonly ifMatchContentHash?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly actorUserId?: string;
}): Promise<{ readonly path: string }> {
  const env = input.env ?? process.env;
  const session = await Effect.runPromise(
    getAgentChatSessionEffect({ id: input.sessionId, orgId: input.orgId, env })
  );
  if (isHostedExecutionBlocked(env) && session?.runnerId?.trim()) {
    let ifMatch = input.ifMatchContentHash?.trim() ?? "";
    if (!ifMatch) {
      const prior = await readAgentChatWorkspaceFile({
        orgId: input.orgId,
        sessionId: input.sessionId,
        path: input.path,
        env,
        actorUserId: input.actorUserId,
      }).catch(() => null);
      ifMatch = prior?.contentHash ?? "";
    }
  await Effect.runPromise(
      invokeRunnerControlEffect({
        orgId: input.orgId,
        session,
        actorUserId: input.actorUserId?.trim() || session.createdByUserId || "",
        command: {
          kind: "workspace.file.write",
          path: input.path,
          content: input.content,
          ifMatchContentHash: ifMatch,
        },
        env,
      })
    );
    return { path: input.path };
  }
  assertHostExecutionAllowed("writeAgentChatWorkspaceFile", env);
  if (input.content.length > TEXT_CAP) throw textCapError();
  const { workspaceAbs } = await sessionWorkspace(input);
  await writeContainedUtf8File(workspaceAbs, input.path, input.content);
  return { path: input.path };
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
