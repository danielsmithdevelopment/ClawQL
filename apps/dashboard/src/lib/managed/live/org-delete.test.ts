import { describe, expect, it } from "vitest";

import {
  ORG_DELETE_CHANGE_HASH,
  ORG_DELETE_DECISION,
  ORG_DELETE_FRESH_SIGN_IN_SECONDS,
  ORG_DELETE_KIND,
  ORG_DELETE_REVIEW_ID,
  OrgDeleteError,
} from "./org-delete";

describe("org-delete constants", () => {
  it("uses a 5-minute fresh sign-in window by default", () => {
    expect(ORG_DELETE_FRESH_SIGN_IN_SECONDS).toBe(300);
  });

  it("scopes WebAuthn challenges to org_delete", () => {
    expect(ORG_DELETE_REVIEW_ID).toBe("__org_delete__");
    expect(ORG_DELETE_KIND).toBe("org_delete");
    expect(ORG_DELETE_DECISION).toBe("org_delete");
    expect(ORG_DELETE_CHANGE_HASH).toBe("org_delete");
  });

  it("OrgDeleteError carries HTTP status + code", () => {
    const err = new OrgDeleteError("sign in again before deleting the org", 401, "reauthentication_required");
    expect(err).toBeInstanceOf(Error);
    expect(err.status).toBe(401);
    expect(err.code).toBe("reauthentication_required");
  });
});
