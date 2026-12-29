import { Effect } from "effect";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { getManagedMemoryEffect, listManagedMemoryEffect } from "./memory";
import { applyRemovedMemberPrivateItemsEffect } from "./memory-visibility";
import { listOrgVaultNotesEffect } from "./memory-vault";
import { uploadManagedMemoryFileEffect } from "./memory-upload";
import { addOrgMember, createOrg } from "clawql-payments";
import { IdentityStoreService, identityStoreLiveLayer } from "clawql-auth";
import { rm, writeFile as writeFs } from "node:fs/promises";

function session(orgId: string, userId: string, role = "Member") {
  return {
    mode: "mock" as const,
    userId,
    email: `${userId}@example.com`,
    displayName: userId,
    role,
    initials: "U",
    orgId,
    orgName: orgId,
    planLabel: "Team plan",
  };
}

describe("console note visibility (T43)", () => {
  it("hides a private upload from another member and keeps the default company-visible", async () => {
    const home = await mkdtemp(join(tmpdir(), "t43-console-"));
    const env = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_MEMORY_DB: "0",
    };
    const prev = { ...process.env };
    Object.assign(process.env, env);
    await createOrg(
      {
        orgId: "org_a",
        billingAdminTenantId: "user-a",
        billingAdminEmail: "user-a@example.com",
        planId: "internal",
      },
      { ...process.env, CLAWQL_CREDITS_ENABLED: "1" }
    );

    const uploaded = await Effect.runPromise(
      uploadManagedMemoryFileEffect({
        session: session("org_a", "user-a"),
        filename: "secret.txt",
        bytes: new TextEncoder().encode("private-console-token-aaa unique"),
        visibility: "private",
      })
    );
    await Effect.runPromise(
      uploadManagedMemoryFileEffect({
        session: session("org_a", "user-a"),
        filename: "handbook.txt",
        bytes: new TextEncoder().encode("company-console-token-bbb unique"),
      })
    );

    const asB = await Effect.runPromise(
      listManagedMemoryEffect({
        orgId: "org_a",
        requesterUserId: "user-b",
        env,
      })
    );
    expect(asB.results.some((r) => r.id === uploaded.notePath)).toBe(false);
    expect(asB.results.some((r) => r.title.toLowerCase().includes("handbook"))).toBe(true);

    const openB = await Effect.runPromise(
      getManagedMemoryEffect(uploaded.notePath, {
        orgId: "org_a",
        requesterUserId: "user-b",
        env,
      })
    );
    expect(openB.result).toBeNull();

    const asA = await Effect.runPromise(
      listManagedMemoryEffect({
        orgId: "org_a",
        requesterUserId: "user-a",
        env,
      })
    );
    expect(asA.results.some((r) => r.id === uploaded.notePath)).toBe(true);

    Object.assign(process.env, prev);
  });

  it("hands a removed member's private notes to a named person", async () => {
    const home = await mkdtemp(join(tmpdir(), "t43-remove-"));
    const env = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
    };
    const root = join(home, "orgs", "org_a", "Memory");
    await mkdir(root, { recursive: true });
    await writeFile(
      join(root, "secret.md"),
      `---\ntitle: "Secret"\nownerUserId: "user-a"\nvisibility: "private"\n---\n# Secret\n\nbody\n`,
      "utf8"
    );
    await createOrg(
      {
        orgId: "org_a",
        billingAdminTenantId: "user-admin",
        billingAdminEmail: "user-admin@example.com",
        planId: "internal",
      },
      { ...process.env, CLAWQL_CREDITS_ENABLED: "1", CLAWQL_HOME: home }
    );
    await addOrgMember(
      {
        orgId: "org_a",
        memberTenantId: "user-c",
        actorTenantId: "user-admin",
        allocationRoleId: "employee",
        orgRole: "member",
        bypassSeatCheck: true,
        email: "user-c@example.com",
      },
      { ...process.env, CLAWQL_CREDITS_ENABLED: "1", CLAWQL_HOME: home }
    );

    const moved = await Effect.runPromise(
      applyRemovedMemberPrivateItemsEffect({
        session: session("org_a", "user-admin", "Org admin"),
        orgId: "org_a",
        memberUserId: "user-a",
        disposition: "transfer",
        transferToUserId: "user-c",
        env,
      })
    );
    expect(moved.transferred).toBe(1);
    const raw = await readFile(join(root, "secret.md"), "utf8");
    expect(raw).toContain('ownerUserId: "user-c"');
    expect(raw).toContain('visibility: "private"');

    const asC = await Effect.runPromise(
      listOrgVaultNotesEffect({ orgId: "org_a", env, requesterUserId: "user-c" })
    );
    expect(asC.notes.some((n) => n.id === "Memory/secret.md")).toBe(true);
    const asB = await Effect.runPromise(
      listOrgVaultNotesEffect({ orgId: "org_a", env, requesterUserId: "user-b" })
    );
    expect(asB.notes.some((n) => n.id === "Memory/secret.md")).toBe(false);
  });

  it("hands transferred notes to the recipient's sign-in id", async () => {
    const home = await mkdtemp(join(tmpdir(), "t43-remove-resolved-"));
    const env = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_CREDITS_ENABLED: "1",
    };
    const prev = { ...process.env };
    Object.assign(process.env, env);
    const root = join(home, "orgs", "org_a", "Memory");
    await mkdir(root, { recursive: true });
    await writeFile(
      join(root, "secret.md"),
      `---\ntitle: "Secret"\nownerUserId: "user-a"\nvisibility: "private"\n---\n# Secret\n\nbody\n`,
      "utf8"
    );
    await createOrg(
      {
        orgId: "org_a",
        billingAdminTenantId: "user-admin",
        billingAdminEmail: "user-admin@example.com",
        planId: "internal",
      },
      env
    );
    const recipient = await Effect.runPromise(
      Effect.gen(function* () {
        const ids = yield* IdentityStoreService;
        return yield* ids.getOrCreateFromLinkedIdentity({
          provider: "supabase",
          subject: "sb-recipient",
          email: "user-c@example.com",
        });
      }).pipe(Effect.provide(identityStoreLiveLayer(env)))
    );
    await addOrgMember(
      {
        orgId: "org_a",
        memberTenantId: recipient.userId,
        actorTenantId: "user-admin",
        allocationRoleId: "employee",
        orgRole: "member",
        bypassSeatCheck: true,
        email: "user-c@example.com",
      },
      env
    );

    await Effect.runPromise(
      applyRemovedMemberPrivateItemsEffect({
        session: session("org_a", "user-admin", "Org admin"),
        orgId: "org_a",
        memberUserId: "user-a",
        disposition: "transfer",
        transferToUserId: recipient.userId,
        env,
      })
    );
    const raw = await readFile(join(root, "secret.md"), "utf8");
    expect(raw).toContain('ownerUserId: "sb-recipient"');
    Object.assign(process.env, prev);
  });

  it("refuses to hand notes to someone who is not a member, and stops if Memory cannot be read", async () => {
    const home = await mkdtemp(join(tmpdir(), "t43-remove-fail-"));
    const env = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_CREDITS_ENABLED: "1",
    };
    const orgHome = join(home, "orgs", "org_a");
    await mkdir(join(orgHome, "Memory"), { recursive: true });
    await writeFile(
      join(orgHome, "Memory", "secret.md"),
      `---\ntitle: "Secret"\nownerUserId: "user-a"\nvisibility: "private"\n---\n# Secret\n\nbody\n`,
      "utf8"
    );
    await createOrg(
      {
        orgId: "org_a",
        billingAdminTenantId: "user-admin",
        billingAdminEmail: "user-admin@example.com",
        planId: "internal",
      },
      env
    );

    await expect(
      Effect.runPromise(
        applyRemovedMemberPrivateItemsEffect({
          session: session("org_a", "user-admin", "Org admin"),
          orgId: "org_a",
          memberUserId: "user-a",
          disposition: "transfer",
          transferToUserId: "not-a-member",
          env,
        })
      )
    ).rejects.toThrow(/transfer_target_not_member/);

    await rm(join(orgHome, "Memory"), { recursive: true, force: true });
    await writeFs(join(orgHome, "Memory"), "not-a-folder", "utf8");
    await expect(
      Effect.runPromise(
        applyRemovedMemberPrivateItemsEffect({
          session: session("org_a", "user-admin", "Org admin"),
          orgId: "org_a",
          memberUserId: "user-a",
          disposition: "delete",
          env,
        })
      )
    ).rejects.toThrow();
  });
});
