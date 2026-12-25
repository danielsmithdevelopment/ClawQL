import { describe, expect, it } from "vitest";
import { assertInferenceBindAuthPolicy, resolveInferenceHost } from "./server.js";

describe("inference bind auth (audit 6.03)", () => {
  it("defaults host to loopback", () => {
    expect(resolveInferenceHost({})).toBe("127.0.0.1");
  });

  it("allows unauthenticated loopback", async () => {
    await expect(assertInferenceBindAuthPolicy("127.0.0.1", {})).resolves.toBeUndefined();
  });

  it("refuses unauthenticated non-loopback without allow flag", async () => {
    await expect(assertInferenceBindAuthPolicy("0.0.0.0", {})).rejects.toThrow(/unauthenticated/);
  });

  it("allows non-loopback with explicit allow flag", async () => {
    await expect(
      assertInferenceBindAuthPolicy("0.0.0.0", {
        CLAWQL_INFERENCE_ALLOW_UNAUTHENTICATED: "1",
      })
    ).resolves.toBeUndefined();
  });

  it("regulated refuses unauthenticated even with allow flag", async () => {
    await expect(
      assertInferenceBindAuthPolicy("0.0.0.0", {
        CLAWQL_TIER: "regulated",
        CLAWQL_INFERENCE_ALLOW_UNAUTHENTICATED: "1",
      })
    ).rejects.toThrow(/regulated/);
  });

  it("regulated with keys enabled allows non-loopback", async () => {
    await expect(
      assertInferenceBindAuthPolicy("0.0.0.0", {
        CLAWQL_TIER: "regulated",
        CLAWQL_INFERENCE_KEYS_ENABLED: "1",
      })
    ).resolves.toBeUndefined();
  });
});
