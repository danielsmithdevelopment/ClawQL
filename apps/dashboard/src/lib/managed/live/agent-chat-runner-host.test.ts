import { createServer } from "node:http";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { formatAgentChatHostBadge } from "@/lib/managed/agent-chat-host-view";
import {
  attachConsoleRunnerSessionEffect,
  localFallbackHostLabel,
  probeAgentChatRunnerEffect,
  resolveAgentChatRunnerBaseUrl,
  resolveAgentChatRunnerHostEffect,
  postConsoleRunnerEnvelopeEffect,
} from "@/lib/managed/live/agent-chat-runner-host";
import { CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION, type SessionEnvelope } from "clawql-agents";

describe("agent chat runner host (Track D2)", () => {
  it("formats remote and local fallback badges", () => {
    expect(formatAgentChatHostBadge({ runnerKind: "remote", hostLabel: "runner-host-1" })).toBe(
      "Computer · runner-host-1"
    );
    expect(
      formatAgentChatHostBadge({
        runnerKind: "local_fallback",
        hostLabel: "local-cli@cursor",
      })
    ).toBe("Local fallback · local-cli@cursor");
    expect(formatAgentChatHostBadge({ runnerKind: null, hostLabel: null })).toBeNull();
  });

  it("ignores empty or disabled runner URLs", () => {
    expect(resolveAgentChatRunnerBaseUrl({})).toBeNull();
    expect(
      resolveAgentChatRunnerBaseUrl({
        CLAWQL_AGENT_CHAT_RUNNER_URL: "http://127.0.0.1:9",
        CLAWQL_AGENT_CHAT_RUNNER_DISABLED: "1",
      })
    ).toBeNull();
    expect(resolveAgentChatRunnerBaseUrl({ CLAWQL_AGENT_CHAT_RUNNER_URL: "not-a-url" })).toBeNull();
  });

  it("falls back to local CLI when the runner is unreachable", async () => {
    const host = await Effect.runPromise(
      resolveAgentChatRunnerHostEffect({
        env: {
          CLAWQL_AGENT_CHAT_RUNNER_URL: "http://127.0.0.1:9",
          CLAWQL_AGENT_CHAT_RUNNER_PROBE_MS: "200",
          CLAWQL_AGENT_CHAT_LOCAL_HOST_LABEL: "local-cli@test",
        },
      })
    );
    expect(host).toEqual({
      runnerKind: "local_fallback",
      hostLabel: "local-cli@test",
      runnerBaseUrl: null,
    });
    expect(localFallbackHostLabel({ CLAWQL_AGENT_CHAT_LOCAL_HOST_LABEL: "x" })).toBe("x");
  });

  it("prefers a reachable runner and posts session envelopes", async () => {
    const envelopes: SessionEnvelope[] = [];
    const server = createServer((req, res) => {
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ hostLabel: "runner-host-1" }));
        return;
      }
      if (req.url === "/v1/session" && req.method === "POST") {
        const chunks: Buffer[] = [];
        req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        req.on("end", () => {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as SessionEnvelope;
          envelopes.push(body);
          if (body.event.type === "session.start") {
            const reply: SessionEnvelope = {
              protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
              direction: "runner_to_console",
              sessionId: body.sessionId,
              seq: body.seq + 1,
              at: new Date().toISOString(),
              event: {
                type: "session.started",
                hostLabel: "runner-host-1",
                workspaceRoot: "/work/demo",
                codingAgent: "cursor",
                runnerKind: "remote",
              },
            };
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify([reply]));
            return;
          }
          if (body.event.type === "session.attach") {
            const reply: SessionEnvelope = {
              protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
              direction: "runner_to_console",
              sessionId: body.sessionId,
              seq: (body.seq ?? 0) + 1,
              at: new Date().toISOString(),
              event: {
                type: "session.status",
                status: "working",
                reason: null,
              },
            };
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify([reply]));
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify([]));
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const baseUrl = `http://127.0.0.1:${address.port}`;
    try {
      const probe = await Effect.runPromise(probeAgentChatRunnerEffect({ baseUrl }));
      expect(probe).toEqual({ ok: true, hostLabel: "runner-host-1" });

      const host = await Effect.runPromise(
        resolveAgentChatRunnerHostEffect({
          env: { CLAWQL_AGENT_CHAT_RUNNER_URL: baseUrl },
        })
      );
      expect(host.runnerKind).toBe("remote");
      expect(host.hostLabel).toBe("runner-host-1");
      expect(host.runnerBaseUrl).toBe(baseUrl);

      const started = await Effect.runPromise(
        postConsoleRunnerEnvelopeEffect({
          baseUrl,
          orgId: "org_live",
          env: {
            CLAWQL_AGENT_CHAT_RUNNER_TOKEN: "runner-test-secret",
            CLAWQL_MCP_OAUTH_SIGNING_SECRET: "test-mcp-oauth-signing-secret-32b!!",
          },
          envelope: {
            protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
            direction: "console_to_runner",
            sessionId: "acs_demo",
            seq: 1,
            at: "2026-12-18T00:00:00.000Z",
            event: {
              type: "session.start",
              orgId: "org_live",
              workspaceRoot: "/work/demo",
              codingAgent: "cursor",
              modelId: "composer",
              hostPreference: "runner",
            },
          },
        })
      );
      expect(started).toHaveLength(1);
      expect(started[0]?.event.type).toBe("session.started");
      expect(envelopes[0]?.event.type).toBe("session.start");

      const attached = await Effect.runPromise(
        attachConsoleRunnerSessionEffect({
          baseUrl,
          sessionId: "acs_demo",
          orgId: "org_live",
          lastSeq: null,
          env: {
            CLAWQL_AGENT_CHAT_RUNNER_TOKEN: "runner-test-secret",
            CLAWQL_MCP_OAUTH_SIGNING_SECRET: "test-mcp-oauth-signing-secret-32b!!",
          },
        })
      );
      expect(attached).toHaveLength(1);
      expect(envelopes.some((row) => row.event.type === "session.attach")).toBe(true);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });
});
