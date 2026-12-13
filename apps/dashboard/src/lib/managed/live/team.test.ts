import { Effect } from "effect";
import { beforeEach, describe, expect, it } from "vitest";

import {
  inviteManagedTeamPersonEffect,
  listManagedTeamEffect,
  resetManagedTeamInvitesEffect,
} from "./team";

describe("managed team live layer", () => {
  beforeEach(async () => {
    await Effect.runPromise(resetManagedTeamInvitesEffect());
  });

  it("lists fixture people, groups, and roles", async () => {
    const listed = await Effect.runPromise(
      listManagedTeamEffect({
        orgId: "org_acme",
        env: { ...process.env, CLAWQL_MANAGED_DATA_SOURCE: "fixture" },
      }),
    );
    expect(listed.source).toBe("fixture");
    expect(listed.people.some((p) => p.id === "dana")).toBe(true);
    expect(listed.groups.length).toBeGreaterThan(0);
    expect(listed.roles.some((r) => r.id === "admin")).toBe(true);
  });

  it("returns an empty live roster when org id is unset (no Acme fixture)", async () => {
    const listed = await Effect.runPromise(
      listManagedTeamEffect({
        orgId: "",
        env: {
          ...process.env,
          CLAWQL_MANAGED_DATA_SOURCE: "live",
          CLAWQL_MANAGED_ORG_ID: "",
          NODE_ENV: "production",
        },
      }),
    );
    expect(listed.source).toBe("live");
    expect(listed.people).toEqual([]);
  });

  it("requires acceptance checkboxes before invite", async () => {
    const exit = await Effect.runPromiseExit(
      inviteManagedTeamPersonEffect({
        email: "new@acme.example",
        orgId: "org_acme",
        acceptCanApprove: true,
        acceptSecurityKeys: false,
        acceptAuditRecorded: true,
        env: { ...process.env, CLAWQL_MANAGED_DATA_SOURCE: "fixture" },
      }),
    );
    expect(exit._tag).toBe("Failure");
  });

  it("invites a person once acceptance is complete (fixture only)", async () => {
    const invited = await Effect.runPromise(
      inviteManagedTeamPersonEffect({
        email: "alex@acme.example",
        name: "Alex Rivera",
        role: "Member",
        orgId: "org_acme",
        acceptCanApprove: true,
        acceptSecurityKeys: true,
        acceptAuditRecorded: true,
        env: { ...process.env, CLAWQL_MANAGED_DATA_SOURCE: "fixture" },
      }),
    );
    expect(invited.person.email).toBe("alex@acme.example");
    expect(invited.person.invitePending).toBe(true);
    const listed = await Effect.runPromise(
      listManagedTeamEffect({
        orgId: "org_acme",
        env: { ...process.env, CLAWQL_MANAGED_DATA_SOURCE: "fixture" },
      }),
    );
    expect(listed.people.some((p) => p.email === "alex@acme.example")).toBe(true);

    // Org B does not see org A's invite.
    const other = await Effect.runPromise(
      listManagedTeamEffect({
        orgId: "org_other",
        env: { ...process.env, CLAWQL_MANAGED_DATA_SOURCE: "fixture" },
      }),
    );
    expect(other.people.some((p) => p.email === "alex@acme.example")).toBe(false);
  });

  it("fails closed for live/production invites", async () => {
    const exit = await Effect.runPromiseExit(
      inviteManagedTeamPersonEffect({
        email: "prod@example.com",
        orgId: "org_live",
        acceptCanApprove: true,
        acceptSecurityKeys: true,
        acceptAuditRecorded: true,
        env: {
          ...process.env,
          CLAWQL_MANAGED_DATA_SOURCE: "live",
          CLAWQL_E2E_HARNESS: "",
          NODE_ENV: "production",
        },
      }),
    );
    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Failure") {
      const msg = String(exit.cause);
      expect(msg).toMatch(/coming_soon/);
    }
  });
});
