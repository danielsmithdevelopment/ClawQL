/**
 * Terminal, file editor, and preview helpers for a session workspace.
 * Paths stay inside the asserted workspace leaf.
 */
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";

import { Effect } from "effect";

import {
  runRecordedCommand,
  type AgentChatCommandResult,
} from "@/lib/managed/live/agent-chat-command-result";
import {
  getAgentChatRegisteredRepositoryEffect,
  resolveAgentChatRepoBaseDirEffect,
} from "@/lib/managed/live/agent-chat-repository-registry";
import { assertSessionWorkspaceEffect } from "@/lib/managed/live/agent-chat-workspace-invariant";
import {
  getAgentChatSessionEffect,
  mutateAgentChatJournalEffect,
  type AgentChatSession,
} from "@/lib/managed/live/agent-session-journal";

const FILE_CAP = 200;
const TEXT_CAP = 200_000;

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
  previewUrl?: string | null
): Promise<AgentChatSession> {
  return Effect.runPromise(
    mutateAgentChatJournalEffect({
      orgId,
      env,
      mutate: (sessions) => {
        const current = sessions.find((session) => session.id === sessionId);
        if (!current) throw new Error("Session not found");
        const next: AgentChatSession = {
          ...current,
          lastCommandResult: { ...result, kind },
          previewUrl: previewUrl === undefined ? (current.previewUrl ?? null) : previewUrl,
          updatedAt: new Date().toISOString(),
        };
        return {
          sessions: sessions.map((session) => (session.id === sessionId ? next : session)),
          result: next,
        };
      },
    })
  );
}

export async function listAgentChatWorkspaceFiles(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<readonly string[]> {
  const { workspaceAbs } = await sessionWorkspace(input);
  const found: string[] = [];
  async function walk(dir: string): Promise<void> {
    if (found.length >= FILE_CAP) return;
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (found.length >= FILE_CAP) return;
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const abs = join(dir, entry.name);
      const rel = relative(workspaceAbs, abs).split(sep).join("/");
      if (entry.isDirectory()) await walk(abs);
      else if (entry.isFile()) found.push(rel);
    }
  }
  await walk(workspaceAbs);
  return found.sort();
}

export async function readAgentChatWorkspaceFile(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly path: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<{ readonly path: string; readonly content: string }> {
  const { workspaceAbs } = await sessionWorkspace(input);
  const abs = resolveWorkspaceRelativePath(workspaceAbs, input.path);
  const info = await stat(abs);
  if (!info.isFile()) throw new Error("Not a file.");
  if (info.size > TEXT_CAP) throw new Error("File is too large to edit here.");
  return { path: input.path, content: await readFile(abs, "utf8") };
}

export async function writeAgentChatWorkspaceFile(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly path: string;
  readonly content: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<{ readonly path: string }> {
  if (input.content.length > TEXT_CAP) throw new Error("File is too large to edit here.");
  const { workspaceAbs } = await sessionWorkspace(input);
  const abs = resolveWorkspaceRelativePath(workspaceAbs, input.path);
  await mkdir(dirname(abs), { recursive: true });
  await writeFile(abs, input.content, "utf8");
  return { path: input.path };
}

export async function runAgentChatWorkspaceCommand(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly command: string;
  readonly kind: "setup" | "check" | "shell";
  readonly env?: NodeJS.ProcessEnv;
}): Promise<AgentChatSession> {
  const { session, workspaceAbs } = await sessionWorkspace(input);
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
  const result = await runRecordedCommand({ cwd, command });
  return saveCommandResult(input.orgId, input.env, input.sessionId, result, input.kind);
}

export async function setAgentChatPreviewUrl(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly previewUrl: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<AgentChatSession> {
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
