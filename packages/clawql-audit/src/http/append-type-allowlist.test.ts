import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { WORM_HASH_DIALECT_REPAIRED } from "../chain-verify.js";
import { AuditError } from "../errors.js";
import {
  assertHttpAppendTypeAllowed,
  stampHttpAppendedVia,
  WORM_HTTP_APPENDED_VIA_VALUE,
} from "./append-type-allowlist.js";

async function refuseReason(type: string): Promise<string> {
  const err = await Effect.runPromise(assertHttpAppendTypeAllowed(type).pipe(Effect.flip));
  expect(err).toBeInstanceOf(AuditError);
  return err.reason;
}

describe("HTTP append type allowlist (R2/S2)", () => {
  it("allows Cline / OpenHands / agent event types", async () => {
    await Effect.runPromise(assertHttpAppendTypeAllowed("CLINE_SESSION_START"));
    await Effect.runPromise(assertHttpAppendTypeAllowed("OPENHANDS_ACTION"));
    await Effect.runPromise(assertHttpAppendTypeAllowed("AGENT_ACTION"));
  });

  it("refuses in-process security decision types (S2)", async () => {
    expect(await refuseReason("PANGUARD_ALLOW")).toMatch(/Cline\/OpenHands\/agent|disallowed/);
    expect(await refuseReason("PROMOTION_ACCEPTED")).toMatch(/disallowed/);
    expect(await refuseReason("SESSION_SCOPE_WIDENED")).toMatch(/disallowed/);
    expect(await refuseReason("INFERENCE_CALL")).toMatch(/disallowed/);
    expect(await refuseReason("TOOL_CALL_ATTEMPT")).toMatch(/disallowed/);
    expect(await refuseReason("SESSION_START")).toMatch(/disallowed/);
  });

  it("refuses HUMAN_APPROVAL", async () => {
    expect(await refuseReason("HUMAN_APPROVAL")).toMatch(/HUMAN_APPROVAL/);
  });

  it("refuses WORM_HASH_DIALECT_REPAIRED", async () => {
    expect(await refuseReason(WORM_HASH_DIALECT_REPAIRED)).toMatch(/WORM_HASH_DIALECT_REPAIRED/);
  });

  it("refuses payment / unknown types", async () => {
    expect(await refuseReason("X402_PAYMENT_RECEIVED")).toMatch(/unknown or disallowed/);
  });

  it("stampHttpAppendedVia forces http and strips client forged value", () => {
    const stamped = stampHttpAppendedVia({
      type: "AGENT_ACTION",
      metadata: { appendedVia: "cli", note: "keep" },
    });
    expect(stamped.metadata.appendedVia).toBe(WORM_HTTP_APPENDED_VIA_VALUE);
    expect(stamped.metadata.note).toBe("keep");
  });
});
