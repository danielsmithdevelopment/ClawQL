import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

function pasteBlock(output: string): string {
  const start = output.indexOf("----- paste this block -----");
  const end = output.indexOf("----- end paste block -----");
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return output.slice(start, end);
}

describe("ontologiql runner mac check script", () => {
  it("prints SKIP for each sandbox-exec check on Linux", () => {
    if (process.platform === "darwin") return;
    const script = join(process.cwd(), "docs/getting-started/ontologiql-runner-mac-check.sh");
    const output = execFileSync("sh", [script], { encoding: "utf8" });
    const block = pasteBlock(output);
    expect(block).toContain("SKIP sandboxed command works");
    expect(block).toContain("SKIP read ~/.ssh");
    expect(block).toContain("SKIP make a normal edit and commit");
    expect(block).toContain("SKIP agent turns");
    expect(block).toContain("Mac sandbox: not claimed passed by this script");
    expect(output).toContain("Linux CI skips real sandbox-exec checks.");
    expect(output).toContain("This script does not claim the Mac sandbox passed.");
    expect(output).not.toMatch(/^PASS /m);
  });
});
