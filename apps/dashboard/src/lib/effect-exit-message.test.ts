import { describe, expect, it } from "vitest";
import { Effect } from "effect";

import { effectExitFailureMessage } from "./effect-exit-message";

describe("effectExitFailureMessage", () => {
  it("reads Error.message from Effect 4 cause.failures[0].error", async () => {
    const exit = await Effect.runPromiseExit(
      Effect.fail(new Error("recent_sign_in_required — sign in again"))
    );
    expect(exit._tag).toBe("Failure");
    if (exit._tag !== "Failure") return;
    expect(effectExitFailureMessage(exit)).toMatch(/recent_sign_in_required/);
  });

  it("returns fallback when cause is empty", () => {
    expect(
      effectExitFailureMessage({ _tag: "Failure", cause: {} }, "challenge_failed")
    ).toBe("challenge_failed");
  });
});
