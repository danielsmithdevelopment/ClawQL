/**
 * Console path for managed Agent Chat dev servers.
 *
 * The start command lives on the org repository record. This module never
 * reads a start command from the session checkout (ADR 0023). Starting is an
 * explicit journaled action. The console runner owns the process.
 */
import { randomBytes } from "node:crypto";

import { Effect } from "effect";

import { ensureDefaultAgentChatRunner } from "@/lib/managed/live/agent-chat-default-runner";
import {
  assertHostExecutionAllowed,
  isHostedExecutionBlocked,
} from "@/lib/managed/live/hosted-execution-guard";
import {
  resolveAgentChatRunnerBaseUrl,
  resolveAgentChatRunnerHostEffect,
} from "@/lib/managed/live/agent-chat-runner-host";
import {
  AgentChatSessionForbiddenError,
  assertCanMutateAgentChatSession,
} from "@/lib/managed/live/agent-chat-session-lifecycle";
import { getAgentChatRegisteredRepositoryEffect } from "@/lib/managed/live/agent-chat-repository-registry";
import { assertSessionWorkspaceEffect } from "@/lib/managed/live/agent-chat-workspace-invariant";
import { appendManagedAuditChainEntryEffect } from "@/lib/managed/live/audit-chain";
import { clockTime } from "@/lib/managed/live/impersonation";
import {
  appendAgentChatActivity,
  getAgentChatSessionEffect,
  mutateAgentChatJournalEffect,
  type AgentChatSession,
} from "@/lib/managed/live/agent-session-journal";

export const DEV_SERVER_URL_REFUSED = "dev_server_url_refused";
export const DEV_SERVER_UNAVAILABLE_MESSAGE = "The managed dev server is unavailable.";

export type AgentChatDevServerPort = {
  readonly port: number;
  readonly address: string;
  readonly pid: number | null;
  readonly cwd: string | null;
  readonly url: string;
};

async function runnerAuthHeaders(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env: NodeJS.ProcessEnv;
}): Promise<Record<string, string>> {
  const secret = input.env.CLAWQL_AGENT_CHAT_RUNNER_TOKEN?.trim() ?? "";
  if (!secret) throw new Error(DEV_SERVER_UNAVAILABLE_MESSAGE);
  const { mintAgentChatRunnerTokenEffect } = await import("clawql-auth");
  const minted = await Effect.runPromise(
    mintAgentChatRunnerTokenEffect({
      orgId: input.orgId,
      sessionId: input.sessionId,
      env: input.env,
    })
  );
  return {
    authorization: `Bearer ${secret}`,
    "x-clawql-runner-credential": minted.accessToken,
  };
}

async function resolveRunnerDevServerTarget(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<{ baseUrl: string; workspaceRoot: string; headers: Record<string, string> }> {
  const env = input.env ?? process.env;
  assertHostExecutionAllowed("devServerRunner", env);
  await ensureDefaultAgentChatRunner(env);
  const host = await Effect.runPromise(resolveAgentChatRunnerHostEffect({ env }));
  const baseUrl = host.runnerBaseUrl ?? resolveAgentChatRunnerBaseUrl(env);
  if (host.runnerKind !== "remote" || !baseUrl) {
    throw new Error(DEV_SERVER_UNAVAILABLE_MESSAGE);
  }
  const session = await Effect.runPromise(
    getAgentChatSessionEffect({ id: input.sessionId, orgId: input.orgId, env })
  );
  if (!session || session.deletedAt) throw new Error("Session not found");
  const workspace = await Effect.runPromise(
    assertSessionWorkspaceEffect({
      orgId: input.orgId,
      sessionId: input.sessionId,
      env,
      createIfMissing: true,
    })
  );
  const headers = await runnerAuthHeaders({
    orgId: input.orgId,
    sessionId: input.sessionId,
    env,
  });
  return { baseUrl, workspaceRoot: workspace.workspaceAbs, headers };
}

export async function postRunnerDevServer(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly body: Record<string, unknown>;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<{ readonly status: number; readonly body: Record<string, unknown> }> {
  assertHostExecutionAllowed("postRunnerDevServer", input.env ?? process.env);
  const target = await resolveRunnerDevServerTarget(input);
  const res = await fetch(`${target.baseUrl}/v1/dev-server`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...target.headers,
    },
    body: JSON.stringify({
      sessionId: input.sessionId,
      workspaceRoot: target.workspaceRoot,
      ...input.body,
    }),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, body };
}

export async function resolveStoredDevServerStartCommand(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<{ readonly session: AgentChatSession; readonly command: string }> {
  assertHostExecutionAllowed("resolveStoredDevServerStartCommand", input.env ?? process.env);
  const session = await Effect.runPromise(
    getAgentChatSessionEffect({ id: input.sessionId, orgId: input.orgId, env: input.env })
  );
  if (!session || session.deletedAt) throw new Error("Session not found");
  const repositoryId = session.repository?.repositoryId?.trim();
  if (!repositoryId) {
    throw new Error("This thread has no registered repository start command.");
  }
  const registered = await Effect.runPromise(
    getAgentChatRegisteredRepositoryEffect({
      orgId: input.orgId,
      repositoryId,
      env: input.env,
    })
  );
  const command = registered?.startCommand?.trim() ?? "";
  if (!command) {
    throw new Error("No start command is stored for this repository.");
  }
  return { session, command };
}

async function journalDevServerStart(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly actor: string;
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
        action: "agent_chat.dev_server.start",
        outcome: `About to start managed dev server: ${input.command}`.slice(0, 500),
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
          "Managed dev server start",
          input.command,
          {
            wormEntryId: worm.id,
            policyDecision: { outcome: "allowed", ruleId: "agent-chat.dev-server.start" },
          }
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

export async function startAgentChatDevServer(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly actor: string;
  readonly actorUserId: string;
  readonly isAdmin: boolean;
  readonly url?: string | null;
  readonly command?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<{
  readonly session: AgentChatSession;
  readonly ports: readonly AgentChatDevServerPort[];
  readonly pid: number | null;
}> {
  assertHostExecutionAllowed("startAgentChatDevServer", input.env ?? process.env);
  if (typeof input.url === "string" && input.url.trim()) {
    throw Object.assign(new Error("A typed URL does not start a managed dev server."), {
      code: DEV_SERVER_URL_REFUSED,
    });
  }
  // Client-supplied commands are ignored. The org record is the only source.
  void input.command;
  const stored = await resolveStoredDevServerStartCommand(input);
  assertCanMutateAgentChatSession({
    session: stored.session,
    actorUserId: input.actorUserId,
    isAdmin: input.isAdmin,
  });
  const wormEntryId = await journalDevServerStart({
    orgId: input.orgId,
    sessionId: input.sessionId,
    actor: input.actor,
    command: stored.command,
    env: input.env,
  });
  const posted = await postRunnerDevServer({
    orgId: input.orgId,
    sessionId: input.sessionId,
    env: input.env,
    body: { action: "start", command: stored.command },
  });
  if (posted.status !== 200) {
    const error =
      typeof posted.body.error === "string" ? posted.body.error : DEV_SERVER_UNAVAILABLE_MESSAGE;
    throw Object.assign(new Error(error), { code: error });
  }
  const ports = Array.isArray(posted.body.ports)
    ? (posted.body.ports as AgentChatDevServerPort[])
    : [];
  const pid = typeof posted.body.pid === "number" ? posted.body.pid : null;
  const session = await Effect.runPromise(
    mutateAgentChatJournalEffect({
      orgId: input.orgId,
      env: input.env,
      mutate: (sessions) => {
        const current = sessions.find((row) => row.id === input.sessionId);
        if (!current) throw new Error("Session not found");
        const next = appendAgentChatActivity(
          { ...current, updatedAt: new Date().toISOString() },
          "status",
          "Managed dev server started",
          pid ? `pid ${pid}` : stored.command,
          {
            wormEntryId,
            policyDecision: { outcome: "allowed", ruleId: "agent-chat.dev-server.start" },
          }
        );
        return {
          sessions: sessions.map((row) => (row.id === input.sessionId ? next : row)),
          result: next,
        };
      },
    })
  );
  return { session, ports, pid };
}

export async function stopAgentChatDevServers(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<void> {
  if (isHostedExecutionBlocked(input.env ?? process.env)) return;
  try {
    await postRunnerDevServer({
      orgId: input.orgId,
      sessionId: input.sessionId,
      env: input.env,
      body: { action: "settle" },
    });
  } catch {
    // Thread settle still proceeds if the runner is already gone.
  }
}

export { AgentChatSessionForbiddenError };
