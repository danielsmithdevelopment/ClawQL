import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const dockerfilePath = join(dirname(fileURLToPath(import.meta.url)), "../Dockerfile");
const dockerfile = readFileSync(dockerfilePath, "utf8");

function finalStage(source: string): string {
  const parts = source.split(/^FROM /m);
  const last = parts.at(-1);
  if (!last) {
    throw new Error("Dockerfile has no FROM stages");
  }
  return last;
}

describe("dashboard production image user", () => {
  it("runs the final stage as a non-root USER", () => {
    const runner = finalStage(dockerfile);
    const userLines = [...runner.matchAll(/^USER\s+(\S+)\s*$/gm)].map((match) => match[1]);
    expect(userLines.length).toBeGreaterThan(0);
    const user = userLines.at(-1) ?? "";
    expect(user).not.toMatch(/^(root|0)(:|$)/);
  });

  it("creates a writable $CLAWQL_HOME for that user", () => {
    const runner = finalStage(dockerfile);
    expect(runner).toMatch(/ENV\s+CLAWQL_HOME=\S+/);
    expect(runner).toMatch(/mkdir\s+-p[\s\S]*\$\{?CLAWQL_HOME/);
    expect(runner).toMatch(/chown\s+-R\s+\S+[\s\S]*\$\{?CLAWQL_HOME/);
  });
});
