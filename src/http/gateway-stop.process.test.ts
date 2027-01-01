/**
 * Stopping a real gateway process with a signal, as Kubernetes does.
 */

import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { afterEach, describe, expect, it } from "vitest";

import {
  freePort,
  startGatewayProcess,
  type GatewayProcess,
} from "../test-utils/gateway-process.js";

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "stop-test", version: "1" },
  },
};
const TASKS = fileURLToPath(
  new URL("../test-utils/fixtures/gateway-stop-tasks.mjs", import.meta.url)
);

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function gatewayWith(
  env: Record<string, string> = {},
  preload: string[] = []
): Promise<GatewayProcess> {
  const gateway = await startGatewayProcess({ env, preload });
  cleanups.push(() => gateway.kill());
  return gateway;
}

/** An API whose one operation answers after `ms`, and the settings that load it. */
async function slowApi(ms: number) {
  let started = 0;
  let finished = 0;
  const server: Server = createServer((_req, res) => {
    started += 1;
    // Not reached when the gateway goes away in the middle of the call.
    res.once("finish", () => (finished += 1));
    const answer = setTimeout(() => {
      res.setHeader("content-type", "application/json");
      res.end('{"answer":"finished"}');
    }, ms);
    res.once("close", () => clearTimeout(answer));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  const spec = join(mkdtempSync(join(tmpdir(), "slow-api-")), "slow.json");
  writeFileSync(
    spec,
    JSON.stringify({
      openapi: "3.0.0",
      info: { title: "slow", version: "1" },
      servers: [{ url: `http://127.0.0.1:${port}` }],
      paths: {
        "/slow": { get: { operationId: "getSlow", responses: { 200: { description: "ok" } } } },
      },
    })
  );
  return { env: { CLAWQL_SPEC_PATHS: spec }, started: () => started, finished: () => finished };
}

async function openSession(gateway: GatewayProcess): Promise<Record<string, string>> {
  const res = await gateway.mcp(INITIALIZE);
  await res.text();
  const session = { "mcp-session-id": res.headers.get("mcp-session-id")! };
  await (
    await gateway.mcp({ jsonrpc: "2.0", method: "notifications/initialized" }, session)
  ).text();
  return session;
}

async function openStream(gateway: GatewayProcess, session: Record<string, string>) {
  const res = await fetch(`${gateway.baseUrl}/mcp`, {
    headers: { accept: "text/event-stream", authorization: `Bearer ${gateway.apiKey}`, ...session },
  });
  expect(res.status).toBe(200);
  return res;
}

const callSlow = async (
  gateway: GatewayProcess,
  session: Record<string, string>,
  signal?: AbortSignal
) => {
  const res = await gateway.mcp(
    {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "execute", arguments: { operationId: "getSlow", args: {} } },
    },
    session,
    signal
  );
  return { status: res.status, text: await res.text() };
};

const until = async (check: () => boolean | Promise<boolean>) => {
  const deadline = Date.now() + 10_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("condition not met in 10 seconds");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

/** Resolves with the exit and how long it took, or fails after `limitMs`. */
async function exitAfter(gateway: GatewayProcess, signal: "SIGTERM" | "SIGINT", limitMs: number) {
  const start = performance.now();
  gateway.child.kill(signal);
  const exit = await Promise.race([
    gateway.exited,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), limitMs)),
  ]);
  if (!exit) throw new Error(`still running ${limitMs} ms after ${signal}`);
  return { code: exit.code, signal: exit.signal, ms: exit.at - start };
}

function auditEntryTypes(gateway: GatewayProcess): string[] {
  const { DatabaseSync } = createRequire(import.meta.url)(
    "node:sqlite"
  ) as typeof import("node:sqlite");
  const db = new DatabaseSync(join(gateway.home, "worm", "clawql-worm.sqlite"), { readOnly: true });
  try {
    return db
      .prepare("SELECT * FROM worm_entries")
      .all()
      .map((row) => /"type":"([A-Z_]+)"/.exec(JSON.stringify(row).replaceAll("\\", ""))?.[1] ?? "");
  } finally {
    db.close();
  }
}

describe("gateway stop", () => {
  it.each(["SIGTERM", "SIGINT"] as const)(
    "exits 0 on %s although clients hold an MCP stream and idle connections",
    async (signal) => {
      const gateway = await gatewayWith();
      const stream = await openStream(gateway, await openSession(gateway));
      const streamEnd = stream.text();
      const exit = await exitAfter(gateway, signal, 8_000);
      expect(exit).toMatchObject({ code: 0, signal: null });
      expect(exit.ms).toBeLessThan(5_000);
      // Ended properly, not cut off: the client can reconnect at once.
      await expect(streamEnd).resolves.toBeTypeOf("string");
      expect(auditEntryTypes(gateway).at(-1)).toBe("WORM_STOPPED");
    },
    60_000
  );

  it("lets a running call finish, refuses new ones, and reports not ready", async () => {
    const api = await slowApi(2_500);
    const gateway = await gatewayWith(api.env);
    const session = await openSession(gateway);
    const running = callSlow(gateway, session);
    await until(() => api.started() === 1);

    const exit = exitAfter(gateway, "SIGTERM", 12_000);
    await until(async () => (await fetch(`${gateway.baseUrl}/healthz`)).status === 503);
    const refused = await gateway.mcp({ jsonrpc: "2.0", id: 8, method: "tools/list" }, session);
    expect(refused.status).toBe(503);
    expect(refused.headers.get("retry-after")).toBeTruthy();
    await refused.text();

    const answer = await running;
    expect(answer.status).toBe(200);
    expect(answer.text).toContain("finished");
    expect(api.started()).toBe(1);
    expect(await exit).toMatchObject({ code: 0 });
  }, 60_000);

  it("waits for a running call although its client has hung up", async () => {
    const api = await slowApi(2_500);
    const gateway = await gatewayWith(api.env);
    const session = await openSession(gateway);
    const client = new AbortController();
    const hungUp = callSlow(gateway, session, client.signal).catch(() => "hung up");
    await until(() => api.started() === 1);
    client.abort();
    expect(await hungUp).toBe("hung up");
    await new Promise((resolve) => setTimeout(resolve, 200));

    const exit = await exitAfter(gateway, "SIGTERM", 12_000);
    expect(exit.code).toBe(0);
    expect(gateway.log()).toContain("stopping, 0 request(s) running");
    expect(api.finished()).toBe(1);
    expect(exit.ms).toBeGreaterThan(1_500);
  }, 60_000);

  it("stops waiting for a call at the limit, still closes, and exits 1", async () => {
    const api = await slowApi(60_000);
    const gateway = await gatewayWith({ ...api.env, CLAWQL_SHUTDOWN_GRACE_SECONDS: "10" });
    const running = callSlow(gateway, await openSession(gateway)).catch(() => "cut off");
    await until(() => api.started() === 1);
    const exit = await exitAfter(gateway, "SIGTERM", 10_000);
    // Not 0: the call may have been in the middle of a write.
    expect(exit.code).toBe(1);
    expect(exit.ms).toBeGreaterThan(2_000);
    expect(exit.ms).toBeLessThan(5_000);
    expect(await running).toBe("cut off");
    expect(gateway.log()).toMatch(/1 request.* did not finish/);
    expect(gateway.log()).toContain("did not finish in time: running tool calls");
    expect(auditEntryTypes(gateway).at(-1)).toBe("WORM_STOPPED");
  }, 60_000);

  it("exits at once on a second signal", async () => {
    const api = await slowApi(60_000);
    const gateway = await gatewayWith(api.env);
    void callSlow(gateway, await openSession(gateway)).catch(() => undefined);
    await until(() => api.started() === 1);
    gateway.child.kill("SIGTERM");
    await until(async () => (await fetch(`${gateway.baseUrl}/healthz`)).status === 503);
    const exit = await exitAfter(gateway, "SIGTERM", 3_000);
    expect(exit).toMatchObject({ code: 143, signal: null });
    expect(exit.ms).toBeLessThan(1_000);
  }, 60_000);

  it("saves what is queued before databases close, sign-ins before invalid tokens", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "clawql-stop-queue-")), "saved.txt");
    const gateway = await gatewayWith({ TEST_STOP_TASKS: "queue", TEST_STOP_TASKS_FILE: file }, [
      TASKS,
    ]);
    expect((await exitAfter(gateway, "SIGTERM", 8_000)).code).toBe(0);
    const names = (prefix: string) => Array.from({ length: 20 }, (_, i) => `${prefix}-${i}`);
    expect(readFileSync(file, "utf8").trim().split("\n")).toEqual([
      ...names("sign-in"),
      ...names("invalid-token"),
      "closed",
    ]);
  }, 60_000);

  it("forces the exit when a queue cannot be saved in time, and says which", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "clawql-stop-stuck-")), "saved.txt");
    const gateway = await gatewayWith(
      { TEST_STOP_TASKS: "stuck", TEST_STOP_TASKS_FILE: file, CLAWQL_SHUTDOWN_GRACE_SECONDS: "10" },
      [TASKS]
    );
    const exit = await exitAfter(gateway, "SIGTERM", 9_000);
    expect(exit.code).toBe(1);
    expect(exit.ms).toBeLessThan(5_500);
    expect(gateway.log()).toContain("stuck queue");
    // Databases are closed all the same.
    expect(existsSync(file)).toBe(true);
  }, 60_000);

  it("does not wait for an idle gRPC session", async () => {
    const grpcPort = await freePort();
    const gateway = await gatewayWith({
      ENABLE_GRPC: "1",
      GRPC_BIND: "127.0.0.1",
      GRPC_PORT: String(grpcPort),
    });
    await until(() => gateway.log().includes("gRPC listening"));
    const definition = protoLoader.loadSync(
      fileURLToPath(
        new URL(
          "../../packages/mcp-grpc-transport/proto/mcp/transport/v1/mcp.proto",
          import.meta.url
        )
      ),
      { keepCase: true }
    );
    const { mcp } = grpc.loadPackageDefinition(definition) as unknown as {
      mcp: { transport: { v1: { Mcp: grpc.ServiceClientConstructor } } };
    };
    const client = new mcp.transport.v1.Mcp(
      `127.0.0.1:${grpcPort}`,
      grpc.credentials.createInsecure()
    );
    cleanups.push(() => client.close());
    const metadata = new grpc.Metadata();
    metadata.set("authorization", `Bearer ${gateway.apiKey}`);
    type Session = grpc.ClientDuplexStream<{ line: string }, { line: string }>;
    const call = (client as unknown as { Session: (m: grpc.Metadata) => Session }).Session(
      metadata
    );
    call.on("error", () => undefined);
    const answered = new Promise<{ line: string }>((resolve) => call.once("data", resolve));
    call.write({ line: JSON.stringify(INITIALIZE) });
    expect((await answered).line).toContain("serverInfo");

    const exit = await exitAfter(gateway, "SIGTERM", 8_000);
    expect(exit.code).toBe(0);
    expect(exit.ms).toBeLessThan(5_000);
  }, 60_000);
});
