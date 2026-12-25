/**
 * The customer-facing wording check must see string values that a page imports,
 * not only literals written in the page file.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const checker = join(dirname(fileURLToPath(import.meta.url)), "check-customer-facing-wording.mjs");

function runChecker(args, cwd) {
  return spawnSync(process.execPath, [checker, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, CLAWQL_WORDING_SCAN_ROOT: cwd },
  });
}

describe("customer-facing wording imported values", () => {
  it("fails when a scanned page imports a banned customer-facing string", () => {
    const dir = mkdtempSync(join(tmpdir(), "clawql-wording-import-"));
    try {
      mkdirSync(join(dir, "apps/www/src/lib"), { recursive: true });
      writeFileSync(
        join(dir, "apps/www/src/lib/identity.ts"),
        'export const PLANTED = "not wired for go-live";\n',
        "utf8"
      );
      writeFileSync(
        join(dir, "apps/www/src/lib/page.ts"),
        'import { PLANTED } from "./identity";\nexport const copy = PLANTED;\n',
        "utf8"
      );
      const result = runChecker([], dir);
      assert.notEqual(result.status, 0, result.stdout + result.stderr);
      assert.match(`${result.stdout}${result.stderr}`, /go-live/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails when the marketing site imports the new console address", () => {
    const dir = mkdtempSync(join(tmpdir(), "clawql-wording-www-"));
    try {
      mkdirSync(join(dir, "apps/www/src/lib"), { recursive: true });
      writeFileSync(
        join(dir, "apps/www/src/lib/identity.ts"),
        'export const PRODUCT_CLOUD_ORIGIN = "https://cloud.ontologiql.com";\n',
        "utf8"
      );
      writeFileSync(
        join(dir, "apps/www/src/lib/site.ts"),
        'import { PRODUCT_CLOUD_ORIGIN } from "./identity";\nexport const site = { urls: { console: PRODUCT_CLOUD_ORIGIN } };\n',
        "utf8"
      );
      const result = runChecker([], dir);
      assert.notEqual(result.status, 0, result.stdout + result.stderr);
      assert.match(`${result.stdout}${result.stderr}`, /cloud\.ontologiql\.com|ontologiql/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
