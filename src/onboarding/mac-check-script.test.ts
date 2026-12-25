import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

describe("ontologiql runner mac check script", () => {
  it("prints SKIP for each sandbox-exec check on Linux", () => {
    if (process.platform === "darwin") return;
    const script = join(process.cwd(), "docs/getting-started/ontologiql-runner-mac-check.sh");
    const output = execFileSync("sh", [script], { encoding: "utf8" });
    expect(output).toContain("SKIP read ~/.ssh");
    expect(output).toContain("SKIP make a normal edit and commit");
    expect(output).toContain("Linux CI skips real sandbox-exec checks.");
    expect(output).not.toMatch(/^PASS /m);
  });
});
