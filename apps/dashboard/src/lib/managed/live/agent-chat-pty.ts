/**
 * Console view of the runner-owned Agent Chat PTY.
 * The Next.js process never spawns the interactive shell.
 */
import { randomBytes } from "node:crypto";

import { Effect } from "effect";

import { appendManagedAuditChainEntryEffect } from "@/lib/managed/live/audit-chain";
import { clockTime } from "@/lib/managed/live/impersonation";

import {
  AgentChatSessionForbiddenError,
  assertCanMutateAgentChatSession,
} from "@/lib/managed/live/agent-chat-session-lifecycle";
import { assertSessionWorkspaceEffect } from "@/lib/managed/live/agent-chat-workspace-invariant";
import {
  probeAgentChatRunnerEffect,
  resolveAgentChatRunnerHostEffect,
} from "@/lib/managed/live/agent-chat-runner-host";
import { ensureDefaultAgentChatRunner } from "@/lib/managed/live/agent-chat-default-runner";
import {
  assertHostExecutionAllowed,
  isHostedExecutionBlocked,
} from "@/lib/managed/live/hosted-execution-guard";
import {
  closeHostedAgentChatTerminal,
  decideHostedAgentChatTerminal,
  openHostedAgentChatTerminal,
  readHostedAgentChatTerminalScrollback,
  readHostedAgentChatTerminalStatus,
  resizeHostedAgentChatTerminal,
  writeHostedAgentChatTerminalInput,
} from "@/lib/managed/live/agent-chat-runner-terminal";
import {
  appendAgentChatActivity,
  getAgentChatSessionEffect,
  mutateAgentChatJournalEffect,
  type AgentChatSession,
} from "@/lib/managed/live/agent-session-journal";

export const AGENT_CHAT_TERMINAL_UNAVAILABLE =
  "The terminal is unavailable because the console runner is not reachable.";

export type AgentChatPtyChunk = {
  readonly seq: number;
  readonly data: string;
};

export type AgentChatPtySnapshot = {
  readonly ptyId: string;
  readonly sessionId: string;
  readonly cwd: string;
  readonly cols: number;
  readonly rows: number;
  readonly alive: boolean;
  readonly scrollback: string;
  readonly chunks?: readonly AgentChatPtyChunk[];
  readonly incremental?: boolean;
  readonly seq: number;
  readonly closedReason?: string | null;
};

export type AgentChatTerminalStatus = {
  readonly available: boolean;
  readonly reason: string | null;
  readonly approval: "required" | "allowed" | "rejected";
  readonly pty: AgentChatPtySnapshot | null;
  readonly hostLabel: string | null;
};

type ApprovalState = "pending" | "allow-once" | "reject-once";

type ApprovalRecord = {
  readonly state: ApprovalState;
  readonly actorUserId: string;
  readonly expiresAt: number;
};

/** Allow once covers one admin, one thread, for 15 minutes. */
export const AGENT_CHAT_TERMINAL_ALLOW_ONCE_MS = 15 * 60 * 1000;

const approvals = new Map<string, ApprovalRecord>();

function approvalKey(orgId: string, sessionId: string): string {
  return `${orgId}:${sessionId}`;
}

function currentApproval(
  orgId: string,
  sessionId: string,
  actorUserId: string
): AgentChatTerminalStatus["approval"] {
  const record = approvals.get(approvalKey(orgId, sessionId));
  if (!record || record.actorUserId !== actorUserId) return "required";
  if (record.expiresAt <= Date.now()) {
    approvals.delete(approvalKey(orgId, sessionId));
    return "required";
  }
  if (record.state === "allow-once") return "allowed";
  if (record.state === "reject-once") return "rejected";
  return "required";
}

async function loadSession(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly actorUserId: string;
  readonly isAdmin: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<AgentChatSession> {
  if (!input.isAdmin) {
    throw new AgentChatSessionForbiddenError("Org admin role required to open the terminal.");
  }
  const session = await Effect.runPromise(
    getAgentChatSessionEffect({ id: input.sessionId, orgId: input.orgId, env: input.env })
  );
  if (!session || session.deletedAt) throw new Error("Session not found");
  assertCanMutateAgentChatSession({
    session,
    actorUserId: input.actorUserId,
    isAdmin: input.isAdmin,
  });
  return session;
}

async function resolveReachableRunner(env: NodeJS.ProcessEnv): Promise<{
  readonly baseUrl: string;
  readonly hostLabel: string;
} | null> {
  await ensureDefaultAgentChatRunner(env);
  const host = await Effect.runPromise(resolveAgentChatRunnerHostEffect({ env }));
  if (host.runnerKind !== "remote" || !host.runnerBaseUrl) return null;
  const probe = await Effect.runPromise(
    probeAgentChatRunnerEffect({ baseUrl: host.runnerBaseUrl, env })
  );
  if (!probe.ok) return null;
  return { baseUrl: host.runnerBaseUrl, hostLabel: probe.hostLabel ?? host.hostLabel };
}

export const postConsoleRunnerPtyEffect = (input: {
  readonly baseUrl: string;
  readonly orgId: string;
  readonly sessionId: string;
  readonly body: Record<string, unknown>;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
}): Effect.Effect<Record<string, unknown>, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    assertHostExecutionAllowed("postConsoleRunnerPty", env);
    const runnerSecret = env.CLAWQL_AGENT_CHAT_RUNNER_TOKEN?.trim() ?? "";
    if (!runnerSecret) {
      return yield* Effect.fail(
        new Error("CLAWQL_AGENT_CHAT_RUNNER_TOKEN is required to call the console runner.")
      );
    }
    const { mintAgentChatRunnerTokenEffect } = yield* Effect.promise(() => import("clawql-auth"));
    const minted = yield* mintAgentChatRunnerTokenEffect({
      orgId: input.orgId,
      sessionId: input.sessionId,
      env,
    }).pipe(Effect.mapError((cause) => new Error(cause.reason ?? "runner credential mint failed")));
    const fetchImpl = input.fetchImpl ?? fetch;
    return yield* Effect.tryPromise({
      try: async () => {
        const res = await fetchImpl(`${input.baseUrl}/v1/pty`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${runnerSecret}`,
            "x-clawql-runner-credential": minted.accessToken,
          },
          body: JSON.stringify({ ...input.body, sessionId: input.sessionId }),
        });
        const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        if (!res.ok) {
          throw new Error(
            typeof json.error === "string" ? json.error : `Runner PTY HTTP ${res.status}`
          );
        }
        return json;
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });

function asSnapshot(raw: Record<string, unknown>, sessionId: string): AgentChatPtySnapshot | null {
  if (typeof raw.ptyId !== "string" || typeof raw.scrollback !== "string") return null;
  const rawChunks = Array.isArray(raw.chunks) ? raw.chunks : undefined;
  const chunks: AgentChatPtyChunk[] | undefined = rawChunks
    ? rawChunks
        .filter(
          (item): item is { seq: number; data: string } =>
            Boolean(item) &&
            typeof item === "object" &&
            typeof (item as Record<string, unknown>).seq === "number" &&
            typeof (item as Record<string, unknown>).data === "string"
        )
        .map((item) => ({ seq: item.seq, data: item.data }))
    : undefined;
  return {
    ptyId: raw.ptyId,
    sessionId,
    cwd: typeof raw.cwd === "string" ? raw.cwd : "",
    cols: typeof raw.cols === "number" ? raw.cols : 80,
    rows: typeof raw.rows === "number" ? raw.rows : 24,
    alive: raw.alive !== false,
    scrollback: raw.scrollback,
    ...(chunks ? { chunks } : {}),
    ...(raw.incremental === true ? { incremental: true } : {}),
    seq: typeof raw.seq === "number" ? raw.seq : 0,
  };
}

async function journalTerminal(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly title: string;
  readonly detail: string;
  readonly outcome: "allowed" | "blocked";
  readonly env?: NodeJS.ProcessEnv;
  readonly wormEntryId?: string | null;
}): Promise<void> {
  await Effect.runPromise(
    mutateAgentChatJournalEffect({
      orgId: input.orgId,
      env: input.env,
      mutate: (sessions) => {
        const current = sessions.find((session) => session.id === input.sessionId);
        if (!current) throw new Error("Session not found");
        const next = appendAgentChatActivity(current, "status", input.title, input.detail, {
          policyDecision: { outcome: input.outcome, ruleId: null },
          wormEntryId: input.wormEntryId ?? null,
        });
        return {
          sessions: sessions.map((session) => (session.id === input.sessionId ? next : session)),
          result: next,
        };
      },
    })
  );
}

export async function readAgentChatTerminalStatus(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly actorUserId: string;
  readonly isAdmin: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<AgentChatTerminalStatus> {
  const env = input.env ?? process.env;
  if (isHostedExecutionBlocked(env)) {
    return readHostedAgentChatTerminalStatus({ ...input, env });
  }
  assertHostExecutionAllowed("readAgentChatTerminalStatus", env);
  await loadSession({ ...input, env });
  const runner = await resolveReachableRunner(env);
  if (!runner) {
    return {
      available: false,
      reason: AGENT_CHAT_TERMINAL_UNAVAILABLE,
      approval: currentApproval(input.orgId, input.sessionId, input.actorUserId),
      pty: null,
      hostLabel: null,
    };
  }
  let pty: AgentChatPtySnapshot | null = null;
  try {
    const raw = await Effect.runPromise(
      postConsoleRunnerPtyEffect({
        baseUrl: runner.baseUrl,
        orgId: input.orgId,
        sessionId: input.sessionId,
        body: { action: "status" },
        env,
      })
    );
    pty = asSnapshot(raw, input.sessionId);
  } catch {
    pty = null;
  }
  return {
    available: true,
    reason: null,
    approval: currentApproval(input.orgId, input.sessionId, input.actorUserId),
    pty,
    hostLabel: runner.hostLabel,
  };
}

export async function decideAgentChatTerminal(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly actorUserId: string;
  readonly isAdmin: boolean;
  readonly decision: "allow-once" | "reject-once";
  readonly env?: NodeJS.ProcessEnv;
}): Promise<AgentChatTerminalStatus> {
  const env = input.env ?? process.env;
  if (isHostedExecutionBlocked(env)) {
    return decideHostedAgentChatTerminal({ ...input, env });
  }
  assertHostExecutionAllowed("decideAgentChatTerminal", env);
  await loadSession({ ...input, env });
  const runner = await resolveReachableRunner(env);
  if (!runner) {
    throw new Error(AGENT_CHAT_TERMINAL_UNAVAILABLE);
  }
  const worm = await Effect.runPromise(
    appendManagedAuditChainEntryEffect({
      env,
      entry: {
        id: `aud_${randomBytes(8).toString("hex")}`,
        orgId: input.orgId,
        time: clockTime(),
        actor: input.actorUserId,
        action: "agent_chat.terminal_decision",
        outcome: `${input.decision} session=${input.sessionId}`,
        tone: input.decision === "allow-once" ? "warn" : "ok",
      },
    })
  );
  approvals.set(approvalKey(input.orgId, input.sessionId), {
    state: input.decision,
    actorUserId: input.actorUserId,
    expiresAt: Date.now() + AGENT_CHAT_TERMINAL_ALLOW_ONCE_MS,
  });
  await journalTerminal({
    orgId: input.orgId,
    sessionId: input.sessionId,
    title: input.decision === "allow-once" ? "Terminal allowed" : "Terminal rejected",
    detail:
      input.decision === "allow-once"
        ? "A person allowed the interactive terminal once for this admin and this thread, for 15 minutes."
        : "A person rejected the interactive terminal.",
    outcome: input.decision === "allow-once" ? "allowed" : "blocked",
    env,
    wormEntryId: worm.id,
  });
  if (input.decision === "reject-once") {
    try {
      await Effect.runPromise(
        postConsoleRunnerPtyEffect({
          baseUrl: runner.baseUrl,
          orgId: input.orgId,
          sessionId: input.sessionId,
          body: { action: "close" },
          env,
        })
      );
    } catch {
      // Closing a missing PTY is fine.
    }
  }
  return readAgentChatTerminalStatus({ ...input, env });
}

async function requireAllowedRunner(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly actorUserId: string;
  readonly isAdmin: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<{ baseUrl: string; workspaceAbs: string; env: NodeJS.ProcessEnv }> {
  const env = input.env ?? process.env;
  await loadSession({ ...input, env });
  const runner = await resolveReachableRunner(env);
  if (!runner) throw new Error(AGENT_CHAT_TERMINAL_UNAVAILABLE);
  if (currentApproval(input.orgId, input.sessionId, input.actorUserId) !== "allowed") {
    throw new Error("Approval is required before the terminal starts.");
  }
  const confirmed = await Effect.runPromise(
    assertSessionWorkspaceEffect({
      orgId: input.orgId,
      sessionId: input.sessionId,
      env,
      createIfMissing: true,
    })
  );
  return { baseUrl: runner.baseUrl, workspaceAbs: confirmed.workspaceAbs, env };
}

export async function createAgentChatTerminal(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly actorUserId: string;
  readonly isAdmin: boolean;
  readonly cols?: number;
  readonly rows?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<AgentChatPtySnapshot> {
  const env = input.env ?? process.env;
  if (isHostedExecutionBlocked(env)) {
    return openHostedAgentChatTerminal({ ...input, env });
  }
  assertHostExecutionAllowed("createAgentChatTerminal", env);
  const ready = await requireAllowedRunner(input);
  // Seal before the runner starts the PTY. A failed seal must not open the shell.
  const worm = await Effect.runPromise(
    appendManagedAuditChainEntryEffect({
      env: ready.env,
      entry: {
        id: `aud_${randomBytes(8).toString("hex")}`,
        orgId: input.orgId,
        time: clockTime(),
        actor: input.actorUserId,
        action: "agent_chat.terminal",
        outcome: `About to start a PTY for session ${input.sessionId}`,
        tone: "warn",
      },
    })
  );
  await journalTerminal({
    orgId: input.orgId,
    sessionId: input.sessionId,
    title: "Terminal session starting",
    detail: "The PTY is outside the gateway.",
    outcome: "allowed",
    env: ready.env,
    wormEntryId: worm.id,
  });
  const raw = await Effect.runPromise(
    postConsoleRunnerPtyEffect({
      baseUrl: ready.baseUrl,
      orgId: input.orgId,
      sessionId: input.sessionId,
      body: {
        action: "create",
        workspaceRoot: ready.workspaceAbs,
        cols: input.cols ?? 80,
        rows: input.rows ?? 24,
      },
      env: ready.env,
    })
  );
  const snap = asSnapshot(raw, input.sessionId);
  if (!snap) throw new Error("Runner did not return a PTY.");
  return snap;
}

export async function attachAgentChatTerminal(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly actorUserId: string;
  readonly isAdmin: boolean;
  readonly cols?: number;
  readonly rows?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<AgentChatPtySnapshot> {
  const env = input.env ?? process.env;
  if (isHostedExecutionBlocked(env)) {
    return openHostedAgentChatTerminal({ ...input, env });
  }
  assertHostExecutionAllowed("attachAgentChatTerminal", env);
  const ready = await requireAllowedRunner(input);
  try {
    const raw = await Effect.runPromise(
      postConsoleRunnerPtyEffect({
        baseUrl: ready.baseUrl,
        orgId: input.orgId,
        sessionId: input.sessionId,
        body: { action: "attach" },
        env: ready.env,
      })
    );
    const snap = asSnapshot(raw, input.sessionId);
    if (snap) return snap;
  } catch {
    // Create below when attach finds no live PTY.
  }
  return createAgentChatTerminal(input);
}

export async function writeAgentChatTerminalInput(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly actorUserId: string;
  readonly isAdmin: boolean;
  readonly data: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<AgentChatPtySnapshot> {
  const env = input.env ?? process.env;
  if (isHostedExecutionBlocked(env)) {
    return writeHostedAgentChatTerminalInput({ ...input, env });
  }
  assertHostExecutionAllowed("writeAgentChatTerminalInput", env);
  const ready = await requireAllowedRunner(input);
  const raw = await Effect.runPromise(
    postConsoleRunnerPtyEffect({
      baseUrl: ready.baseUrl,
      orgId: input.orgId,
      sessionId: input.sessionId,
      body: { action: "input", data: input.data },
      env: ready.env,
    })
  );
  const snap = asSnapshot(raw, input.sessionId);
  if (!snap) throw new Error("Runner did not return a PTY.");
  return snap;
}

export async function resizeAgentChatTerminal(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly actorUserId: string;
  readonly isAdmin: boolean;
  readonly cols: number;
  readonly rows: number;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<AgentChatPtySnapshot> {
  const env = input.env ?? process.env;
  if (isHostedExecutionBlocked(env)) {
    return resizeHostedAgentChatTerminal({ ...input, env });
  }
  assertHostExecutionAllowed("resizeAgentChatTerminal", env);
  const ready = await requireAllowedRunner(input);
  const raw = await Effect.runPromise(
    postConsoleRunnerPtyEffect({
      baseUrl: ready.baseUrl,
      orgId: input.orgId,
      sessionId: input.sessionId,
      body: { action: "resize", cols: input.cols, rows: input.rows },
      env: ready.env,
    })
  );
  const snap = asSnapshot(raw, input.sessionId);
  if (!snap) throw new Error("Runner did not return a PTY.");
  return snap;
}

export async function readAgentChatTerminalScrollback(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly actorUserId: string;
  readonly isAdmin: boolean;
  readonly afterSeq?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<AgentChatPtySnapshot> {
  const env = input.env ?? process.env;
  if (isHostedExecutionBlocked(env)) {
    return readHostedAgentChatTerminalScrollback({ ...input, env });
  }
  assertHostExecutionAllowed("readAgentChatTerminalScrollback", env);
  const ready = await requireAllowedRunner(input);
  const raw = await Effect.runPromise(
    postConsoleRunnerPtyEffect({
      baseUrl: ready.baseUrl,
      orgId: input.orgId,
      sessionId: input.sessionId,
      body: { action: "read", afterSeq: input.afterSeq ?? 0 },
      env: ready.env,
    })
  );
  const snap = asSnapshot(raw, input.sessionId);
  if (!snap) throw new Error("Runner did not return a PTY.");
  return snap;
}

export async function closeAgentChatTerminal(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly actorUserId: string;
  readonly isAdmin: boolean;
  readonly reason?: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<{ readonly closed: boolean; readonly ptyId: string | null }> {
  const env = input.env ?? process.env;
  if (isHostedExecutionBlocked(env)) {
    return closeHostedAgentChatTerminal({ ...input, env });
  }
  assertHostExecutionAllowed("closeAgentChatTerminal", env);
  await loadSession({ ...input, env });
  const runner = await resolveReachableRunner(env);
  if (!runner) return { closed: false, ptyId: null };
  try {
    await Effect.runPromise(
      postConsoleRunnerPtyEffect({
        baseUrl: runner.baseUrl,
        orgId: input.orgId,
        sessionId: input.sessionId,
        body: { action: "close" },
        env,
      })
    );
  } catch {
    return { closed: false, ptyId: null };
  }
  return { closed: true, ptyId: null };
}

/** Test helper — clear in-process terminal approvals. */
export function resetAgentChatTerminalApprovals(): void {
  approvals.clear();
}
