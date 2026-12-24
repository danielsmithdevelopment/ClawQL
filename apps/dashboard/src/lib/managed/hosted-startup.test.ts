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
});
