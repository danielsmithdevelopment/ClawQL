import { Effect } from "effect";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  OrgIdPathError,
  resolveContainedOrgHomeEffect,
  resolveContainedOrgSubpathEffect,
  sanitizeOrgIdEffect,
} from "./sanitize-org-id.js";

describe("sanitizeOrgIdEffect", () => {
  it("accepts plain org ids", async () => {
    await expect(Effect.runPromise(sanitizeOrgIdEffect("org_acme"))).resolves.toBe("org_acme");
  });

  it("rejects empty, dots, separators, and traversal", async () => {
    for (const bad of ["", "   ", ".", ".hidden", "..", "../etc", "org/a", "org\\a", "a\0b"]) {
      const err = await Effect.runPromise(sanitizeOrgIdEffect(bad).pipe(Effect.flip));
      expect(err).toBeInstanceOf(OrgIdPathError);
    }
  });
});

describe("resolveContainedOrgHomeEffect", () => {
  const home = resolve("/tmp/clawql-home-sanitize");

  it("returns home/orgs/<id>", async () => {
    const path = await Effect.runPromise(
      resolveContainedOrgHomeEffect({ home, orgId: "deleteco" })
    );
    expect(path).toBe(resolve(home, "orgs", "deleteco"));
  });

  it("refuses traversal ids before join", async () => {
    const err = await Effect.runPromise(
      resolveContainedOrgHomeEffect({ home, orgId: ".." }).pipe(Effect.flip)
    );
    expect(err.reason).toBe("org_invalid");
  });
});

describe("resolveContainedOrgSubpathEffect", () => {
  it("contains agents registry paths", async () => {
    const home = resolve("/tmp/clawql-home-sanitize");
    const path = await Effect.runPromise(
      resolveContainedOrgSubpathEffect({
        home,
        orgId: "org_x",
        segmentsBeforeOrgs: ["agents", "registry"],
      })
    );
    expect(path).toBe(join(home, "agents", "registry", "orgs", "org_x"));
  });
});
