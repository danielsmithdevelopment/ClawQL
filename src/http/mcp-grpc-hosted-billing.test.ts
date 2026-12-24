/**
 * Hosted gRPC billing hooks (metadata + per-tool), aligned with MCP HTTP billing.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as grpc from "@grpc/grpc-js";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  hostedGrpcToolCallBillingAllows,
} from "./mcp-http-billing-gate.js";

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
  });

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
});
