import { describe, expect, it } from "vitest";

import {
  isPathInsideHome,
  orgIdFromStatePath,
  shouldUsePostgresJsonState,
} from "./postgres-json-state.js";

describe("postgres json state path helpers", () => {
  it("takes org_id from the orgs/<id>/ part of the path", () => {
    expect(orgIdFromStatePath("/home/clawql/orgs/org-a/Auth/api-keys.json", "/home/clawql")).toBe(
      "org-a"
    );
    expect(
      orgIdFromStatePath("/home/clawql/agents/registry/orgs/org-b/instances.json", "/home/clawql")
    ).toBe("org-b");
  });

  it("leaves org_id empty for stores that are not under orgs/<id>/", () => {
    expect(orgIdFromStatePath("/home/clawql/Auth/identities.json", "/home/clawql")).toBeNull();
    expect(orgIdFromStatePath("/home/clawql/Payments/payments.json", "/home/clawql")).toBeNull();
  });

  it("treats a path inside CLAWQL_HOME as in-home and a temp path as outside", () => {
    expect(isPathInsideHome("/home/clawql/Auth/identities.json", "/home/clawql")).toBe(true);
    expect(isPathInsideHome("/tmp/other/store.json", "/home/clawql")).toBe(false);
  });

  it("does not switch to Postgres when CLAWQL_STATE_DATABASE_URL is unset", () => {
    expect(
      shouldUsePostgresJsonState("/home/clawql/Auth/identities.json", {
        CLAWQL_HOME: "/home/clawql",
      })
    ).toBe(false);
  });
});
