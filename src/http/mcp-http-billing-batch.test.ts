import type { Request, Response } from "express";
import { describe, expect, it, vi } from "vitest";
import { billingAccessFromOrg } from "clawql-payments";

describe("MCP gateway billing check", () => {
  it("refuses hosted MCP calls when the API key has no org", async () => {
    const { refuseMcpBilling } = await import("./mcp-http-billing-gate.js");
    const prevHosted = process.env.CLAWQL_HOSTED_BILLING;
    process.env.CLAWQL_HOSTED_BILLING = "1";
    const res = {
      statusCode: 0,
      body: undefined as unknown,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(payload: unknown) {
        this.body = payload;
      },
    } as unknown as Response;
    const refused = await refuseMcpBilling(
      { body: { jsonrpc: "2.0", id: 1, method: "ping" } } as Request,
      res,
      {}
    );
    process.env.CLAWQL_HOSTED_BILLING = prevHosted;
    expect(refused).toBe(true);
    expect(res.statusCode).toBe(402);
  });

  it("does not treat a JSON-RPC batch as allowed because only one item is a ping", async () => {
    const { mcpBillingAllowsBody } = await import("clawql-payments");
    const access = billingAccessFromOrg({
      orgId: "acme",
      planId: "clock-small",
      stripeSubscriptionStatus: "canceled",
      stripeCurrentPeriodEnd: 1,
      nowUnix: 2,
      hosted: true,
    });
    expect(
      mcpBillingAllowsBody(
        [
          { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_ingest" } },
          { jsonrpc: "2.0", id: 2, method: "ping" },
        ],
        access
      )
    ).toBe(false);
  });
});
