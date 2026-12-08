import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { createMemoryEmaConnectorRegistry } from "./ema-connector-registry.js";

const base = {
  connectorId: "linear",
  orgId: "acme",
  enabled: true,
  createdAt: "2026-12-08T00:00:00.000Z",
};

describe("EMA connector audience", () => {
  it("rejects blank audience entries and trims the rest", async () => {
    const registry = createMemoryEmaConnectorRegistry();
    await expect(
      Effect.runPromise(registry.save({ ...base, audience: ["https://mcp.test/", ""] }))
    ).rejects.toThrow(/ema_connector_blank_audience/);
    await expect(Effect.runPromise(registry.save({ ...base, audience: ["   "] }))).rejects.toThrow(
      /ema_connector_blank_audience/
    );
    await expect(Effect.runPromise(registry.save({ ...base, audience: [] }))).rejects.toThrow(
      /ema_connector_missing_audience/
    );
    await expect(Effect.runPromise(registry.save({ ...base, audience: "  " }))).rejects.toThrow(
      /ema_connector_missing_audience/
    );

    const saved = await Effect.runPromise(
      registry.save({ ...base, audience: ["  https://mcp.test/  "] })
    );
    expect(saved.audience).toEqual(["https://mcp.test/"]);
  });
});
