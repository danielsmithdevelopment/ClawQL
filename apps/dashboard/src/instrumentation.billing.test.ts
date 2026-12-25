import { afterEach, describe, expect, it, vi } from "vitest";

describe("dashboard boot starts cancelled-org retention", () => {
  afterEach(() => {
    vi.resetModules();
    vi.doUnmock("clawql-payments/retention");
  });

  it("starts the retention job when the retention module loads", async () => {
    const start = vi.fn(() => () => undefined);
    const startRecovery = vi.fn(() => () => undefined);
    vi.doMock("clawql-payments/retention", () => ({
      startCancelledOrgRetentionDailyJob: start,
      startCreditsTransferRecoveryJob: startRecovery,
    }));
    const { register } = await import("./instrumentation.js");
    await register();
    expect(start).toHaveBeenCalledTimes(1);
    expect(startRecovery).toHaveBeenCalledTimes(1);
  });

  it("logs when the retention module fails to import", async () => {
    vi.doMock("clawql-payments/retention", () => {
      throw new Error("retention entry missing");
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { register } = await import("./instrumentation.js");
    await register();
    expect(errorSpy.mock.calls.some((c) => /retention job failed/i.test(String(c[0])))).toBe(true);
    errorSpy.mockRestore();
  });
});
