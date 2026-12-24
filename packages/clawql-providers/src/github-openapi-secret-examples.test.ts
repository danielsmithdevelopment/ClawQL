import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const githubOpenApiPath = join(repoRoot, "providers/github/openapi.yaml");

/**
 * Same GitHub credential shapes Trivy 0.59.1 reports as CRITICAL secrets.
 * Keep these as patterns only — never paste live or example token values here.
 */
const TRIVY_GITHUB_CRITICAL_SECRET_PATTERNS: ReadonlyArray<{
  ruleId: string;
  pattern: RegExp;
}> = [
  { ruleId: "github-pat", pattern: /ghp_[0-9a-zA-Z]{36,}/g },
  { ruleId: "github-oauth", pattern: /gho_[0-9a-zA-Z]{36,}/g },
  { ruleId: "github-app-token", pattern: /(?:ghu|ghs)_[0-9a-zA-Z]{36,}/g },
  { ruleId: "github-refresh-token", pattern: /ghr_[0-9a-zA-Z]{76,}/g },
  {
    ruleId: "github-fine-grained-pat",
    pattern: /github_pat_[a-zA-Z0-9]{22}_[a-zA-Z0-9]{59,}/g,
  },
];

describe("GitHub OpenAPI shipped examples (SEC-12 / T21c)", () => {
  it("does not contain Trivy CRITICAL GitHub credential examples", () => {
    const text = readFileSync(githubOpenApiPath, "utf8");
    const hits = TRIVY_GITHUB_CRITICAL_SECRET_PATTERNS.flatMap(({ ruleId, pattern }) => {
      const matches = text.match(pattern);
      return matches ? [`${ruleId}:${matches.length}`] : [];
    });
    expect(hits).toEqual([]);
  });
});
