import { describe, expect, it } from "vitest";
import { Data, Effect } from "effect";

import {
  effectCauseFailNodes,
  effectExitFailureMessage,
  firstEffectFailureError,
} from "./effect-exit-message";
import { extractOrgDeleteError, OrgDeleteError } from "@/lib/managed/live/org-delete";

describe("effectExitFailureMessage", () => {
  it("reads Error.message from Effect 4 cause.failures[0].error", async () => {
    const exit = await Effect.runPromiseExit(
      Effect.fail(new Error("recent_sign_in_required — sign in again"))
    );
    expect(exit._tag).toBe("Failure");
    if (exit._tag !== "Failure") return;
    expect(effectExitFailureMessage(exit)).toMatch(/recent_sign_in_required/);
  });

  it("reads a tagged reason when the Effect failure message is empty", async () => {
    class BlankAuditError extends Data.TaggedError("AuditError")<{ readonly reason: string }> {}
    const exit = await Effect.runPromiseExit(
      Effect.fail(new BlankAuditError({ reason: "WORM boot failed: permission denied" }))
    );
    expect(exit._tag).toBe("Failure");
    if (exit._tag !== "Failure") return;
    expect(effectExitFailureMessage(exit)).toMatch(/permission denied/);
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

  it("collects Fail nodes from both failures bags and Effect 4 reasons", () => {
    const failuresNode = { error: new Error("legacy") };
    const reasonsNode = { _tag: "Fail", error: new Error("effect4") };
    expect(effectCauseFailNodes({ failures: [failuresNode] })).toEqual([failuresNode]);
    expect(effectCauseFailNodes({ reasons: [reasonsNode] })).toEqual([reasonsNode]);
    expect(effectCauseFailNodes({ failures: [failuresNode], reasons: [reasonsNode] })).toEqual([
      failuresNode,
      reasonsNode,
    ]);
    expect(effectCauseFailNodes({})).toEqual([]);
    expect(
      effectCauseFailNodes({
        reasons: [{ _tag: "Fail", error: { name: "PasskeyRecoveryError" } }],
      })[0]
    ).toEqual({ _tag: "Fail", error: { name: "PasskeyRecoveryError" } });
  });

  it("returns fallback when cause is empty", () => {
    expect(effectExitFailureMessage({ _tag: "Failure", cause: {} }, "challenge_failed")).toBe(
      "challenge_failed"
    );
  });
});
