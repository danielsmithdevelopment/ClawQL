import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mintAgentChatRunnerTokenEffect } from "clawql-auth";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { assertConsoleRunnerBindAllowed, createConsoleRunnerServer } from "./http-server.js";
import {
  CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
  type SessionEnvelope,
} from "./session-protocol.js";

function fakeAcpAgent(reply: string, captureNewSessionPath = ""): string {
  return `#!/usr/bin/env node
const captureNewSessionPath = ${JSON.stringify(captureNewSessionPath)};
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, authMethods: [] } }) + "\\n");
    } else if (msg.method === "session/new") {
      if (captureNewSessionPath) {
        require("node:fs").writeFileSync(captureNewSessionPath, JSON.stringify(msg.params ?? {}));
      }
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_fake", configOptions: [{ id: "model", category: "model", currentValue: "fake" }] } }) + "\\n");
    } else if (msg.method === "session/set_config_option") {
      const value = msg.params && msg.params.value;
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [{ id: "model", category: "model", currentValue: value || "fake" }] } }) + "\\n");
    } else if (msg.method === "session/prompt") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: ${JSON.stringify(reply)} + " " + process.cwd() } } } }) + "\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
    }
  }
});
`;
}

const RUNNER_SECRET = "runner-test-secret";
const SIGNING_ENV = {
  CLAWQL_MCP_OAUTH_SIGNING_SECRET: "test-mcp-oauth-signing-secret-32b!!",
} as NodeJS.ProcessEnv;

async function post(
  baseUrl: string,
  envelope: SessionEnvelope,
  orgId = "org_live"
): Promise<SessionEnvelope[]> {
  const minted = await Effect.runPromise(
    mintAgentChatRunnerTokenEffect({
      orgId,
      sessionId: envelope.sessionId,
      env: SIGNING_ENV,
    })
  );
  const res = await fetch(`${baseUrl}/v1/session`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${RUNNER_SECRET}`,
      "x-clawql-runner-credential": minted.accessToken,
    },
    body: JSON.stringify(envelope),
  });
  expect(res.ok).toBe(true);
  return (await res.json()) as SessionEnvelope[];
}

describe("console runner HTTP host", () => {
  it("owns the ACP child across attach after the console drops", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-runner-"));
    const workspace = join(root, "orgs", "org_live", "Dashboard", "agent-workspaces", "acs_runner");
    await mkdir(workspace, { recursive: true });
    const agentPath = join(root, "fake-acp");
    await writeFile(agentPath, fakeAcpAgent("runner-ok"), "utf8");
    await chmod(agentPath, 0o755);

    const { server } = createConsoleRunnerServer({
      hostLabel: "runner-test",
      authToken: RUNNER_SECRET,
      env: { ...SIGNING_ENV, CLAWQL_HOME: root, CLAWQL_MANAGED_MULTI_TENANT: "1" },
      resolveLaunch: () => ({ command: agentPath, args: [] }),
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      const health = await fetch(`${baseUrl}/health`);
      expect(health.ok).toBe(true);

      const started = await post(baseUrl, {
        protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
        direction: "console_to_runner",
        sessionId: "acs_runner",
        seq: 1,
        at: new Date().toISOString(),
        event: {
          type: "session.start",
          orgId: "org_live",
          workspaceRoot: workspace,
          codingAgent: "opencode",
          modelId: "fake",
          hostPreference: "runner",
          mcpServers: [{ name: "clawql", url: "http://127.0.0.1:9/mcp" }],
        },
      });
      const startedEvent = started.find((row) => row.event.type === "session.started");
      expect(startedEvent?.event.type).toBe("session.started");
      if (startedEvent?.event.type === "session.started") {
        expect(startedEvent.event.workspaceRoot).toBe(workspace);
      }

      const prompted = await post(baseUrl, {
        protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
        direction: "console_to_runner",
        sessionId: "acs_runner",
        seq: 2,
        at: new Date().toISOString(),
        event: { type: "session.prompt", text: "hello" },
      });
      expect(
        prompted.some(
          (row) =>
            row.event.type === "message.append" && row.event.text === `runner-ok ${workspace}`
        )
      ).toBe(true);

      const attached = await post(baseUrl, {
        protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
        direction: "console_to_runner",
        sessionId: "acs_runner",
        seq: 3,
        at: new Date().toISOString(),
        event: { type: "session.attach", lastSeq: 0 },
      });
      expect(attached.length).toBeGreaterThan(started.length);
      expect(
        attached.some(
          (row) =>
            row.event.type === "message.append" && row.event.text === `runner-ok ${workspace}`
        )
      ).toBe(true);

      const bare = await fetch(`${baseUrl}/v1/session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(bare.status).toBe(401);

      const other = await Effect.runPromise(
        mintAgentChatRunnerTokenEffect({
          orgId: "org_other",
          sessionId: "acs_runner",
          env: SIGNING_ENV,
        })
      );
      const crossed = await fetch(`${baseUrl}/v1/session`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${RUNNER_SECRET}`,
          "x-clawql-runner-credential": other.accessToken,
        },
        body: JSON.stringify({
          protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
          direction: "console_to_runner",
          sessionId: "acs_runner",
          seq: 4,
          at: new Date().toISOString(),
          event: { type: "session.attach", lastSeq: 0 },
        }),
      });
      expect(crossed.status).toBe(200);
      const crossedBody = (await crossed.json()) as SessionEnvelope[];
      expect(crossedBody[0]?.event.type).toBe("session.error");
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });

  it("omits mcpServers when starting OpenClaw ACP", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-runner-openclaw-"));
    const workspace = join(
      root,
      "orgs",
      "org_live",
      "Dashboard",
      "agent-workspaces",
      "acs_openclaw"
    );
    await mkdir(workspace, { recursive: true });
    const capturePath = join(root, "session-new.json");
    const agentPath = join(root, "fake-openclaw");
    await writeFile(agentPath, fakeAcpAgent("openclaw-ok", capturePath), "utf8");
    await chmod(agentPath, 0o755);

    const { server } = createConsoleRunnerServer({
      hostLabel: "runner-test",
      authToken: RUNNER_SECRET,
      env: { ...SIGNING_ENV, CLAWQL_HOME: root, CLAWQL_MANAGED_MULTI_TENANT: "1" },
      resolveLaunch: () => ({ command: agentPath, args: [] }),
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      const started = await post(baseUrl, {
        protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
        direction: "console_to_runner",
        sessionId: "acs_openclaw",
        seq: 1,
        at: new Date().toISOString(),
        event: {
          type: "session.start",
          orgId: "org_live",
          workspaceRoot: workspace,
          codingAgent: "openclaw",
          modelId: "fake",
          hostPreference: "runner",
          mcpServers: [{ name: "clawql", url: "http://127.0.0.1:9/mcp" }],
        },
      });
      expect(started.some((row) => row.event.type === "session.started")).toBe(true);
      const prompted = await post(baseUrl, {
        protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
        direction: "console_to_runner",
        sessionId: "acs_openclaw",
        seq: 2,
        at: new Date().toISOString(),
        event: { type: "session.prompt", text: "hello" },
      });
      expect(
        prompted.some(
          (row) =>
            row.event.type === "message.append" && row.event.text === `openclaw-ok ${workspace}`
        )
      ).toBe(true);
      const captured = JSON.parse(await readFile(capturePath, "utf8")) as { mcpServers?: unknown };
      expect(Object.hasOwn(captured, "mcpServers")).toBe(false);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });

  it("refuses a non-loopback bind when the runner secret is missing", () => {
    expect(() => assertConsoleRunnerBindAllowed("0.0.0.0", "")).toThrow(/non-loopback/);
    expect(() => assertConsoleRunnerBindAllowed("127.0.0.1", "")).not.toThrow();
  });
});

describe("T40 console runner HTTP host", () => {
  async function withRunner(run: (port: number) => Promise<void>): Promise<void> {
    const { server } = createConsoleRunnerServer({
      hostLabel: "runner-test",
      authToken: RUNNER_SECRET,
      env: { ...SIGNING_ENV, CLAWQL_HOME: await mkdtemp(join(tmpdir(), "clawql-runner-t40-")) },
      resolveLaunch: () => null,
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    try {
      await run(address.port);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }

  it("ACH-05 answers 401 to a session call without a bearer before the body has arrived", async () => {
    await withRunner(async (port) => {
      const status = await new Promise<number | undefined>((resolve, reject) => {
        const req = request(
          {
            host: "127.0.0.1",
            port,
            path: "/v1/session",
            method: "POST",
            headers: { "content-type": "application/json", "content-length": "1000000" },
          },
          (res) => {
            resolve(res.statusCode);
            req.destroy();
          }
        );
        req.on("error", reject);
        // The body is announced but never finished, so a runner that reads it first never answers.
        req.write('{"protocolVersion":');
      });
      expect(status).toBe(401);
    });
  });

  it("ACH-06 refuses a credential that names another session of the same org", async () => {
    await withRunner(async (port) => {
      const call = async (claimedSession: string) => {
        const { accessToken } = await Effect.runPromise(
          mintAgentChatRunnerTokenEffect({
            orgId: "org_live",
            sessionId: claimedSession,
            env: SIGNING_ENV,
          })
        );
        return fetch(`http://127.0.0.1:${port}/v1/session`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${RUNNER_SECRET}`,
            "x-clawql-runner-credential": accessToken,
          },
          body: JSON.stringify({
            protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
            direction: "console_to_runner",
            sessionId: "acs_mine",
            seq: 1,
            at: new Date().toISOString(),
            event: { type: "session.attach", lastSeq: 0 },
          }),
        });
      };
      const other = await call("acs_other");
      expect(other.status).toBe(401);
      expect(await other.json()).toEqual({ error: "unauthorized" });
      expect((await call("acs_mine")).status).toBe(200);
    });
  });

  it("ACH-07 returns only the host status from /health without credentials", async () => {
    await withRunner(async (port) => {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, hostLabel: "runner-test" });
    });
  });
});
