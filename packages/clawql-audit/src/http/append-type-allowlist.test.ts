import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { WORM_HASH_DIALECT_REPAIRED } from "../chain-verify.js";
import { AuditError } from "../errors.js";
import { assertHttpAppendTypeAllowed } from "./append-type-allowlist.js";

async function refuseReason(type: string): Promise<string> {
  const err = await Effect.runPromise(assertHttpAppendTypeAllowed(type).pipe(Effect.flip));
  expect(err).toBeInstanceOf(AuditError);
  return err.reason;
}

describe("HTTP append type allowlist (R2)", () => {
  it("allows SESSION_START", async () => {
    await Effect.runPromise(assertHttpAppendTypeAllowed("SESSION_START"));
  });

  it("refuses HUMAN_APPROVAL", async () => {
    expect(await refuseReason("HUMAN_APPROVAL")).toMatch(/HUMAN_APPROVAL/);
  });

  it("refuses WORM_HASH_DIALECT_REPAIRED", async () => {
    expect(await refuseReason(WORM_HASH_DIALECT_REPAIRED)).toMatch(/WORM_HASH_DIALECT_REPAIRED/);
  });

  it("refuses unknown types", async () => {
    expect(await refuseReason("X402_PAYMENT_RECEIVED")).toMatch(/unknown or disallowed/);
  });
});
