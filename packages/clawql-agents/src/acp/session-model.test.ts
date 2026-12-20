import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { Effect } from "effect";

import { AgentClientProtocol, makeAgentClientProtocolDuplexLayer } from "./client.js";
import { applyAcpSessionModelEffect } from "./session-model.js";
import { ACP_PROTOCOL_VERSION } from "./types.js";
import type { JsonRpcMessage } from "./transport.js";

function startModelAgent(input: {
  readonly configOptions?: unknown;
  readonly models?: unknown;
  readonly rejectModel?: string;
  readonly captured: { method: string; params: unknown }[];
}): {
  readonly clientLayer: ReturnType<typeof makeAgentClientProtocolDuplexLayer>;
} {
  const toClient = new PassThrough();
  const toAgent = new PassThrough();
  const clientLayer = makeAgentClientProtocolDuplexLayer({
    readable: toClient,
    writable: toAgent,
  });
  let buf = "";
  toAgent.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    let idx: number;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line) as JsonRpcMessage;
      if (!("method" in msg) || !("id" in msg) || msg.id === undefined) continue;
      input.captured.push({ method: msg.method, params: msg.params });
      if (msg.method === "initialize") {
        toClient.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: ACP_PROTOCOL_VERSION },
          })}\n`
        );
        continue;
      }
      if (msg.method === "session/new") {
        toClient.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              sessionId: "sess_model",
              ...(input.configOptions ? { configOptions: input.configOptions } : {}),
              ...(input.models ? { models: input.models } : {}),
            },
          })}\n`
        );
        continue;
      }
      if (msg.method === "session/set_config_option") {
        const params = (msg.params ?? {}) as { value?: string };
        if (input.rejectModel && params.value === input.rejectModel) {
          toClient.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32602, message: "model not available" },
            })}\n`
          );
          continue;
        }
        toClient.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              configOptions: [{ id: "model", category: "model", currentValue: params.value ?? "" }],
            },
          })}\n`
        );
        continue;
      }
      if (msg.method === "session/set_model") {
        const params = (msg.params ?? {}) as { modelId?: string };
        if (input.rejectModel && params.modelId === input.rejectModel) {
          toClient.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32602, message: "model not available" },
            })}\n`
          );
          continue;
        }
        toClient.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { models: { currentModelId: params.modelId ?? "" } },
          })}\n`
        );
      }
    }
  });
  return { clientLayer };
}

describe("applyAcpSessionModelEffect", () => {
  it("sets a selected model through session/set_config_option", async () => {
    const captured: { method: string; params: unknown }[] = [];
    const { clientLayer } = startModelAgent({
      captured,
      configOptions: [
        {
          id: "model",
          category: "model",
          currentValue: "fake/model",
          options: [{ value: "fake/model" }, { value: "fake/other" }],
        },
      ],
    });
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const acp = yield* AgentClientProtocol;
        yield* acp.initialize();
        const created = yield* acp.newSession({ cwd: "/tmp/workspace" });
        return yield* applyAcpSessionModelEffect({
          sessionId: created.sessionId,
          session: created,
          requestedModelId: "fake/other",
        });
      }).pipe(Effect.provide(clientLayer))
    );
    expect(result.applied).toBe(true);
    expect(result.method).toBe("session/set_config_option");
    expect(result.reportedModel).toBe("fake/other");
    expect(captured.some((row) => row.method === "session/set_config_option")).toBe(true);
    expect(
      captured.find((row) => row.method === "session/set_config_option")?.params
    ).toMatchObject({
      sessionId: "sess_model",
      configId: "model",
      value: "fake/other",
    });
  });

  it("sets a selected model through session/set_model when the agent offers models", async () => {
    const captured: { method: string; params: unknown }[] = [];
    const { clientLayer } = startModelAgent({
      captured,
      models: {
        currentModelId: "legacy/a",
        availableModels: [{ modelId: "legacy/a" }, { modelId: "legacy/b" }],
      },
    });
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const acp = yield* AgentClientProtocol;
        yield* acp.initialize();
        const created = yield* acp.newSession({ cwd: "/tmp/workspace" });
        return yield* applyAcpSessionModelEffect({
          sessionId: created.sessionId,
          session: created,
          requestedModelId: "legacy/b",
        });
      }).pipe(Effect.provide(clientLayer))
    );
    expect(result.applied).toBe(true);
    expect(result.method).toBe("session/set_model");
    expect(result.reportedModel).toBe("legacy/b");
    expect(captured.find((row) => row.method === "session/set_model")?.params).toMatchObject({
      sessionId: "sess_model",
      modelId: "legacy/b",
    });
  });

  it("records an honest note when the agent rejects the selected model", async () => {
    const captured: { method: string; params: unknown }[] = [];
    const { clientLayer } = startModelAgent({
      captured,
      rejectModel: "fake/other",
      configOptions: [{ id: "model", category: "model", currentValue: "fake/model" }],
    });
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const acp = yield* AgentClientProtocol;
        yield* acp.initialize();
        const created = yield* acp.newSession({ cwd: "/tmp/workspace" });
        return yield* applyAcpSessionModelEffect({
          sessionId: created.sessionId,
          session: created,
          requestedModelId: "fake/other",
        });
      }).pipe(Effect.provide(clientLayer))
    );
    expect(result.applied).toBe(false);
    expect(result.reportedModel).toBe("fake/model");
    expect(result.note).toContain("did not accept the selected model fake/other");
    expect(result.note).toContain("The picker did not change the model this agent ran.");
  });

  it("does not call a model method when the picker stays on Agent default", async () => {
    const captured: { method: string; params: unknown }[] = [];
    const { clientLayer } = startModelAgent({
      captured,
      configOptions: [{ id: "model", category: "model", currentValue: "fake/model" }],
    });
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const acp = yield* AgentClientProtocol;
        yield* acp.initialize();
        const created = yield* acp.newSession({ cwd: "/tmp/workspace" });
        return yield* applyAcpSessionModelEffect({
          sessionId: created.sessionId,
          session: created,
          requestedModelId: "Agent default",
        });
      }).pipe(Effect.provide(clientLayer))
    );
    expect(result.applied).toBe(true);
    expect(result.method).toBeNull();
    expect(captured.some((row) => row.method === "session/set_config_option")).toBe(false);
    expect(captured.some((row) => row.method === "session/set_model")).toBe(false);
  });
});
