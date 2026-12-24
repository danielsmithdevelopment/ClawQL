/**
 * Hosted gRPC billing hooks (metadata + per-tool), aligned with MCP HTTP billing.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { mkdtemp } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  createOrg,
  patchOrgBilling,
  resetOrgCreditsForTests,
} from "../../packages/clawql-payments/src/credits/org.js";
import { callToolServerStreamingGrpc, lastNonEmptyCallToolText } from "mcp-grpc-transport";
import {
  grpcBillingClaimsFromAuthContext,
  hostedGrpcMetadataBillingAllows,
  hostedGrpcSessionJsonRpcAllows,
  hostedGrpcToolCallBillingAllows,
} from "./mcp-http-billing-gate.js";

const grpcProtoRoot = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../packages/mcp-grpc-transport/proto"
);

async function sessionJsonRpcExchange(
  address: string,
  afterInit: (call: grpc.ClientDuplexStream<{ line?: string }, { line?: string }>) => void
): Promise<Array<Record<string, unknown>>> {
  const def = protoLoader.loadSync([join(grpcProtoRoot, "mcp/transport/v1/mcp.proto")], {
    includeDirs: [grpcProtoRoot],
    keepCase: true,
    longs: String,
    enums: String,
    defaults: true,
    oneofs: true,
  });
  const pkg = grpc.loadPackageDefinition(def) as {
    mcp: { transport: { v1: { Mcp: grpc.ServiceClientConstructor } } };
  };
  const Client = pkg.mcp.transport.v1.Mcp;
  const mcpClient = new Client(address, grpc.credentials.createInsecure());
  const call = mcpClient.session();
  const received: Array<Record<string, unknown>> = [];

  try {
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("session timeout")), 20_000);
      const finish = () => {
        clearTimeout(t);
        resolve();
      };
      call.on("data", (msg: { line?: string }) => {
        const line = msg?.line;
        if (!line) return;
        const j = JSON.parse(line) as Record<string, unknown>;
        received.push(j);
        if (j.id === 1 && j.result) {
          call.write({
            line: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
          });
          afterInit(call);
        }
        if (j.id === 3 && (j.result !== undefined || j.error !== undefined)) {
          finish();
        }
      });
      call.on("error", (e) => {
        clearTimeout(t);
        reject(e);
      });
      call.write({
        line: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "billing-session-test", version: "0.0.0" },
          },
        }),
      });
    });
  } finally {
    call.end();
    mcpClient.close();
  }
  return received;
}

async function startHostedGrpcTestServer(options: {
  orgId?: string;
  toolName?: string;
}): Promise<{ address: string; shutdown: () => Promise<void> }> {
  const { maybeStartGrpcMcpServer } = await import("mcp-grpc-transport");
  const started = await maybeStartGrpcMcpServer({
    createMcpServer: () => {
      const server = new McpServer(
        { name: "grpc-billing-test", version: "0.0.0" },
        {
          capabilities: { tools: {} },
        }
      );
      server.tool(options.toolName ?? "search", "test tool", { query: z.string() }, async () => ({
        content: [{ type: "text", text: "ok" }],
      }));
      server.tool("memory_ingest", "write tool", { body: z.string() }, async () => ({
        content: [{ type: "text", text: "written" }],
      }));
      return server;
    },
    authorizeMetadata: async () => {
      const claims = { orgId: options.orgId, tenantId: options.orgId };
      const billingOk = await hostedGrpcMetadataBillingAllows(claims, process.env);
      if (!billingOk) return false;
      return {
        ok: true as const,
        orgId: options.orgId,
        tenantId: options.orgId,
        sub: "grpc-test-sub",
      };
    },
    authorizeToolCall: async (ctx, input) =>
      hostedGrpcToolCallBillingAllows(
        grpcBillingClaimsFromAuthContext(ctx),
        input.toolName,
        input.arguments,
        process.env
      ),
    authorizeSessionJsonRpc: async (ctx, body) =>
      hostedGrpcSessionJsonRpcAllows(grpcBillingClaimsFromAuthContext(ctx), body, process.env),
    bindAddress: "127.0.0.1:0",
  });
  if (!started) throw new Error("gRPC server did not start");
  return {
    address: started.address,
    shutdown: () => started.shutdown(),
  };
}

describe("hosted gRPC billing hooks", () => {
  const cleanups: Array<() => Promise<void>> = [];
  const prev: Record<string, string | undefined> = {};

  function stash(keys: string[]) {
    for (const k of keys) prev[k] = process.env[k];
  }
  function restore() {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }

  beforeEach(async () => {
    stash([
      "ENABLE_GRPC",
      "ENABLE_GRPC_REFLECTION",
      "GRPC_BIND",
      "GRPC_PORT",
      "GRPC_TLS_CERT_PATH",
      "GRPC_TLS_KEY_PATH",
      "CLAWQL_HOME",
      "CLAWQL_CREDITS_ENABLED",
      "CLAWQL_HOSTED_BILLING",
      "CLAWQL_PRICE_FILE",
    ]);
    process.env.ENABLE_GRPC = "1";
    process.env.ENABLE_GRPC_REFLECTION = "0";
    delete process.env.GRPC_TLS_CERT_PATH;
    delete process.env.GRPC_TLS_KEY_PATH;
    process.env.GRPC_BIND = "127.0.0.1";
    process.env.GRPC_PORT = "0";
    process.env.CLAWQL_CREDITS_ENABLED = "1";
    process.env.CLAWQL_HOSTED_BILLING = "1";
    process.env.CLAWQL_PRICE_FILE = new URL(
      "../../packages/clawql-payments/src/plans/stripe-prices.test.json",
      import.meta.url
    ).pathname;
    const home = await mkdtemp(join(tmpdir(), "clawql-grpc-hosted-billing-"));
    process.env.CLAWQL_HOME = home;
    await resetOrgCreditsForTests(process.env);
  });

  afterEach(async () => {
    while (cleanups.length) {
      const c = cleanups.pop();
      if (c) await c();
    }
    restore();
  }, 30_000);

  it("hostedGrpcMetadataBillingAllows is true for a paid active org", async () => {
    await createOrg(
      {
        orgId: "paid-active",
        billingAdminTenantId: "admin",
        planId: "clock-small",
        stripeCustomerId: "cus_paid",
        stripeSubscriptionId: "sub_paid",
      },
      process.env
    );
    await patchOrgBilling(
      {
        orgId: "paid-active",
        stripeSubscriptionStatus: "active",
        stripeCurrentPeriodEndUnix: Math.floor(Date.now() / 1000) + 86_400,
      },
      process.env
    );
    expect(
      await hostedGrpcMetadataBillingAllows(
        { orgId: "paid-active", tenantId: "paid-active" },
        process.env
      )
    ).toBe(true);
  });

  it("allows CallTool search for a read-only org in the retention window", async () => {
    await createOrg(
      {
        orgId: "readonly-grpc",
        billingAdminTenantId: "admin",
        planId: "clock-small",
        stripeCustomerId: "cus_ro",
        stripeSubscriptionId: "sub_ro",
      },
      process.env
    );
    const now = Math.floor(Date.now() / 1000);
    await patchOrgBilling(
      {
        orgId: "readonly-grpc",
        stripeSubscriptionStatus: "canceled",
        stripeCurrentPeriodEndUnix: now - 10,
        cancelAtPeriodEnd: false,
      },
      process.env
    );

    const { address, shutdown } = await startHostedGrpcTestServer({ orgId: "readonly-grpc" });
    cleanups.push(shutdown);

    const messages = await callToolServerStreamingGrpc({
      address,
      credentials: grpc.credentials.createInsecure(),
      toolName: "search",
      arguments: { query: "billing" },
    });
    expect(lastNonEmptyCallToolText(messages)).toBe("ok");
  });

  it("refuses CallTool for a no-plan org", async () => {
    await createOrg({ orgId: "noplan-grpc", billingAdminTenantId: "admin" }, process.env);

    const { address, shutdown } = await startHostedGrpcTestServer({ orgId: "noplan-grpc" });
    cleanups.push(shutdown);

    await expect(
      callToolServerStreamingGrpc({
        address,
        credentials: grpc.credentials.createInsecure(),
        toolName: "search",
        arguments: { query: "x" },
      })
    ).rejects.toMatchObject({
      code: grpc.status.UNAUTHENTICATED,
    });
  });

  it("allows CallTool for a paid active org", async () => {
    await createOrg(
      {
        orgId: "paid-grpc",
        billingAdminTenantId: "admin",
        planId: "clock-small",
        stripeCustomerId: "cus_ok",
        stripeSubscriptionId: "sub_ok",
      },
      process.env
    );
    await patchOrgBilling(
      {
        orgId: "paid-grpc",
        stripeSubscriptionStatus: "active",
        stripeCurrentPeriodEndUnix: Math.floor(Date.now() / 1000) + 86_400,
      },
      process.env
    );

    const { address, shutdown } = await startHostedGrpcTestServer({ orgId: "paid-grpc" });
    cleanups.push(shutdown);

    const messages = await callToolServerStreamingGrpc({
      address,
      credentials: grpc.credentials.createInsecure(),
      toolName: "search",
      arguments: { query: "ok" },
    });
    expect(lastNonEmptyCallToolText(messages)).toBe("ok");
  });

  it("refuses write tools for a read-only org", async () => {
    await createOrg(
      {
        orgId: "readonly-write",
        billingAdminTenantId: "admin",
        planId: "clock-small",
        stripeCustomerId: "cus_rw",
        stripeSubscriptionId: "sub_rw",
      },
      process.env
    );
    const now = Math.floor(Date.now() / 1000);
    await patchOrgBilling(
      {
        orgId: "readonly-write",
        stripeSubscriptionStatus: "canceled",
        stripeCurrentPeriodEndUnix: now - 10,
      },
      process.env
    );

    const { address, shutdown } = await startHostedGrpcTestServer({ orgId: "readonly-write" });
    cleanups.push(shutdown);

    await expect(
      callToolServerStreamingGrpc({
        address,
        credentials: grpc.credentials.createInsecure(),
        toolName: "memory_ingest",
        arguments: { body: "x" },
      })
    ).rejects.toMatchObject({
      code: grpc.status.UNAUTHENTICATED,
    });
  });

  it("refuses Session tools/call memory_ingest for a read-only org", async () => {
    await createOrg(
      {
        orgId: "readonly-session",
        billingAdminTenantId: "admin",
        planId: "clock-small",
        stripeCustomerId: "cus_sess",
        stripeSubscriptionId: "sub_sess",
      },
      process.env
    );
    const now = Math.floor(Date.now() / 1000);
    await patchOrgBilling(
      {
        orgId: "readonly-session",
        stripeSubscriptionStatus: "canceled",
        stripeCurrentPeriodEndUnix: now - 10,
      },
      process.env
    );

    const { address, shutdown } = await startHostedGrpcTestServer({ orgId: "readonly-session" });
    cleanups.push(shutdown);

    const lines = await sessionJsonRpcExchange(address, (call) => {
      call.write({
        line: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "memory_ingest", arguments: { body: "x" } },
        }),
      });
    });

    const toolResponse = lines.find((line) => line.id === 3);
    expect(toolResponse?.error).toBeDefined();
    expect(toolResponse?.result).toBeUndefined();
  }, 30_000);

  it("allows Session tools/call search for a read-only org", async () => {
    await createOrg(
      {
        orgId: "readonly-session-read",
        billingAdminTenantId: "admin",
        planId: "clock-small",
        stripeCustomerId: "cus_sess_ro",
        stripeSubscriptionId: "sub_sess_ro",
      },
      process.env
    );
    const now = Math.floor(Date.now() / 1000);
    await patchOrgBilling(
      {
        orgId: "readonly-session-read",
        stripeSubscriptionStatus: "canceled",
        stripeCurrentPeriodEndUnix: now - 10,
      },
      process.env
    );

    const { address, shutdown } = await startHostedGrpcTestServer({
      orgId: "readonly-session-read",
    });
    cleanups.push(shutdown);

    const lines = await sessionJsonRpcExchange(address, (call) => {
      call.write({
        line: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "search", arguments: { query: "ok" } },
        }),
      });
    });

    const toolResponse = lines.find((line) => line.id === 3);
    expect(toolResponse?.error).toBeUndefined();
    expect(toolResponse?.result).toBeDefined();
  }, 30_000);
});
