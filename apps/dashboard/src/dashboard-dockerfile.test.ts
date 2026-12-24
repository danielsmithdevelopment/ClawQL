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
    expect(userLines.at(-1)).toBe("1000:1000");
  });

  it("creates a writable $CLAWQL_HOME for that user", () => {
    const runner = finalStage(dockerfile);
    expect(runner).toMatch(/ENV\s+CLAWQL_HOME=\/app\/\.clawql/);
    expect(runner).toMatch(/mkdir\s+-p[\s\S]*\$\{?CLAWQL_HOME/);
    expect(runner).toMatch(/chown\s+-R\s+1000:1000[\s\S]*\$\{?CLAWQL_HOME/);
    expect(runner).toMatch(/\/app\/\.clawql/);
  });
});
