import { createServer } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import {
  CONTINUITY_LOCAL_FALLBACK_LOST,
  CONTINUITY_LOCAL_MODEL_LOST,
  CONTINUITY_REMOTE_LOST,
  CONTINUITY_REMOTE_SURVIVED,
  attachShowsLiveAgentProcess,
  classifyWorkingTurnContinuity,
} from "./agent-chat-continuity";
import { reconcileOrphanAgentChatSessionsEffect } from "./agent-chat-turn";
import {
  createAgentChatSession,
  listAgentChatSessionsEffect,
  mutateAgentChatJournalEffect,
} from "./agent-session-journal";

async function tempHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), "clawql-agent-chat-continuity-"));
}

function liveEnv(home: string): NodeJS.ProcessEnv {
  process.env.CLAWQL_E2E_HARNESS = "1";
  if (process.env.NODE_ENV === "production") process.env.NODE_ENV = "test";
  return {
    ...process.env,
    CLAWQL_HOME: home,
    CLAWQL_MANAGED_MULTI_TENANT: "0",
    CLAWQL_MANAGED_DATA_SOURCE: "live",
    NODE_ENV: process.env.NODE_ENV === "production" ? "test" : process.env.NODE_ENV || "test",
    CLAWQL_E2E_HARNESS: "1",
    CLAWQL_AGENT_CHAT_RUNNER_TOKEN: "runner-test-secret",
    CLAWQL_MCP_OAUTH_SIGNING_SECRET: "test-mcp-oauth-signing-secret-32b!!",
  };
}

describe("Agent Chat continuity journal (ACH-08)", () => {
  it("classifies remote survived, remote lost, local_fallback lost, and local model lost", () => {
    expect(
      classifyWorkingTurnContinuity({
        status: "working",
        liveTurnPresent: false,
        runnerKind: "remote",
        providerId: "opencode",
        remoteProcessSurvived: true,
      }).reason
    ).toBe(CONTINUITY_REMOTE_SURVIVED);
    expect(
      classifyWorkingTurnContinuity({
        status: "working",
        liveTurnPresent: false,
        runnerKind: "remote",
        providerId: "opencode",
        remoteProcessSurvived: false,
      }).reason
    ).toBe(CONTINUITY_REMOTE_LOST);
    expect(
      classifyWorkingTurnContinuity({
        status: "working",
        liveTurnPresent: false,
        runnerKind: "local_fallback",
        providerId: "opencode",
        remoteProcessSurvived: null,
      }).reason
    ).toBe(CONTINUITY_LOCAL_FALLBACK_LOST);
    expect(
      classifyWorkingTurnContinuity({
        status: "working",
        liveTurnPresent: false,
        runnerKind: "local_fallback",
        providerId: "local",
        remoteProcessSurvived: null,
      }).reason
    ).toBe(CONTINUITY_LOCAL_MODEL_LOST);
    expect(
      attachShowsLiveAgentProcess([{ event: { type: "session.error", code: "unknown_session" } }])
    ).toBe(false);
  });

  it("journals that the runner still has the agent process", async () => {
    const home = await tempHome();
    const runner = createServer((req, res) => {
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, hostLabel: "runner-host-1" }));
        return;
      }
      if (req.method === "POST" && req.url === "/v1/session") {
        const chunks: Buffer[] = [];
        req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        req.on("end", () => {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            sessionId: string;
            seq: number;
          };
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify([
              {
                protocolVersion: 1,
                direction: "runner_to_console",
                sessionId: body.sessionId,
                seq: (body.seq ?? 0) + 1,
                at: new Date().toISOString(),
                event: { type: "session.status", status: "working", reason: null },
              },
            ])
          );
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => runner.listen(0, "127.0.0.1", resolve));
    const address = runner.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const env = {
      ...liveEnv(home),
      CLAWQL_AGENT_CHAT_RUNNER_URL: `http://127.0.0.1:${address.port}`,
    };
    try {
      const created = await Effect.runPromise(
        mutateAgentChatJournalEffect({
          orgId: "org_live",
          env,
          mutate: (sessions) => {
            const session = {
              ...createAgentChatSession({
                title: "Remote working",
                codingAgent: "OpenCode",
                providerId: "opencode",
                providerLabel: "OpenCode",
                modelId: "Agent default",
                createdByUserId: "user_dana",
              }),
              status: "working" as const,
              runnerKind: "remote" as const,
              hostLabel: "runner-host-1",
            };
            return { sessions: [session, ...sessions], result: session };
          },
        })
      );
      await Effect.runPromise(reconcileOrphanAgentChatSessionsEffect({ orgId: "org_live", env }));
      const rows = await Effect.runPromise(listAgentChatSessionsEffect({ orgId: "org_live", env }));
      const latest = rows.find((row) => row.id === created.id);
      expect(latest?.status).toBe("working");
      expect(latest?.messages.some((row) => row.text === CONTINUITY_REMOTE_SURVIVED)).toBe(true);
    } finally {
      await new Promise<void>((resolve, reject) =>
        runner.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });

  it("journals that the runner does not have the agent process", async () => {
    const home = await tempHome();
    const runner = createServer((req, res) => {
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, hostLabel: "runner-host-1" }));
        return;
      }
      if (req.method === "POST" && req.url === "/v1/session") {
        const chunks: Buffer[] = [];
        req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        req.on("end", () => {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            sessionId: string;
            seq: number;
          };
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify([
              {
                protocolVersion: 1,
                direction: "runner_to_console",
                sessionId: body.sessionId,
                seq: (body.seq ?? 0) + 1,
                at: new Date().toISOString(),
                event: {
                  type: "session.error",
                  code: "unknown_session",
                  message: "Runner has no live session for that id.",
                  retryable: false,
                },
              },
            ])
          );
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => runner.listen(0, "127.0.0.1", resolve));
    const address = runner.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const env = {
      ...liveEnv(home),
      CLAWQL_AGENT_CHAT_RUNNER_URL: `http://127.0.0.1:${address.port}`,
    };
    try {
      const created = await Effect.runPromise(
        mutateAgentChatJournalEffect({
          orgId: "org_live",
          env,
          mutate: (sessions) => {
            const session = {
              ...createAgentChatSession({
                title: "Remote lost",
                codingAgent: "OpenCode",
                providerId: "opencode",
                providerLabel: "OpenCode",
                modelId: "Agent default",
                createdByUserId: "user_dana",
              }),
              status: "working" as const,
              runnerKind: "remote" as const,
              hostLabel: "runner-host-1",
              messages: [
                {
                  id: "msg_prior",
                  role: "agent" as const,
                  text: "prior reply still on the thread",
                  at: new Date().toISOString(),
                },
              ],
            };
            return { sessions: [session, ...sessions], result: session };
          },
        })
      );
      await Effect.runPromise(reconcileOrphanAgentChatSessionsEffect({ orgId: "org_live", env }));
      const rows = await Effect.runPromise(listAgentChatSessionsEffect({ orgId: "org_live", env }));
      const latest = rows.find((row) => row.id === created.id);
      expect(latest?.status).toBe("blocked");
      expect(latest?.messages.some((row) => row.text === CONTINUITY_REMOTE_LOST)).toBe(true);
      expect(latest?.messages.some((row) => row.text === "prior reply still on the thread")).toBe(
        true
      );
    } finally {
      await new Promise<void>((resolve, reject) =>
        runner.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });

  it("journals that a local_fallback turn did not survive", async () => {
    const home = await tempHome();
    const env = {
      ...liveEnv(home),
      CLAWQL_AGENT_CHAT_RUNNER_DISABLED: "1",
    };
    const created = await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org_live",
        env,
        mutate: (sessions) => {
          const session = {
            ...createAgentChatSession({
              title: "Local ACP",
              codingAgent: "OpenCode",
              providerId: "opencode",
              providerLabel: "OpenCode",
              modelId: "Agent default",
              createdByUserId: "user_dana",
            }),
            status: "working" as const,
            runnerKind: "local_fallback" as const,
            hostLabel: "local",
          };
          return { sessions: [session, ...sessions], result: session };
        },
      })
    );
    await Effect.runPromise(reconcileOrphanAgentChatSessionsEffect({ orgId: "org_live", env }));
    const rows = await Effect.runPromise(listAgentChatSessionsEffect({ orgId: "org_live", env }));
    const latest = rows.find((row) => row.id === created.id);
    expect(latest?.status).toBe("blocked");
    expect(latest?.messages.some((row) => row.text === CONTINUITY_LOCAL_FALLBACK_LOST)).toBe(true);
    expect(
      latest?.messages.some((row) => /survive/i.test(row.text) && /parked/i.test(row.text))
    ).toBe(false);
  });

  it("journals that a local-model turn did not survive the restart", async () => {
    const home = await tempHome();
    const env = {
      ...liveEnv(home),
      CLAWQL_AGENT_CHAT_RUNNER_DISABLED: "1",
    };
    const created = await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org_live",
        env,
        mutate: (sessions) => {
          const session = {
            ...createAgentChatSession({
              title: "Local model",
              codingAgent: null,
              providerId: "local",
              providerLabel: "Local model",
              modelId: "qwen2.5:0.5b",
              createdByUserId: "user_dana",
            }),
            status: "working" as const,
            runnerKind: "local_fallback" as const,
            hostLabel: "local",
          };
          return { sessions: [session, ...sessions], result: session };
        },
      })
    );
    await Effect.runPromise(reconcileOrphanAgentChatSessionsEffect({ orgId: "org_live", env }));
    const rows = await Effect.runPromise(listAgentChatSessionsEffect({ orgId: "org_live", env }));
    const latest = rows.find((row) => row.id === created.id);
    expect(latest?.status).toBe("blocked");
    expect(latest?.messages.some((row) => row.text === CONTINUITY_LOCAL_MODEL_LOST)).toBe(true);
    expect(latest?.messages.some((row) => row.text.includes("Local ACP"))).toBe(false);
  });
});
