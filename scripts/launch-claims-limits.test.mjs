import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { collectLimitClaimViolations, LIMIT_CLAIMS } from "./launch-claims-limits.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

function writeFixture(dir, files) {
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body);
  }
}

function fixtureFromRepo() {
  const files = {
    "docs/launch/claims-list.md": readFileSync(join(repoRoot, "docs/launch/claims-list.md"), "utf8"),
  };
  for (const spec of LIMIT_CLAIMS) {
    for (const surface of spec.surfaces) {
      files[surface.path] = readFileSync(join(repoRoot, surface.path), "utf8");
    }
  }
  return files;
}

describe("launch claims limits", () => {
  it("keeps limit and negative claims from being removed or upgraded", () => {
    expect(collectLimitClaimViolations(repoRoot)).toEqual([]);
  });

  it("fails when a later page pass removes a limit claim", () => {
    const dir = mkdtempSync(join(tmpdir(), "launch-claims-limits-"));
    try {
      const files = fixtureFromRepo();
      files["apps/www/src/app/enterprise/page.tsx"] = files[
        "apps/www/src/app/enterprise/page.tsx"
      ].replace("No FedRAMP authorization today.", "");
      writeFixture(dir, files);
      const errors = collectLimitClaimViolations(dir);
      expect(errors.some((e) => e.includes("D16") && e.includes("No FedRAMP authorization today"))).toBe(
        true
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails when a later page pass upgrades a limit claim", () => {
    const dir = mkdtempSync(join(tmpdir(), "launch-claims-limits-"));
    try {
      const files = fixtureFromRepo();
      files["README.md"] = files["README.md"].replace(
        "optional hardware attestation",
        "hardware attestation"
      );
      writeFixture(dir, files);
      const errors = collectLimitClaimViolations(dir);
      expect(errors.some((e) => e.includes("R4") && e.includes("optional hardware attestation"))).toBe(
        true
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails when a limit row is rewritten to unproven-hold", () => {
    const dir = mkdtempSync(join(tmpdir(), "launch-claims-limits-"));
    try {
      const files = fixtureFromRepo();
      files["docs/launch/claims-list.md"] = files["docs/launch/claims-list.md"].replace(
        /(\| D19 \|[^\n]*\| )accurate-limit( \|)/,
        "$1unproven-hold$2"
      );
      writeFixture(dir, files);
      const errors = collectLimitClaimViolations(dir);
      expect(errors.some((e) => e.includes("D19") && e.includes("accurate-limit"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
