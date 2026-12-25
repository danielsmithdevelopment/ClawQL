import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

function walk(dir: string, acc: string[]): void {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, acc);
    else if (path.endsWith(".ts") && !path.endsWith(".test.ts")) acc.push(path);
  }
}

describe("git calls stay in safe-git", () => {
  it("finds no git spawn outside safe-git.ts", () => {
    const root = join(import.meta.dirname, "..");
    const files: string[] = [];
    walk(root, files);
    const hits = files.filter((file) => {
      if (file.endsWith("safe-git.ts")) return false;
      const text = readFileSync(file, "utf8");
      return /execFileSync\(\s*["']git["']|spawn\(\s*["']git["']|spawnSync\(\s*["']git["']/.test(
        text
      );
    });
    expect(hits).toEqual([]);
  });
});
