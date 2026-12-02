/** Re-export coverage lives in `../vault/policy-protected-paths.test.ts`. */
import { describe, it, expect } from "vitest";
import { assertVaultWriteAllowed } from "./policy-protected-paths.js";

describe("edit re-exports vault policy denylist", () => {
  it("assertVaultWriteAllowed is available", async () => {
    const r = await assertVaultWriteAllowed({ path: "Memory/handbook.md", content: "# hi\n" });
    expect(r.protected).toBe(false);
  });
});
