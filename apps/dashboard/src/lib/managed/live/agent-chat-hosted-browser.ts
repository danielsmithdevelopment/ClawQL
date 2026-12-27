/**
 * Console view of the runner-hosted browser (ADR 0024).
 * The console does not embed Chromium and does not fall back to an iframe.
 */
import { Effect } from "effect";

import { ensureDefaultAgentChatRunner } from "@/lib/managed/live/agent-chat-default-runner";
import { assertHostExecutionAllowed } from "@/lib/managed/live/hosted-execution-guard";
import {
  resolveAgentChatRunnerBaseUrl,
  resolveAgentChatRunnerHostEffect,
} from "@/lib/managed/live/agent-chat-runner-host";
import { assertSessionWorkspaceEffect } from "@/lib/managed/live/agent-chat-workspace-invariant";
import {
  appendAgentChatActivity,
  getAgentChatSessionEffect,
  mutateAgentChatJournalEffect,
  type AgentChatBrowserCapture,
  type AgentChatSession,
} from "@/lib/managed/live/agent-session-journal";

export const BROWSER_UNAVAILABLE_MESSAGE = "The browser is unavailable.";

export type HostedBrowserPort = {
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
  if (!secret) throw new Error(BROWSER_UNAVAILABLE_MESSAGE);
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

async function resolveRunnerBrowserTarget(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<{ baseUrl: string; workspaceRoot: string; headers: Record<string, string> }> {
  const env = input.env ?? process.env;
  assertHostExecutionAllowed("hostedBrowserRunner", env);
  await ensureDefaultAgentChatRunner(env);
  const host = await Effect.runPromise(resolveAgentChatRunnerHostEffect({ env }));
  const baseUrl = host.runnerBaseUrl ?? resolveAgentChatRunnerBaseUrl(env);
  if (host.runnerKind !== "remote" || !baseUrl) {
    throw new Error(BROWSER_UNAVAILABLE_MESSAGE);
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

async function postRunnerBrowser(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly body: Record<string, unknown>;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<Response> {
  const target = await resolveRunnerBrowserTarget(input);
  return fetch(`${target.baseUrl}/v1/browser`, {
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
}

function unavailablePayload(status = 503) {
  return {
    ok: false as const,
    status,
    body: { error: "browser_unavailable", message: BROWSER_UNAVAILABLE_MESSAGE },
  };
}

export async function readHostedBrowserStatus(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<{
  readonly available: boolean;
  readonly running: boolean;
  readonly url: string | null;
  readonly reason: string | null;
  readonly ports: readonly HostedBrowserPort[];
}> {
  assertHostExecutionAllowed("readHostedBrowserStatus", input.env ?? process.env);
  try {
    const statusRes = await postRunnerBrowser({
      ...input,
      body: { action: "start" },
    });
    const portsRes = await postRunnerBrowser({
      ...input,
      body: { action: "ports" },
    });
    const portsBody = (await portsRes.json().catch(() => ({}))) as {
      ports?: HostedBrowserPort[];
    };
    if (!statusRes.ok) {
      return {
        available: false,
        running: false,
        url: null,
        reason: BROWSER_UNAVAILABLE_MESSAGE,
        ports: portsBody.ports ?? [],
      };
    }
    const statusBody = (await statusRes.json()) as {
      status?: {
        available?: boolean;
        running?: boolean;
        url?: string | null;
        reason?: string | null;
      };
    };
    return {
      available: Boolean(statusBody.status?.available && statusBody.status?.running),
      running: Boolean(statusBody.status?.running),
      url: statusBody.status?.url ?? null,
      reason: statusBody.status?.reason ?? null,
      ports: portsBody.ports ?? [],
    };
  } catch {
    return {
      available: false,
      running: false,
      url: null,
      reason: BROWSER_UNAVAILABLE_MESSAGE,
      ports: [],
    };
  }
}

export async function fetchHostedBrowserFrame(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<{ readonly bytes: Buffer; readonly mimeType: string; readonly url: string | null }> {
  assertHostExecutionAllowed("fetchHostedBrowserFrame", input.env ?? process.env);
  const target = await resolveRunnerBrowserTarget(input);
  const frameUrl = new URL(`${target.baseUrl}/v1/browser/frame`);
  frameUrl.searchParams.set("sessionId", input.sessionId);
  frameUrl.searchParams.set("workspaceRoot", target.workspaceRoot);
  const res = await fetch(frameUrl, { headers: target.headers });
  if (!res.ok) throw new Error(BROWSER_UNAVAILABLE_MESSAGE);
  const bytes = Buffer.from(await res.arrayBuffer());
  return {
    bytes,
    mimeType: res.headers.get("content-type") || "image/jpeg",
    url: res.headers.get("x-clawql-browser-url"),
  };
}

export async function postHostedBrowserAction(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly body: Record<string, unknown>;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<{ readonly status: number; readonly body: unknown }> {
  assertHostExecutionAllowed("postHostedBrowserAction", input.env ?? process.env);
  try {
    const res = await postRunnerBrowser(input);
    const body = await res.json().catch(() => ({}));
    if (res.status === 503) {
      return {
        status: 503,
        body: { error: "browser_unavailable", message: BROWSER_UNAVAILABLE_MESSAGE },
      };
    }
    return { status: res.status, body };
  } catch {
    return unavailablePayload();
  }
}

export function formatVisualReplyDraft(capture: AgentChatBrowserCapture): string {
  return [
    "Visual reply from the hosted browser",
    `URL: ${capture.url}`,
    `Element: ${capture.selector}`,
    "HTML:",
    capture.html,
    "CSS:",
    capture.css,
    `Capture: ${capture.id}`,
  ].join("\n");
}

export async function journalHostedBrowserCapture(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly capture: Omit<AgentChatBrowserCapture, "id" | "at">;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<{ readonly session: AgentChatSession; readonly capture: AgentChatBrowserCapture }> {
  const mimeType: "image/png" | "image/jpeg" =
    input.capture.mimeType === "image/jpeg" ? "image/jpeg" : "image/png";
  const imageBase64 = input.capture.pngBase64.slice(0, 400_000);
  const filename =
    input.capture.filename?.trim() ||
    (mimeType === "image/jpeg" ? "preview-capture.jpg" : "preview-capture.png");
  const dataUrl = `data:${mimeType};base64,${imageBase64}`;
  const recorded: AgentChatBrowserCapture = {
    ...input.capture,
    id: `cap_${Date.now().toString(16)}`,
    at: new Date().toISOString(),
    html: input.capture.html.slice(0, 20_000),
    css: input.capture.css.slice(0, 8_000),
    mimeType,
    filename,
    dataUrl,
    pngBase64: imageBase64,
  };
  const session = await Effect.runPromise(
    mutateAgentChatJournalEffect({
      orgId: input.orgId,
      env: input.env,
      mutate: (sessions) => {
        const current = sessions.find((row) => row.id === input.sessionId);
        if (!current) throw new Error("Session not found");
        const captures = [...(current.browserCaptures ?? []), recorded].slice(-20);
        const next = appendAgentChatActivity(
          {
            ...current,
            lastBrowserCapture: recorded,
            browserCaptures: captures,
            updatedAt: recorded.at,
          },
          "status",
          "Hosted browser capture",
          `${recorded.selector} ${recorded.url}`
        );
        return {
          sessions: sessions.map((row) => (row.id === input.sessionId ? next : row)),
          result: next,
        };
      },
    })
  );
  return { session, capture: recorded };
}
