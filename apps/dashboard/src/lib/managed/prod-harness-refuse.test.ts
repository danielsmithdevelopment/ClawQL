import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import {
  assertNoProdManagedHarnessFlagsEffect,
  assertNoProdManagedHarnessFlagsSync,
  isProdManagedConsole,
  listProdManagedHarnessFlags,
} from "./prod-harness-refuse";

describe("prod managed harness refuse (V1)", () => {
  it("is inactive outside production managed", () => {
    expect(
      isProdManagedConsole({
        NODE_ENV: "development",
        CLAWQL_CONSOLE_SURFACE: "managed",
        CLAWQL_E2E_HARNESS: "1",
      })
    ).toBe(false);
    expect(
      listProdManagedHarnessFlags({
        NODE_ENV: "production",
        CLAWQL_CONSOLE_SURFACE: "self-hosted",
        CLAWQL_E2E_HARNESS: "1",
      })
    ).toEqual([]);
  });

  it("lists CLAWQL_E2E_HARNESS under production managed", () => {
    expect(
      listProdManagedHarnessFlags({
        NODE_ENV: "production",
        CLAWQL_CONSOLE_SURFACE: "managed",
        CLAWQL_E2E_HARNESS: "1",
      })
    ).toEqual(["CLAWQL_E2E_HARNESS"]);
  });

  it("lists CLAWQL_MANAGED_AUTH_MOCK and desktop fixture", () => {
    expect(
      listProdManagedHarnessFlags({
        NODE_ENV: "production",
        NEXT_PUBLIC_CLAWQL_CONSOLE_SURFACE: "cloud",
        CLAWQL_MANAGED_AUTH_MOCK: "1",
      })
    ).toEqual(["CLAWQL_MANAGED_AUTH_MOCK"]);
    expect(
      listProdManagedHarnessFlags({
        NODE_ENV: "production",
        CLAWQL_CONSOLE_SURFACE: "managed",
        CLAWQL_DESKTOP_MANAGED_FIXTURE: "true",
      })
    ).toEqual(["CLAWQL_DESKTOP_MANAGED_FIXTURE"]);
  });

  it("Effect fails with the first set flag", async () => {
    const exit = await Effect.runPromiseExit(
      assertNoProdManagedHarnessFlagsEffect({
        NODE_ENV: "production",
        CLAWQL_CONSOLE_SURFACE: "managed",
        CLAWQL_E2E_HARNESS: "1",
        CLAWQL_MANAGED_AUTH_MOCK: "1",
      })
    );
    expect(exit._tag).toBe("Failure");
    if (exit._tag !== "Failure") return;
    const err = exit.cause;
    expect(String(err)).toMatch(/CLAWQL_E2E_HARNESS/);
  });

  it("sync assert dies under production managed + harness", () => {
    expect(() =>
      assertNoProdManagedHarnessFlagsSync({
        NODE_ENV: "production",
        CLAWQL_CONSOLE_SURFACE: "managed",
        CLAWQL_E2E_HARNESS: "1",
      })
    ).toThrow(/refuses CLAWQL_E2E_HARNESS/);
  });

  it("sync assert is a no-op in development managed", () => {
    expect(() =>
      assertNoProdManagedHarnessFlagsSync({
        NODE_ENV: "development",
        CLAWQL_CONSOLE_SURFACE: "managed",
        CLAWQL_E2E_HARNESS: "1",
      })
    ).not.toThrow();
  });
});
