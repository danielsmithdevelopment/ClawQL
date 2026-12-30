import { describe, expect, it } from "vitest";

import { gatewayStopLimits } from "./gateway-stop.js";

describe("gatewayStopLimits", () => {
  it.each([
    [undefined, { totalMs: 25_000, requestsMs: 17_000 }],
    ["not a number", { totalMs: 25_000, requestsMs: 17_000 }],
    ["120", { totalMs: 115_000, requestsMs: 107_000 }],
    ["10", { totalMs: 5_000, requestsMs: 3_000 }],
    ["4", { totalMs: 2_000, requestsMs: 1_200 }],
  ])("for a grace period of %s seconds", (CLAWQL_SHUTDOWN_GRACE_SECONDS, limits) => {
    expect(gatewayStopLimits({ CLAWQL_SHUTDOWN_GRACE_SECONDS })).toEqual(limits);
  });
});
