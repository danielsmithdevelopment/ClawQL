import { describe, expect, it } from "vitest";

import { assertHostedConsoleStartup } from "./hosted-startup";

describe("hosted console startup", () => {
  it("refuses to start hosted mode without CLAWQL_CONSOLE_ORIGIN", () => {
    expect(() =>
      assertHostedConsoleStartup({
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_PASSKEY_RP_ID: "cloud.ontologiql.com",
      })
    ).toThrow(/CLAWQL_CONSOLE_ORIGIN/);
  });

  it("refuses to start hosted mode without CLAWQL_PASSKEY_RP_ID", () => {
    expect(() =>
      assertHostedConsoleStartup({
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_CONSOLE_ORIGIN: "https://cloud.ontologiql.com",
      })
    ).toThrow(/CLAWQL_PASSKEY_RP_ID/);
  });

  it("refuses CLAWQL_HOSTED_BILLING=1 without CLAWQL_MANAGED_MULTI_TENANT=1", () => {
    expect(() =>
      assertHostedConsoleStartup({
        CLAWQL_HOSTED_BILLING: "1",
      })
    ).toThrow(/CLAWQL_HOSTED_BILLING/);
  });

  it("starts when hosted mode has the console origin and passkey RP id", () => {
    expect(() =>
      assertHostedConsoleStartup({
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_CONSOLE_ORIGIN: "https://cloud.ontologiql.com",
        CLAWQL_PASSKEY_RP_ID: "cloud.ontologiql.com",
      })
    ).not.toThrow();
  });

  it("keeps single-tenant installs starting without the hosted settings", () => {
    expect(() => assertHostedConsoleStartup({})).not.toThrow();
  });

  it("refuses hosted mode when CLAWQL_VECTOR_BACKEND=postgres", () => {
    expect(() =>
      assertHostedConsoleStartup({
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_CONSOLE_ORIGIN: "https://cloud.ontologiql.com",
        CLAWQL_PASSKEY_RP_ID: "cloud.ontologiql.com",
        CLAWQL_VECTOR_BACKEND: "postgres",
      })
    ).toThrow(/CLAWQL_VECTOR_BACKEND=postgres/);
  });

  it("refuses hosted mode when CLAWQL_MEMORY_PG_URL or CLAWQL_VECTOR_DATABASE_URL is set", () => {
    expect(() =>
      assertHostedConsoleStartup({
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_CONSOLE_ORIGIN: "https://cloud.ontologiql.com",
        CLAWQL_PASSKEY_RP_ID: "cloud.ontologiql.com",
        CLAWQL_MEMORY_PG_URL: "postgres://user:pass@localhost:5432/clawql",
      })
    ).toThrow(/CLAWQL_MEMORY_PG_URL/);

    expect(() =>
      assertHostedConsoleStartup({
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_CONSOLE_ORIGIN: "https://cloud.ontologiql.com",
        CLAWQL_PASSKEY_RP_ID: "cloud.ontologiql.com",
        CLAWQL_VECTOR_DATABASE_URL: "postgres://user:pass@localhost:5432/clawql",
      })
    ).toThrow(/CLAWQL_VECTOR_DATABASE_URL/);
  });

  it("refuses hosted mode when Ouroboros, Postgres inference, or Postgres payments audit are enabled", () => {
    const baseHosted = {
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_CONSOLE_ORIGIN: "https://cloud.ontologiql.com",
      CLAWQL_PASSKEY_RP_ID: "cloud.ontologiql.com",
    };

    expect(() =>
      assertHostedConsoleStartup({ ...baseHosted, CLAWQL_ENABLE_OUROBOROS_TOOLS: "1" })
    ).toThrow(/clawql_ouroboros_events/);
    expect(() =>
      assertHostedConsoleStartup({
        ...baseHosted,
        CLAWQL_OUROBOROS_DATABASE_URL: "postgres://user:pass@localhost:5432/clawql",
      })
    ).toThrow(/clawql_ouroboros_events/);
    expect(() =>
      assertHostedConsoleStartup({ ...baseHosted, CLAWQL_INFERENCE_STORE: "postgres" })
    ).toThrow(/clawql_inference_calls/);
    expect(() =>
      assertHostedConsoleStartup({
        ...baseHosted,
        CLAWQL_INFERENCE_DATABASE_URL: "postgres://user:pass@localhost:5432/clawql",
      })
    ).toThrow(/clawql_inference_calls/);
    expect(() =>
      assertHostedConsoleStartup({ ...baseHosted, CLAWQL_PAYMENTS_AUDIT_STORE: "postgres" })
    ).toThrow(/clawql_payments_audit/);
    expect(() =>
      assertHostedConsoleStartup({
        ...baseHosted,
        CLAWQL_PAYMENTS_DATABASE_URL: "postgres://user:pass@localhost:5432/clawql",
      })
    ).toThrow(/clawql_payments_audit/);
  });
});
