import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const ROUTE = join(dirname(fileURLToPath(import.meta.url)), "route.ts");

describe("local-inference install, mesh, and register are admin-only", () => {
  it("requires requireManagedAdminSession for install, mesh, and register", () => {
    const source = readFileSync(ROUTE, "utf8");
    for (const action of ["install", "mesh", "register"] as const) {
      const start = source.indexOf(`if (action === "${action}")`);
      expect(start, action).toBeGreaterThan(-1);
      const next = source.indexOf("if (action ===", start + 1);
      const block = source.slice(start, next === -1 ? undefined : next);
      expect(block, action).toContain("requireManagedAdminSession");
    }
  });

  it("lets members still read, verify, pair, and report a device", () => {
    const source = readFileSync(ROUTE, "utf8");
    for (const action of ["verify", "issuePairing", "consumePairing", "reportDevice"] as const) {
      const start = source.indexOf(`if (action === "${action}")`);
      expect(start, action).toBeGreaterThan(-1);
      const next = source.indexOf("if (action ===", start + 1);
      const block = source.slice(start, next === -1 ? undefined : next);
      expect(block, action).not.toContain("requireManagedAdminSession");
    }
    const getStart = source.indexOf("export async function GET");
    const postStart = source.indexOf("export async function POST");
    expect(source.slice(getStart, postStart)).toContain("requireManagedOrgSession");
    expect(source.slice(getStart, postStart)).not.toContain("requireManagedAdminSession");
  });
});
