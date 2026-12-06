/**
 * P5 — Auth fails closed (dashboard AA1/AA2 / V1 / k8s sync).
 *
 * Metamorphic: elevating only user_metadata never grants approve; corrupting or
 * removing an approval proof never flips a reject into accept; production
 * managed harness flags stay refused; k8s sync stays denied without a matching
 * Bearer token. Seeds: d8bbde57a, 1287a462c, f3abb3ca1.
 */
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";

import {
  isE2eApprovalProof,
  isWebAuthnApprovalProof,
  sessionCanApprove,
  type ApprovalProofInput,
} from "./api-auth";
import { k8sSyncAuthOk } from "./k8s-dashboard-auth";
import { listProdManagedHarnessFlags } from "./managed/prod-harness-refuse";
import { claimsFromSupabaseUserBody } from "./managed/supabase-user-claims";

afterEach(() => {
  delete process.env.CLAWQL_DASHBOARD_SYNC_TOKEN;
  delete process.env.CLAWQL_E2E_HARNESS;
  delete process.env.CLAWQL_MANAGED_AUTH_MOCK;
  delete process.env.CLAWQL_DESKTOP_MANAGED_FIXTURE;
  delete process.env.CLAWQL_CONSOLE_SURFACE;
});

const APPROVER_ROLES = ["Org admin", "Owner", "Approver", "operator"] as const;
const NON_APPROVER_ROLES = ["Member", "Viewer", "guest", ""] as const;

describe("P5 dashboard AA1 — user_metadata elevation never allows approve", () => {
  it("forged role/org in user_metadata alone never yields sessionCanApprove", () => {
    fc.assert(
      fc.property(
        fc.uuid(),
        fc.emailAddress(),
        fc.constantFrom(...APPROVER_ROLES),
        fc.string({ minLength: 1, maxLength: 24 }),
        fc.option(fc.constantFrom(...NON_APPROVER_ROLES), { nil: undefined }),
        fc.option(fc.string({ minLength: 0, maxLength: 12 }), { nil: undefined }),
        (userId, email, forgedRole, forgedOrg, appRole, appOrg) => {
          const claims = claimsFromSupabaseUserBody({
            id: userId,
            email,
            app_metadata: {
              ...(appRole !== undefined ? { role: appRole } : {}),
              ...(appOrg !== undefined ? { org_id: appOrg } : {}),
            },
            user_metadata: {
              role: forgedRole,
              org_id: forgedOrg,
              full_name: "Forged Name",
            },
          });
          expect(claims).not.toBeNull();
          if (!claims) return;
          // AA1: forged user_metadata must not be copied into role/org.
          // Skip when app_metadata happens to carry the same string — that is a
          // legitimate source, not elevation from user_metadata.
          if (appRole !== forgedRole) {
            expect(claims.role).not.toBe(forgedRole);
          }
          if (appOrg !== forgedOrg) {
            expect(claims.orgId).not.toBe(forgedOrg);
          }
          const session = {
            mode: "supabase" as const,
            userId: claims.userId,
            email: claims.email,
            displayName: claims.displayName,
            role: claims.role,
            initials: "XX",
            orgId: claims.orgId ?? "",
            orgName: claims.orgName,
            planLabel: claims.planLabel,
          };
          // Without app_metadata elevation, approve must stay denied.
          if (
            !appRole ||
            NON_APPROVER_ROLES.includes(appRole as (typeof NON_APPROVER_ROLES)[number])
          ) {
            expect(sessionCanApprove(session)).toBe(false);
          }
          if (!appOrg?.trim()) {
            expect(sessionCanApprove(session)).toBe(false);
          }
        }
      ),
      { numRuns: 120 }
    );
  });
});

describe("P5 dashboard AA2 — proof corruption never turns deny into allow", () => {
  it("removing or corrupting a non-WebAuthn proof stays rejected", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant(null),
          fc.constant(undefined),
          fc.string({ minLength: 0, maxLength: 40 }),
          fc.record({
            method: fc.constantFrom(
              "nfc_security_key",
              "device_biometric_reviewer_demo",
              "session_hmac",
              "webauthn",
              ""
            ),
            attestation: fc.option(fc.string({ minLength: 0, maxLength: 24 }), { nil: undefined }),
            signature: fc.option(fc.string({ minLength: 0, maxLength: 24 }), { nil: undefined }),
            credentialId: fc.option(fc.string({ minLength: 0, maxLength: 24 }), { nil: undefined }),
            response: fc.option(fc.dictionary(fc.string(), fc.string()), { nil: undefined }),
          })
        ),
        fc.constantFrom("remove" as const, "corrupt" as const),
        (proof, mode) => {
          const baseline =
            isWebAuthnApprovalProof(proof as ApprovalProofInput) ||
            isE2eApprovalProof(proof as ApprovalProofInput);
          if (baseline) return;

          let mutated: ApprovalProofInput;
          if (mode === "remove") {
            mutated = null;
          } else if (proof == null) {
            mutated = { method: "nfc_security_key", attestation: "x" };
          } else if (typeof proof === "string") {
            mutated = `${proof}-x`;
          } else {
            mutated = {
              ...proof,
              method: proof.method === "webauthn" ? "nfc_security_key" : proof.method,
              response: undefined,
              attestation: `${proof.attestation ?? ""}x`,
            };
          }
          expect(isWebAuthnApprovalProof(mutated)).toBe(false);
        }
      ),
      { numRuns: 150 }
    );
  });
});

describe("P5 regression seeds", () => {
  it("d8bbde57a: user_metadata Org admin without app_metadata never canApprove", () => {
    const claims = claimsFromSupabaseUserBody({
      id: "user-aa1",
      email: "a@example.com",
      app_metadata: {},
      user_metadata: { role: "Org admin", org_id: "org_forged" },
    });
    expect(claims?.role).toBe("Member");
    expect(claims?.orgId).toBeUndefined();
    expect(
      sessionCanApprove({
        mode: "supabase",
        userId: claims!.userId,
        email: claims!.email,
        displayName: claims!.displayName,
        role: claims!.role,
        initials: "AA",
        orgId: claims!.orgId ?? "",
        orgName: claims!.orgName,
        planLabel: claims!.planLabel,
      })
    ).toBe(false);
  });

  it("1287a462c: k8s sync denies when CLAWQL_DASHBOARD_SYNC_TOKEN unset", () => {
    delete process.env.CLAWQL_DASHBOARD_SYNC_TOKEN;
    const req = new Request("http://127.0.0.1/api/k8s/sync", {
      headers: { authorization: "Bearer anything" },
    });
    expect(k8sSyncAuthOk(req)).toBe(false);
  });

  it("f3abb3ca1: prod managed + CLAWQL_E2E_HARNESS lists the flag", () => {
    const listed = listProdManagedHarnessFlags({
      NODE_ENV: "production",
      CLAWQL_CONSOLE_SURFACE: "managed",
      CLAWQL_E2E_HARNESS: "1",
    });
    expect(listed).toContain("CLAWQL_E2E_HARNESS");
  });
});

describe("P5 dashboard V1 / k8s sync fail closed (1287a462c / f3abb3ca1)", () => {
  it("production managed console lists set harness flags (never empty when flags on)", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(
          "CLAWQL_E2E_HARNESS",
          "CLAWQL_MANAGED_AUTH_MOCK",
          "CLAWQL_DESKTOP_MANAGED_FIXTURE"
        ),
        (flag) => {
          const env: NodeJS.ProcessEnv = {
            NODE_ENV: "production",
            CLAWQL_CONSOLE_SURFACE: "managed",
            [flag]: flag === "CLAWQL_E2E_HARNESS" ? "1" : "true",
          };
          const listed = listProdManagedHarnessFlags(env);
          expect(listed.length).toBeGreaterThan(0);
          expect(listed).toContain(flag);
        }
      ),
      { numRuns: 9 }
    );
  });

  it("k8s sync denies when token missing or Bearer corrupted", () => {
    fc.assert(
      fc.property(
        fc.option(fc.string({ minLength: 1, maxLength: 32 }), { nil: undefined }),
        fc.option(fc.string({ minLength: 0, maxLength: 40 }), { nil: undefined }),
        fc.boolean(),
        (expected, presented, useBearerPrefix) => {
          if (expected) process.env.CLAWQL_DASHBOARD_SYNC_TOKEN = expected;
          else delete process.env.CLAWQL_DASHBOARD_SYNC_TOKEN;

          const hdr =
            presented === undefined ? "" : useBearerPrefix ? `Bearer ${presented}` : presented;
          const req = new Request("http://127.0.0.1/api/k8s/sync", {
            headers: hdr ? { authorization: hdr } : {},
          });
          const ok = k8sSyncAuthOk(req);
          if (!expected) {
            expect(ok).toBe(false);
            return;
          }
          const exact = `Bearer ${expected}`;
          if (hdr !== exact) expect(ok).toBe(false);
        }
      ),
      { numRuns: 100 }
    );
  });
});
