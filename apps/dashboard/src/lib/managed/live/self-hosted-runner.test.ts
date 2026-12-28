/**
 * T40 rows about the runner that a self-hosted console starts for itself. The
 * runner is the real detached program, and the console that is restarted is a
 * separate process. Process facts are read from /proc, so this needs Linux.
 */
import { spawn } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ensureDefaultAgentChatRunner } from "@/lib/managed/live/agent-chat-default-runner";
import {
  attachConsoleRunnerSessionEffect,
  resolveAgentChatRunnerHostEffect,
} from "@/lib/managed/live/agent-chat-runner-host";
import { startSupabaseStub } from "@/test-utils/d6b-wire-harness";
import { waitFor } from "../../../../test-utils/paired-computer-harness";
import { spawnReplicaNode } from "../../../../test-utils/two-server-harness";

const SCRIPT = "scripts/agent-chat-runner-host.mjs";

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

type RunnerProcess = { readonly pid: number; readonly env: Record<string, string> };

/** The running runner program that was given this port. */
function runnerOnPort(port: number): RunnerProcess | null {
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      if (!readFileSync(`/proc/${name}/cmdline`, "utf8").includes(SCRIPT)) continue;
      const env = Object.fromEntries(
        readFileSync(`/proc/${name}/environ`, "utf8")
          .split("\0")
          .filter(Boolean)
          .map((row) => [row.slice(0, row.indexOf("=")), row.slice(row.indexOf("=") + 1)])
      );
      if (env.CLAWQL_AGENT_CHAT_RUNNER_PORT === String(port)) return { pid: Number(name), env };
    } catch {
      // The process ended while it was being read.
    }
  }
  return null;
}

/** Local addresses that listen on this port, as the kernel lists them. */
function listeningOn(port: number): string[] {
  const hexPort = port.toString(16).toUpperCase().padStart(4, "0");
  return ["tcp", "tcp6"].flatMap((file) =>
    readFileSync(`/proc/net/${file}`, "utf8")
      .split("\n")
      .slice(1)
      .map((line) => line.trim().split(/\s+/))
      .filter((row) => row[1]?.endsWith(`:${hexPort}`) && row[3] === "0A")
      .map((row) => (row[1] ?? "").split(":")[0] ?? "")
  );
}

const LOOPBACK = "0100007F";

const healthy = async (port: number): Promise<boolean> => {
  try {
    return (await fetch(`http://127.0.0.1:${port}/health`)).ok;
  } catch {
    return false;
  }
};

describe.skipIf(process.platform !== "linux")("T40 the runner a self-hosted console starts", () => {
  let port: number;
  const homes: string[] = [];

  const consoleEnv = async (): Promise<NodeJS.ProcessEnv> => {
    const home = await mkdtemp(join(tmpdir(), "clawql-self-hosted-runner-"));
    homes.push(home);
    return {
      NODE_ENV: "development",
      CLAWQL_HOME: home,
      CLAWQL_AGENT_CHAT_RUNNER_PORT: String(port),
      CLAWQL_MCP_OAUTH_SIGNING_SECRET: "self-hosted-runner-signing-secret-32b!!",
    };
  };

  beforeEach(async () => {
    port = await freePort();
    // The console never starts a runner inside a test run, so look like a real one.
    vi.stubEnv("VITEST", "");
    for (const name of ["URL", "TOKEN", "DISABLED", "BIND"]) {
      vi.stubEnv(`CLAWQL_AGENT_CHAT_RUNNER_${name}`, undefined);
    }
  });

  afterEach(async () => {
    const runner = runnerOnPort(port);
    if (runner) {
      process.kill(runner.pid, "SIGKILL");
      await waitFor("the runner to stop", () => !runnerOnPort(port));
    }
    vi.unstubAllEnvs();
    for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
  });

  it("ACH-01 starts a detached runner on loopback and uses it once its health check answers", async () => {
    const env = await consoleEnv();
    expect(runnerOnPort(port)).toBeNull();
    // One request waits up to four seconds. On a busy machine a later one finds it.
    const host = await waitFor("the runner to answer", async () => {
      const resolved = await Effect.runPromise(resolveAgentChatRunnerHostEffect({ env }));
      return resolved.runnerKind === "remote" ? resolved : null;
    });
    expect(host).toMatchObject({
      runnerBaseUrl: `http://127.0.0.1:${port}`,
    });
    expect(runnerOnPort(port)).not.toBeNull();
    expect(await healthy(port)).toBe(true);
    expect(listeningOn(port)).toEqual([LOOPBACK]);
  }, 30_000);

  it("ACH-01 does not use a runner whose health check fails", async () => {
    const paths: string[] = [];
    const sick = createServer((req, res) => {
      paths.push(req.url ?? "");
      res.writeHead(503).end();
    });
    await new Promise<void>((resolve) => sick.listen(port, "127.0.0.1", resolve));
    try {
      const host = await Effect.runPromise(
        resolveAgentChatRunnerHostEffect({ env: await consoleEnv() })
      );
      expect(host).toMatchObject({ runnerKind: "local_fallback", runnerBaseUrl: null });
      expect(new Set(paths)).toEqual(new Set(["/health"]));
    } finally {
      sick.closeAllConnections();
      await new Promise((resolve) => sick.close(resolve));
    }
  }, 30_000);

  it("ACH-02 keeps the runner alive when the console restarts, and the new console uses it", async () => {
    const stub = await startSupabaseStub();
    stub.users.set("tok", {
      id: "user-1",
      email: "ops@example.test",
      app_metadata: { role: "Admin", org_id: "org_self", org_name: "Self" },
      user_metadata: {},
    });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...(await consoleEnv()),
      CLAWQL_CONSOLE_SURFACE: "managed",
      NEXT_PUBLIC_CLAWQL_CONSOLE_SURFACE: "managed",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      NEXT_PUBLIC_SUPABASE_URL: stub.baseUrl,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: stub.anonKey,
    };
    const startConsole = () =>
      spawnReplicaNode({ name: "console", home: env.CLAWQL_HOME ?? "", env });
    const openAgentChat = (server: Awaited<ReturnType<typeof startConsole>>) =>
      server.call<{ status: number; body: string }>({
        op: "route",
        method: "GET",
        path: "/api/managed/agent-chat",
        headers: { authorization: "Bearer tok", host: "127.0.0.1:3040" },
      });
    try {
      const first = await startConsole();
      const opened = await openAgentChat(first);
      expect(opened.status, opened.body).toBe(200);
      const before = runnerOnPort(port);
      expect(before).not.toBeNull();
      process.kill(first.pid, "SIGKILL");
      await waitFor("the first console to stop", async () =>
        first.call({ op: "ping" }).then(
          () => false,
          () => true
        )
      );

      expect(runnerOnPort(port)?.pid).toBe(before?.pid);
      expect(await healthy(port)).toBe(true);
      const second = await startConsole();
      try {
        expect((await openAgentChat(second)).status).toBe(200);
        expect(second.pid).not.toBe(first.pid);
        expect(runnerOnPort(port)?.pid).toBe(before?.pid);
      } finally {
        await second.close();
      }
    } finally {
      await stub.close();
    }
  }, 60_000);

  it("ACH-03 makes a random token for each install, gives it to both processes, and never calls without it", async () => {
    const env = await consoleEnv();
    await ensureDefaultAgentChatRunner(env);
    const path = join(env.CLAWQL_HOME ?? "", "Dashboard", "agent-chat-runner.token");
    const token = readFileSync(path, "utf8").trim();
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(env.CLAWQL_AGENT_CHAT_RUNNER_TOKEN).toBe(token);
    expect(runnerOnPort(port)?.env.CLAWQL_AGENT_CHAT_RUNNER_TOKEN).toBe(token);

    const requests: string[] = [];
    const attach = (callEnv: NodeJS.ProcessEnv) =>
      Effect.runPromise(
        attachConsoleRunnerSessionEffect({
          baseUrl: `http://127.0.0.1:${port}`,
          sessionId: "acs_none",
          orgId: "org_self",
          env: callEnv,
          fetchImpl: (input, init) => {
            requests.push(String(input));
            return fetch(input, init);
          },
        })
      );
    // The runner accepts the token: it answers about the session, not with 401.
    expect((await attach(env))[0]?.event).toMatchObject({ code: "unknown_session" });
    expect(requests).toHaveLength(1);
    await expect(attach({ ...env, CLAWQL_AGENT_CHAT_RUNNER_TOKEN: "" })).rejects.toThrow(
      /RUNNER_TOKEN is required/
    );
    expect(requests).toHaveLength(1);
    await expect(attach({ ...env, CLAWQL_AGENT_CHAT_RUNNER_TOKEN: "wrong" })).rejects.toThrow(
      /401/
    );

    process.kill(runnerOnPort(port)?.pid ?? 0, "SIGKILL");
    await waitFor("the runner to stop", () => !runnerOnPort(port));
    const other = await consoleEnv();
    await ensureDefaultAgentChatRunner(other);
    expect(other.CLAWQL_AGENT_CHAT_RUNNER_TOKEN).toMatch(/^[0-9a-f]{64}$/);
    expect(other.CLAWQL_AGENT_CHAT_RUNNER_TOKEN).not.toBe(token);
  }, 30_000);

  it("ACH-04 refuses to listen beyond this computer without a secret", async () => {
    const start = async (token: string | undefined) => {
      const child = spawn(process.execPath, [SCRIPT], {
        env: {
          PATH: process.env.PATH,
          ...(await consoleEnv()),
          CLAWQL_AGENT_CHAT_RUNNER_BIND: "0.0.0.0",
          ...(token ? { CLAWQL_AGENT_CHAT_RUNNER_TOKEN: token } : {}),
        },
        stdio: ["ignore", "ignore", "pipe"],
      });
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
      return { child, stderr: () => stderr };
    };
    const refused = await start(undefined);
    const code = await new Promise((resolve) => refused.child.on("exit", resolve));
    expect(code).toBe(1);
    expect(refused.stderr()).toContain("CLAWQL_AGENT_CHAT_RUNNER_TOKEN is required");
    expect(listeningOn(port)).toEqual([]);

    // With a secret the same address works, so the refusal is about the secret.
    const allowed = await start("a-secret");
    await waitFor("the runner to listen", () => listeningOn(port).length > 0);
    expect(listeningOn(port)).toEqual(["00000000"]);
    allowed.child.kill("SIGKILL");
  }, 30_000);
});
