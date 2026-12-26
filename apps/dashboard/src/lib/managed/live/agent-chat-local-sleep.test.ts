import { describe, expect, it } from "vitest";

import { classifyLocalCompletionFailure, localSleepSettingsHint } from "./agent-chat-local-sleep";

describe("local completion sleep classifier", () => {
  it("names macOS Energy Saver and caffeinate after ETIMEDOUT with a prior success", () => {
    const classified = classifyLocalCompletionFailure({
      error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }),
      lastSuccessAt: 1_000,
      now: 2_000,
      platform: "darwin",
      windowMs: 15_000,
    });
    expect(classified.kind).toBe("sleep_or_stopped");
    expect(classified.message).toMatch(/not an Ontologiql defect/);
    expect(classified.message).toMatch(/Energy Saver/);
    expect(classified.message).toMatch(/caffeinate/);
  });

  it("names Linux systemd sleep after ECONNREFUSED with a prior success", () => {
    const classified = classifyLocalCompletionFailure({
      error: Object.assign(new Error("connect failed"), {
        cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
      }),
      lastSuccessAt: 1_000,
      now: 2_000,
      platform: "linux",
      windowMs: 15_000,
    });
    expect(classified.kind).toBe("sleep_or_stopped");
    expect(classified.message).toMatch(/systemd sleep/);
    expect(classified.message).toMatch(/not an Ontologiql defect/);
  });

  it("treats a stale last verify plus timeout as sleep or a stopped endpoint", () => {
    const classified = classifyLocalCompletionFailure({
      error: Object.assign(new Error("Local model request timed out"), { code: "ETIMEDOUT" }),
      lastSuccessAt: 1_000,
      now: 30_000,
      platform: "linux",
      windowMs: 15_000,
    });
    expect(classified.kind).toBe("sleep_or_stopped");
  });

  it("does not blame sleep when there was no prior successful verify", () => {
    const classified = classifyLocalCompletionFailure({
      error: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
      lastSuccessAt: null,
      now: 2_000,
      platform: "darwin",
    });
    expect(classified.kind).toBe("other");
    expect(classified.message).not.toMatch(/Energy Saver/);
  });

  it("does not reclassify an HTTP model error as sleep", () => {
    const classified = classifyLocalCompletionFailure({
      error: new Error("Local model request failed (500)"),
      lastSuccessAt: 1_000,
      now: 30_000,
      platform: "linux",
    });
    expect(classified.kind).toBe("other");
  });

  it("returns OS-specific sleep hints", () => {
    expect(localSleepSettingsHint("darwin")).toMatch(/Energy Saver/);
    expect(localSleepSettingsHint("linux")).toMatch(/systemd sleep/);
  });
});

describe("local chat failure diagnosis", () => {
  it("names a rejected certificate instead of fetch failed", async () => {
    const { diagnoseLocalChatFailure } = await import("./agent-chat-local-sleep");
    const error = new TypeError("fetch failed");
    (error as Error & { cause: unknown }).cause = Object.assign(
      new Error("self-signed certificate"),
      {
        code: "DEPTH_ZERO_SELF_SIGNED_CERT",
      }
    );
    const detail = diagnoseLocalChatFailure({
      error,
      base: "https://127.0.0.1:18443",
      lastSuccessAt: null,
    });
    expect(detail).toMatch(/certificate/i);
    expect(detail).not.toMatch(/^fetch failed$/i);
  });

  it("says the model may still be loading when health answers and completion times out", async () => {
    const { diagnoseLocalChatFailure } = await import("./agent-chat-local-sleep");
    const detail = diagnoseLocalChatFailure({
      error: Object.assign(new Error("Local model request timed out"), { code: "ETIMEDOUT" }),
      base: "http://127.0.0.1:11434",
      lastSuccessAt: null,
      probe: { healthOk: true, healthStatus: 200, timedOut: true, error: null },
    });
    expect(detail).toMatch(/still be loading/);
    expect(detail).not.toMatch(/fetch failed/);
  });

  it("says the name did not resolve when the endpoint moved", async () => {
    const { diagnoseLocalChatFailure } = await import("./agent-chat-local-sleep");
    const error = new TypeError("fetch failed");
    (error as Error & { cause: unknown }).cause = Object.assign(
      new Error("getaddrinfo ENOTFOUND"),
      {
        code: "ENOTFOUND",
      }
    );
    const detail = diagnoseLocalChatFailure({
      error,
      base: "https://gpu-box.tailnet.ts.net",
      lastSuccessAt: null,
    });
    expect(detail).toMatch(/did not resolve/);
    expect(detail).toMatch(/moved/);
  });
});
