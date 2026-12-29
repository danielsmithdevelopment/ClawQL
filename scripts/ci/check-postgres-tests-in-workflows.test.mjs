import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { checkPostgresTestsInWorkflows } from "./check-postgres-tests-in-workflows.mjs";

describe("check-postgres-tests-in-workflows", () => {
  it("passes when every Postgres integration test is referenced in a workflow", () => {
    const dir = mkdtempSync(join(tmpdir(), "clawql-pg-check-ok-"));
    try {
      mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
      mkdirSync(join(dir, "packages", "pkg-a", "src"), { recursive: true });
      mkdirSync(join(dir, "apps", "dashboard", "src", "lib"), { recursive: true });
      writeFileSync(
        join(dir, "packages", "pkg-a", "src", "store.postgres.integration.test.ts"),
        "// test\n"
      );
      writeFileSync(
        join(dir, "apps", "dashboard", "src", "lib", "two-server.postgres.integration.test.ts"),
        "// test\n"
      );
      writeFileSync(
        join(dir, ".github", "workflows", "ci.yml"),
        [
          "jobs:",
          "  pg:",
          "    steps:",
          "      - run: |",
          "          npx vitest run packages/pkg-a/src/store.postgres.integration.test.ts",
          "          (cd apps/dashboard && npx vitest run src/lib/two-server.postgres.integration.test.ts)",
        ].join("\n")
      );

      const result = checkPostgresTestsInWorkflows(dir);
      assert.equal(result.total, 2);
      assert.deepEqual(result.orphaned, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports orphaned and comment-only Postgres integration tests", () => {
    const dir = mkdtempSync(join(tmpdir(), "clawql-pg-check-fail-"));
    try {
      mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
      mkdirSync(join(dir, "packages", "pkg-a", "src"), { recursive: true });
      writeFileSync(
        join(dir, "packages", "pkg-a", "src", "orphan.postgres.integration.test.ts"),
        "// test\n"
      );
      writeFileSync(
        join(dir, "packages", "pkg-a", "src", "commented.postgres.integration.test.ts"),
        "// test\n"
      );
      writeFileSync(
        join(dir, ".github", "workflows", "ci.yml"),
        "# packages/pkg-a/src/commented.postgres.integration.test.ts\njobs: {}\n"
      );

      const result = checkPostgresTestsInWorkflows(dir);
      assert.equal(result.total, 2);
      assert.deepEqual(result.orphaned, [
        "packages/pkg-a/src/commented.postgres.integration.test.ts",
        "packages/pkg-a/src/orphan.postgres.integration.test.ts",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports a test that takes the state database lock, whatever its name", () => {
    const dir = mkdtempSync(join(tmpdir(), "clawql-pg-check-lock-"));
    try {
      mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "src", "locked.test.ts"), "await acquireStatePostgresTestLock();\n");
      writeFileSync(join(dir, "src", "plain.test.ts"), "// test\n");
      writeFileSync(join(dir, ".github", "workflows", "ci.yml"), "jobs: {}\n");

      assert.deepEqual(checkPostgresTestsInWorkflows(dir).orphaned, ["src/locked.test.ts"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
