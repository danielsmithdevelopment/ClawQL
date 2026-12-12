import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { loadManagedUsageEffect } from "./usage";

describe("managed usage empty org", () => {
  it("does not inject fixture teamRows or daily series in live mode", async () => {
    const result = await Effect.runPromise(
      loadManagedUsageEffect({
        orgId: "",
        env: {
          ...process.env,
          CLAWQL_MANAGED_DATA_SOURCE: "live",
          CLAWQL_MANAGED_ORG_ID: "",
          NEXT_PUBLIC_CLAWQL_MANAGED_ORG_ID: "",
        },
      }),
    );
    expect(result.source).toBe("live");
    expect(result.usage.teamRows).toEqual([]);
    expect(result.usage.daily).toEqual([]);
    expect(result.usage.plan.creditBalance).toBe("$0.00");
    expect(result.usage.payment.card).not.toMatch(/4242/);
    expect(result.usage.payment.invoiceEmail).not.toMatch(/acme\.example/i);
  });
});
