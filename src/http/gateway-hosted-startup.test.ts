import { describe, expect, it } from "vitest";
import {
  assertGatewayHostedStartup,
  assertGatewayHostedStartupEffect,
} from "./gateway-hosted-startup.js";
import { Effect } from "effect";

describe("gateway hosted startup guards", () => {
  it("allows single-tenant startup with any backend settings", () => {
    expect(() =>
      assertGatewayHostedStartup({
        CLAWQL_VECTOR_BACKEND: "postgres",
        CLAWQL_MEMORY_PG_URL: "postgres://user:pass@localhost:5432/clawql",
        CLAWQL_ENABLE_OUROBOROS_TOOLS: "1",
        CLAWQL_OUROBOROS_DATABASE_URL: "postgres://user:pass@localhost:5432/clawql",
        CLAWQL_INFERENCE_STORE: "postgres",
        CLAWQL_INFERENCE_DATABASE_URL: "postgres://user:pass@localhost:5432/clawql",
        CLAWQL_PAYMENTS_AUDIT_STORE: "postgres",
        CLAWQL_PAYMENTS_DATABASE_URL: "postgres://user:pass@localhost:5432/clawql",
      })
    ).not.toThrow();
  });

  it("allows hosted multi-tenant startup when shared single-tenant tables are disabled", () => {
    expect(() =>
      assertGatewayHostedStartup({
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_VECTOR_BACKEND: "sqlite",
        CLAWQL_PENDING_STORE: "postgres",
        CLAWQL_PENDING_DATABASE_URL: "postgres://user:pass@localhost:5432/clawql_pending",
      })
    ).not.toThrow();
  });

  it("refuses hosted startup when CLAWQL_VECTOR_BACKEND=postgres", async () => {
    const env = {
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_VECTOR_BACKEND: "postgres",
    };
    expect(() => assertGatewayHostedStartup(env)).toThrow(/CLAWQL_VECTOR_BACKEND=postgres/);
    const exit = await Effect.runPromiseExit(assertGatewayHostedStartupEffect(env));
    expect(exit._tag).toBe("Failure");
  });

  it("refuses hosted startup when CLAWQL_MEMORY_PG_URL or CLAWQL_VECTOR_DATABASE_URL is set", () => {
    expect(() =>
      assertGatewayHostedStartup({
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_MEMORY_PG_URL: "postgres://user:pass@localhost:5432/clawql",
      })
    ).toThrow(/CLAWQL_MEMORY_PG_URL/);

    expect(() =>
      assertGatewayHostedStartup({
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_VECTOR_DATABASE_URL: "postgres://user:pass@localhost:5432/clawql",
      })
    ).toThrow(/CLAWQL_VECTOR_DATABASE_URL/);
  });

  it("refuses hosted startup when Ouroboros tools or Postgres store are enabled", () => {
    expect(() =>
      assertGatewayHostedStartup({
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_ENABLE_OUROBOROS_TOOLS: "1",
      })
    ).toThrow(/clawql_ouroboros_events/);

    expect(() =>
      assertGatewayHostedStartup({
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_INSTANCE_SPEC: JSON.stringify({ ouroboros: { enabled: true } }),
      })
    ).toThrow(/clawql_ouroboros_events/);

    expect(() =>
      assertGatewayHostedStartup({
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_OUROBOROS_DATABASE_URL: "postgres://user:pass@localhost:5432/clawql",
      })
    ).toThrow(/clawql_ouroboros_events/);
  });

  it("refuses hosted startup when Postgres inference store is configured", () => {
    expect(() =>
      assertGatewayHostedStartup({
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_INFERENCE_STORE: "postgres",
      })
    ).toThrow(/clawql_inference_calls/);

    expect(() =>
      assertGatewayHostedStartup({
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_INFERENCE_DATABASE_URL: "postgres://user:pass@localhost:5432/clawql",
      })
    ).toThrow(/clawql_inference_calls/);
  });

  it("refuses hosted startup when Postgres payments audit store is configured", () => {
    expect(() =>
      assertGatewayHostedStartup({
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_PAYMENTS_AUDIT_STORE: "postgres",
      })
    ).toThrow(/clawql_payments_audit/);

    expect(() =>
      assertGatewayHostedStartup({
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_PAYMENTS_DATABASE_URL: "postgres://user:pass@localhost:5432/clawql",
      })
    ).toThrow(/clawql_payments_audit/);
  });
});
