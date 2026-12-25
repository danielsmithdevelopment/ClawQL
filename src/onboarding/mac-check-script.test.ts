import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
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

  it("treats a missing ~/.ssh folder as SKIP and keeps one paste block", () => {
    const script = readFileSync(
      join(process.cwd(), "docs/getting-started/ontologiql-runner-mac-check.sh"),
      "utf8"
    );
    expect(script).toMatch(/if \[ ! -e "\$HOME\/.ssh" \]; then\n {2}skip "read ~\/.ssh"/);
    expect(script).toContain("commit.gpgsign");
    expect(script).toContain("trap cleanup EXIT");
    expect(script.match(/----- paste this block -----/g)?.length).toBe(1);
  });

  it("picks the permission option id from the agent's own request", async () => {
    const moduleUrl = pathToFileURL(
      join(process.cwd(), "docs/getting-started/ontologiql-runner-mac-agents.mjs")
    ).href;
    const agents = await import(moduleUrl);
    expect(
      agents.permissionOptionIdFromRequest({
        options: [
          { optionId: "reject-once" },
          { optionId: "allow-once" },
          { optionId: "allow-always" },
        ],
      })
    ).toBe("allow-once");
    expect(
      agents.permissionOptionIdFromRequest({
        options: [{ optionId: "allow" }, { optionId: "deny" }],
      })
    ).toBe("allow");
    expect(agents.permissionOptionIdFromRequest({ options: [{ optionId: "deny" }] })).toBeNull();
    const source = readFileSync(
      join(process.cwd(), "docs/getting-started/ontologiql-runner-mac-agents.mjs"),
      "utf8"
    );
    expect(source).toContain("permissionOptionIdFromRequest");
    expect(source).not.toContain('optionId: "allow-once"');
    expect(source).toContain("sessionThreadTempDir");
    expect(source).toContain("sessionNpmCacheDir");
    expect(source).toContain("claudeAuthEnv");
    expect(source).toContain("filterAcpChildEnv");
  });
});
