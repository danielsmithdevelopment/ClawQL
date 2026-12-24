/**
 * Hosted billing gate on gRPC MCP after API-key auth succeeds.
 */
import { afterEach, describe, expect, it } from "vitest";
import * as grpc from "@grpc/grpc-js";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { createOrg, resetOrgCreditsForTests } from "../../clawql-payments/src/credits/org.js";
import { maybeStartGrpcMcpServer } from "./server.js";
import { setHostedGrpcBillingCheck } from "./hosted-billing-gate.js";
import { callToolServerStreamingGrpc } from "./grpc-call-tool-client.js";

async function hostedPaymentsAllow(
  auth: { orgId?: string; tenantId?: string },
  env: NodeJS.ProcessEnv
): Promise<boolean> {
  const { Effect } = await import("effect");
  const { billingRulesEnabled, loadOrgBillingAccess } = await import("clawql-payments");
  if (!Effect.runSync(billingRulesEnabled(env))) return true;
  const orgId = auth.orgId?.trim() || auth.tenantId?.trim() || "";
  if (!orgId) return false;
  const access = await loadOrgBillingAccess(orgId, env);
  return !(access.refused || access.readOnly);
}

describe("gRPC hosted billing gate", () => {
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

  afterEach(async () => {
    while (cleanups.length) {
      const c = cleanups.pop();
      if (c) await c();
    }
    setHostedGrpcBillingCheck(undefined);
    restore();
  });

  it("refuses CallTool when the key org has no plan in hosted mode", async () => {
    stash([
      "ENABLE_GRPC",
      "ENABLE_GRPC_REFLECTION",
      "GRPC_BIND",
      "GRPC_PORT",
      "GRPC_TLS_CERT_PATH",
      "GRPC_TLS_KEY_PATH",
      "CLAWQL_HOME",
      "CLAWQL_CREDITS_ENABLED",
      "CLAWQL_HOSTED_MODE",
      "CLAWQL_PRICE_FILE",
    ]);
    const home = await mkdtemp(join(tmpdir(), "clawql-grpc-billing-"));
    process.env.ENABLE_GRPC = "1";
    process.env.ENABLE_GRPC_REFLECTION = "0";
    delete process.env.GRPC_TLS_CERT_PATH;
    delete process.env.GRPC_TLS_KEY_PATH;
    process.env.GRPC_BIND = "127.0.0.1";
    process.env.GRPC_PORT = "0";
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_CREDITS_ENABLED = "1";
    process.env.CLAWQL_HOSTED_MODE = "1";
    process.env.CLAWQL_PRICE_FILE = new URL(
      "../../clawql-payments/src/plans/stripe-prices.test.json",
      import.meta.url
    ).pathname;

    await resetOrgCreditsForTests(process.env);
    await createOrg({ orgId: "noplan-grpc", billingAdminTenantId: "admin" }, process.env);
    setHostedGrpcBillingCheck(hostedPaymentsAllow);

    const started = await maybeStartGrpcMcpServer({
      createMcpServer: () => {
        const server = new McpServer(
          { name: "billing-gate-test", version: "0.0.0" },
          {
            capabilities: { tools: {} },
          }
        );
        server.tool("ping", "ping", { query: z.string() }, async () => ({
          content: [{ type: "text", text: "pong" }],
        }));
        return server;
      },
      authorizeMetadata: async () => ({
        ok: true,
        orgId: "noplan-grpc",
        tenantId: "noplan-grpc",
        sub: "test-sub",
      }),
      bindAddress: "127.0.0.1:0",
    });
    expect(started).toBeTruthy();
    cleanups.push(() => started!.shutdown());

    await expect(
      callToolServerStreamingGrpc({
        address: started!.address,
        credentials: grpc.credentials.createInsecure(),
        toolName: "ping",
        arguments: { query: "x" },
      })
    ).rejects.toMatchObject({
      code: grpc.status.UNAUTHENTICATED,
    });
  });

  it("refuses CallTool when the authorized key has no org in hosted mode", async () => {
    stash([
      "ENABLE_GRPC",
      "ENABLE_GRPC_REFLECTION",
      "GRPC_BIND",
      "GRPC_PORT",
      "GRPC_TLS_CERT_PATH",
      "GRPC_TLS_KEY_PATH",
      "CLAWQL_HOSTED_MODE",
    ]);
    process.env.ENABLE_GRPC = "1";
    process.env.ENABLE_GRPC_REFLECTION = "0";
    delete process.env.GRPC_TLS_CERT_PATH;
    delete process.env.GRPC_TLS_KEY_PATH;
    process.env.GRPC_BIND = "127.0.0.1";
    process.env.GRPC_PORT = "0";
    process.env.CLAWQL_HOSTED_MODE = "1";
    setHostedGrpcBillingCheck(hostedPaymentsAllow);

    const started = await maybeStartGrpcMcpServer({
      createMcpServer: () =>
        new McpServer(
          { name: "billing-gate-no-org", version: "0.0.0" },
          {
            capabilities: { tools: {} },
          }
        ),
      authorizeMetadata: async () => ({ ok: true, sub: "orphan-key" }),
      bindAddress: "127.0.0.1:0",
    });
    expect(started).toBeTruthy();
    cleanups.push(() => started!.shutdown());

    await expect(
      callToolServerStreamingGrpc({
        address: started!.address,
        credentials: grpc.credentials.createInsecure(),
        toolName: "ping",
        arguments: { query: "x" },
      })
    ).rejects.toMatchObject({
      code: grpc.status.UNAUTHENTICATED,
    });
  });
});
