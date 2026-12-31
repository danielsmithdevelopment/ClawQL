import { describe, expect, it } from "vitest";
import { COMPANY_DATA_REGISTRY_VERSION } from "clawql-core";

import { KEPT_AFTER_ORG_DELETE } from "@/lib/managed/org-delete-kept-copy";

import {
  getOrgDeleteDisclosureItems,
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
    const err = new OrgDeleteError(
      "sign in again before deleting the org",
      401,
      "reauthentication_required"
    );
    expect(err).toBeInstanceOf(Error);
    expect(err.status).toBe(401);
    expect(err.code).toBe("reauthentication_required");
  });

  it("generates pre-deletion disclosure items directly from the canonical registry", () => {
    expect(COMPANY_DATA_REGISTRY_VERSION).toBeTruthy();
    const items = getOrgDeleteDisclosureItems();
    expect(items.length).toBeGreaterThan(0);
    expect(items.some((i) => i.id === "pg.clawql_audit_chain")).toBe(true);
    expect(items.some((i) => i.id === "nats.clawql_events")).toBe(true);
    expect(items.some((i) => i.id === "obj.daily_encrypted_backups")).toBe(true);
    for (const item of items) {
      expect(item.keptReason.trim().length).toBeGreaterThan(0);
      if (item.onOrgDelete === "kept_with_disclosure") {
        expect(item.containsDocText).toBe(false);
      }
    }
  });

  it("DEL-13: the delete screen covers every kept store once and names the only ones with document text", () => {
    const kept = getOrgDeleteDisclosureItems();
    const shown = KEPT_AFTER_ORG_DELETE.flatMap((item) => item.storeIds);
    expect([...shown].sort()).toEqual(kept.map((item) => item.id).sort());

    const withText = kept.filter((item) => item.containsDocText).map((item) => item.id);
    const lines = KEPT_AFTER_ORG_DELETE.filter((item) =>
      item.storeIds.some((id) => withText.includes(id))
    );
    expect(lines.map((item) => item.id)).toEqual(["backups"]);
    expect([...lines[0]!.storeIds].sort()).toEqual([...withText].sort());
  });
});
