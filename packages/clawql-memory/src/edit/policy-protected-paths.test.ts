import { describe, expect, it } from "vitest";
import {
  assertEditableVaultNoteEffect,
  isPolicyProtectedVaultPath,
} from "./policy-protected-paths.js";
import { Effect } from "effect";

describe("policy-protected vault paths (C19)", () => {
  it("refuses Memory/panguard/ notes", async () => {
    const r = await isPolicyProtectedVaultPath("Memory/panguard/block-tools.md");
    expect(r.protected).toBe(true);
    expect(r.reason).toBe("policy_path_prefix");
  });

  it("refuses mandate basename", async () => {
    const r = await isPolicyProtectedVaultPath("Memory/team/mandate-approval.md");
    expect(r.protected).toBe(true);
    expect(r.reason).toBe("policy_basename");
  });

  it("allows ordinary Memory notes", async () => {
    const r = await isPolicyProtectedVaultPath("Memory/handbook.md");
    expect(r.protected).toBe(false);
  });

  it("refuses policy OKF types", () => {
    const r = Effect.runSync(
      assertEditableVaultNoteEffect({ path: "Memory/ok.md", okfType: "panguard_rule" })
    );
    expect(r.protected).toBe(true);
    expect(r.reason).toBe("policy_okf_type");
  });
});
