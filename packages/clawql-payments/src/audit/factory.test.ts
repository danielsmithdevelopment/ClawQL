import { describe, expect, it } from "vitest";
import { createPaymentAuditStore } from "./factory.js";

describe("createPaymentAuditStore postgres mode", () => {
  it("throws when postgres mode is selected without database config", () => {
    expect(() =>
      createPaymentAuditStore({
        CLAWQL_PAYMENTS_AUDIT_STORE: "postgres",
        NODE_ENV: "production",
      })
    ).toThrow(/CLAWQL_PAYMENTS_DATABASE_URL/);
  });

  it("refuses postgres payment audit store in hosted multi-tenant mode", () => {
    expect(() =>
      createPaymentAuditStore({
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_PAYMENTS_AUDIT_STORE: "postgres",
        CLAWQL_PAYMENTS_DATABASE_URL: "postgres://user:pass@localhost:5432/clawql",
      })
    ).toThrow(/CLAWQL_MANAGED_MULTI_TENANT=1/);
  });
});
