import { describe, expect, it } from "vitest";
import { Effect } from "effect";

import { effectExitFailureMessage, firstEffectFailureError } from "./effect-exit-message";
import { OrgDeleteError } from "@/lib/managed/live/org-delete";
import { extractOrgDeleteError } from "@/app/org/delete/route";

describe("effectExitFailureMessage", () => {
  it("reads Error.message from Effect 4 cause.failures[0].error", async () => {
    const exit = await Effect.runPromiseExit(
      Effect.fail(new Error("recent_sign_in_required — sign in again"))
    );
    expect(exit._tag).toBe("Failure");
    if (exit._tag !== "Failure") return;
    expect(effectExitFailureMessage(exit)).toMatch(/recent_sign_in_required/);
  });

  it("reads Error.message from Effect Cause.reasons (ACS-01 403 mapping)", async () => {
    const exit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        return yield* Effect.fail(new Error("You can only change your own Agent Chat threads"));
      })
    );
    expect(exit._tag).toBe("Failure");
    if (exit._tag !== "Failure") return;
    expect(effectExitFailureMessage(exit)).toMatch(/only change your own/);
  });

  it("extracts OrgDeleteError status/code from Cause.reasons", async () => {
    const exit = await Effect.runPromiseExit(
      Effect.fail(new OrgDeleteError("not permitted", 403, "forbidden"))
    );
    expect(exit._tag).toBe("Failure");
    if (exit._tag !== "Failure") return;
    expect(firstEffectFailureError(exit.cause)).toBeInstanceOf(OrgDeleteError);
    expect(extractOrgDeleteError(exit)).toEqual({
      message: "not permitted",
      status: 403,
      code: "forbidden",
    });
  });

  it("returns fallback when cause is empty", () => {
    expect(effectExitFailureMessage({ _tag: "Failure", cause: {} }, "challenge_failed")).toBe(
      "challenge_failed"
    );
  });
});
