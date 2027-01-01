import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { maybeStartGrpcMcpServer } from "./server.js";

type Line = { line: string };
type Session = grpc.ClientDuplexStream<Line, Line>;
type Answer = { id: number; result?: unknown; error?: { message: string } };

const protoFile = join(
  fileURLToPath(new URL("..", import.meta.url)),
  "proto/mcp/transport/v1/mcp.proto"
);

/** A server whose `slow` tool answers when `finish` runs, with one open session. */
async function startWithSession() {
  let finish = (): void => undefined;
  let called = false;
  const finished = new Promise<void>((resolve) => (finish = resolve));
  const started = await maybeStartGrpcMcpServer({
    bindAddress: "127.0.0.1:0",
    createMcpServer: () => {
      const server = new McpServer({ name: "stop-test", version: "0.0.0" });
      server.registerTool("slow", { description: "slow" }, async () => {
        called = true;
        await finished;
        return { content: [{ type: "text", text: "finished" }] };
      });
      return server;
    },
  });
  if (!started) throw new Error("expected server");
  const { mcp } = grpc.loadPackageDefinition(
    protoLoader.loadSync(protoFile, { keepCase: true })
  ) as unknown as { mcp: { transport: { v1: { Mcp: grpc.ServiceClientConstructor } } } };
  const client = new mcp.transport.v1.Mcp(started.address, grpc.credentials.createInsecure());
  const session = (client as unknown as { Session: () => Session }).Session();
  const answers: Answer[] = [];
  let ended = false;
  session.on("data", ({ line }) => answers.push(JSON.parse(line) as Answer));
  session.on("end", () => (ended = true));
  session.on("error", () => (ended = true));
  const request = (id: number, method: string, params: unknown = {}) =>
    session.write({ line: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
  const answer = async (id: number) => {
    await vi.waitFor(() => expect(answers.map((each) => each.id)).toContain(id));
    return answers.find((each) => each.id === id)!;
  };
  request(1, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "stop-test", version: "1" },
  });
  await answer(1);
  request(2, "tools/call", { name: "slow", arguments: {} });
  await vi.waitFor(() => expect(called).toBe(true));
  return { started, client, session, request, answer, finish, ended: () => ended };
}

describe("gRPC server shutdown", () => {
  beforeEach(() => {
    vi.stubEnv("ENABLE_GRPC", "1");
    vi.stubEnv("ENABLE_GRPC_REFLECTION", "0");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("answers the running call of a session, refuses new ones, then ends the session", async () => {
    const { started, client, request, answer, finish, ended } = await startWithSession();
    let stopped = false;
    const shutdown = started.shutdown({ limitMs: 10_000 }).then(() => (stopped = true));
    request(3, "tools/list");
    expect((await answer(3)).error?.message).toMatch(/stopping/);
    expect(stopped).toBe(false);

    finish();
    expect(JSON.stringify((await answer(2)).result)).toContain("finished");
    await shutdown;
    await vi.waitFor(() => expect(ended()).toBe(true));
    client.close();
  });

  it("does not wait for a cancelled call", async () => {
    const { started, client, session } = await startWithSession();
    session.write({
      line: JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: 2 },
      }),
    });
    const start = performance.now();
    await started.shutdown({ limitMs: 10_000 });
    expect(performance.now() - start).toBeLessThan(5_000);
    client.close();
  });

  it("cuts off a call that outlasts the limit", async () => {
    const { started, client, ended } = await startWithSession();
    const start = performance.now();
    await started.shutdown({ limitMs: 300 });
    expect(performance.now() - start).toBeGreaterThan(250);
    expect(performance.now() - start).toBeLessThan(3_000);
    await vi.waitFor(() => expect(ended()).toBe(true));
    client.close();
  });
});
