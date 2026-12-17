import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import {
  AgentClientProtocol,
  makeAcpTestPair,
  makeAgentClientProtocolDuplexLayer,
} from "./client.js";
import { ACP_PROTOCOL_VERSION } from "./types.js";
import type { JsonRpcMessage } from "./transport.js";

describe("AgentClientProtocol", () => {
  it("initialize → authenticate → session/new → prompt against fake agent", async () => {
    const updates: string[] = [];
    const { clientLayer, runFakeAgent } = makeAcpTestPair({
      onUpdate: (update) => {
        const text = update.content?.text;
        if (typeof text === "string") updates.push(text);
      },
    });
    runFakeAgent();

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const acp = yield* AgentClientProtocol;
        const init = yield* acp.initialize();
        expect(init.protocolVersion).toBe(ACP_PROTOCOL_VERSION);
        expect(init.agentInfo?.name).toBe("fake-acp-agent");
        yield* acp.authenticate("cursor_login");
        const session = yield* acp.newSession({ cwd: "/tmp/workspace" });
        expect(session.sessionId).toBe("sess_test_1");
        const prompt = yield* acp.prompt({
          sessionId: session.sessionId,
          prompt: [{ type: "text", text: "Say hello" }],
        });
        expect(prompt.stopReason).toBe("end_turn");
        yield* acp.close();
        return { sessionId: session.sessionId, updates };
      }).pipe(Effect.provide(clientLayer))
    );

    expect(result.sessionId).toBe("sess_test_1");
    expect(result.updates.join("")).toContain("hello from fake agent");
  });

  it("rejects a permission request when no handler is installed", async () => {
    const toClient = new PassThrough();
    const toAgent = new PassThrough();
    const clientLayer = makeAgentClientProtocolDuplexLayer({
      readable: toClient,
      writable: toAgent,
    });

    const permissionReply = new Promise<JsonRpcMessage>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("permission reply timed out")), 5_000);
      let buf = "";
      toAgent.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        let idx: number;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line) as JsonRpcMessage;
          if ("method" in msg && msg.method === "initialize" && "id" in msg) {
            toClient.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: ACP_PROTOCOL_VERSION,
                  agentInfo: { name: "fake-acp-agent", version: "0.0.0" },
                },
              })}\n`
            );
            continue;
          }
          if (!("method" in msg) && "id" in msg && msg.id === 7) {
            clearTimeout(timer);
            resolve(msg);
          }
        }
      });
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const acp = yield* AgentClientProtocol;
        yield* acp.initialize();
      }).pipe(Effect.provide(clientLayer))
    );

    toClient.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "session/request_permission",
        params: { sessionId: "sess_test_1" },
      })}\n`
    );

    const reply = await permissionReply;
    expect(reply).toMatchObject({
      id: 7,
      result: { outcome: { outcome: "selected", optionId: "reject-once" } },
    });
  });

  it("still allows once when a handler approves", async () => {
    const toClient = new PassThrough();
    const toAgent = new PassThrough();
    const clientLayer = makeAgentClientProtocolDuplexLayer({
      readable: toClient,
      writable: toAgent,
      handlers: {
        onPermission: () => ({ outcome: "selected", optionId: "allow-once" }),
      },
    });

    const permissionReply = new Promise<JsonRpcMessage>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("permission reply timed out")), 5_000);
      let buf = "";
      toAgent.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        let idx: number;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line) as JsonRpcMessage;
          if ("method" in msg && msg.method === "initialize" && "id" in msg) {
            toClient.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: ACP_PROTOCOL_VERSION,
                  agentInfo: { name: "fake-acp-agent", version: "0.0.0" },
                },
              })}\n`
            );
            continue;
          }
          if (!("method" in msg) && "id" in msg && msg.id === 8) {
            clearTimeout(timer);
            resolve(msg);
          }
        }
      });
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const acp = yield* AgentClientProtocol;
        yield* acp.initialize();
      }).pipe(Effect.provide(clientLayer))
    );

    toClient.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 8,
        method: "session/request_permission",
        params: { sessionId: "sess_test_1" },
      })}\n`
    );

    const reply = await permissionReply;
    expect(reply).toMatchObject({
      id: 8,
      result: { outcome: { outcome: "selected", optionId: "allow-once" } },
    });
  });
});
