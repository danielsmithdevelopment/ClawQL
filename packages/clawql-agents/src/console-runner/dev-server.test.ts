import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mintAgentChatRunnerTokenEffect } from "clawql-auth";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { DEV_SERVER_URL_REFUSED } from "./dev-server.js";
import { discoverSessionListenPorts } from "./port-discovery.js";
import { createConsoleRunnerServer } from "./http-server.js";
import {
  CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
  type SessionEnvelope,
} from "./session-protocol.js";

const RUNNER_SECRET = "runner-dev-server-secret";
const SIGNING_ENV = {
  CLAWQL_MCP_OAUTH_SIGNING_SECRET: "test-mcp-oauth-signing-secret-32b!!",
} as NodeJS.ProcessEnv;

async function listenRunner(home: string) {
  const { server } = createConsoleRunnerServer({
    hostLabel: "runner-dev-server",
    authToken: RUNNER_SECRET,
    env: {
      ...process.env,
      ...SIGNING_ENV,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
    },
    resolveLaunch: () => null,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no runner port");
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

async function mint(sessionId: string): Promise<string> {
  const minted = await Effect.runPromise(
    mintAgentChatRunnerTokenEffect({
      orgId: "org_live",
      sessionId,
      env: SIGNING_ENV,
    })
  );
  return minted.accessToken;
}

async function postDevServer(
  baseUrl: string,
  sessionId: string,
  body: Record<string, unknown>
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}/v1/dev-server`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${RUNNER_SECRET}`,
      "x-clawql-runner-credential": await mint(sessionId),
    },
    body: JSON.stringify({ sessionId, ...body }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function postSession(baseUrl: string, envelope: SessionEnvelope): Promise<SessionEnvelope[]> {
  const res = await fetch(`${baseUrl}/v1/session`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${RUNNER_SECRET}`,
      "x-clawql-runner-credential": await mint(envelope.sessionId),
    },
    body: JSON.stringify(envelope),
  });
  expect(res.ok).toBe(true);
  return (await res.json()) as SessionEnvelope[];
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("managed runner dev servers", () => {
  it("starts the recorded command so the port is discoverable, then settle stops it and its child", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-dev-server-"));
    const workspace = join(
      home,
      "orgs",
      "org_live",
      "Dashboard",
      "agent-workspaces",
      "acs_dev_server"
    );
    await mkdir(workspace, { recursive: true });
    const childPidPath = join(workspace, "child.pid");
    const cachePath = join(workspace, "npm-cache.path");
    const script = join(workspace, "listen.mjs");
    await writeFile(
      script,
      `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
writeFileSync(${JSON.stringify(childPidPath)}, String(child.pid));
writeFileSync(${JSON.stringify(cachePath)}, process.env.npm_config_cache ?? "");
createServer((_req, res) => res.end("dev-ok")).listen(0, "127.0.0.1");
`,
      "utf8"
    );
    const { server, baseUrl } = await listenRunner(home);
    const sessionId = "acs_dev_server";
    try {
      await postSession(baseUrl, {
        protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
        direction: "console_to_runner",
        sessionId,
        seq: 1,
        at: new Date().toISOString(),
        event: {
          type: "session.start",
          orgId: "org_live",
          workspaceRoot: workspace,
          codingAgent: null,
          modelId: null,
        },
      });

      const refused = await postDevServer(baseUrl, sessionId, {
        action: "start",
        workspaceRoot: "/tmp/caller-supplied-dev-server-cwd",
        url: "http://127.0.0.1:4173/",
        command: `node ${script}`,
      });
      expect(refused.status).toBe(400);
      expect(refused.body.error).toBe(DEV_SERVER_URL_REFUSED);

      const started = await postDevServer(baseUrl, sessionId, {
        action: "start",
        workspaceRoot: "/tmp/caller-supplied-dev-server-cwd",
        command: `node ${script}`,
      });
      expect(started.status).toBe(200);
      expect(started.body.running).toBe(true);
      const pid = Number(started.body.pid);
      expect(Number.isFinite(pid)).toBe(true);

      const ports = await discoverSessionListenPorts({ workspaceRoot: workspace });
      expect(ports.length).toBeGreaterThan(0);
      const listed = Array.isArray(started.body.ports) ? started.body.ports : [];
      expect(listed.length).toBeGreaterThan(0);

      const childPid = Number(
        await import("node:fs/promises").then((fs) => fs.readFile(childPidPath, "utf8"))
      );
      const recordedCache = await import("node:fs/promises").then((fs) =>
        fs.readFile(cachePath, "utf8")
      );
      expect(recordedCache.endsWith("/clawql-build-npm-cache/org_live")).toBe(true);
      expect(alive(pid)).toBe(true);
      expect(alive(childPid)).toBe(true);

      await postSession(baseUrl, {
        protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
        direction: "console_to_runner",
        sessionId,
        seq: 2,
        at: new Date().toISOString(),
        event: { type: "session.close" },
      });

      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && (alive(pid) || alive(childPid))) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(alive(pid)).toBe(false);
      expect(alive(childPid)).toBe(false);
      const after = await discoverSessionListenPorts({ workspaceRoot: workspace });
      expect(
        after.some((row) =>
          listed.some((startedPort) => (startedPort as { port?: number }).port === row.port)
        )
      ).toBe(false);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    }
  }, 20_000);
});
