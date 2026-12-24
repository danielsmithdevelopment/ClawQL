/**
 * D6b Part B — DB6 / DB7 first-passkey enroll (CC2 auth_time) + passkey revoke.
 */
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { enrollApproveCredentialEffect } from "@/lib/managed/approve-webauthn";
import { listSupportAuditRuntimeEffect } from "@/lib/managed/live/impersonation";
import {
  applyManagedEnv,
  makeClawqlHome,
  managedRequest,
  mintAccessTokenJwt,
  ensureInternalWireMember,
  provisionInternalWireOrg,
  startSupabaseStub,
  type SupabaseStub,
} from "@/test-utils/d6b-wire-harness";

describe("D6b security-keys wire (DB6–DB7)", () => {
  let stub: SupabaseStub;
  let home: string;
  const prevEnv: Record<string, string | undefined> = {};
  const envKeys = [
    "CLAWQL_HOME",
    "CLAWQL_OBSIDIAN_VAULT_PATH",
    "CLAWQL_CONSOLE_SURFACE",
    "NEXT_PUBLIC_CLAWQL_CONSOLE_SURFACE",
    "NEXT_PUBLIC_SUPABASE_URL",
    "NEXT_PUBLIC_SUPABASE_ANON_KEY",
    "CLAWQL_MANAGED_DATA_SOURCE",
    "NODE_ENV",
    "CLAWQL_E2E_HARNESS",
    "CLAWQL_MANAGED_AUTH_MOCK",
  ] as const;

  beforeEach(async () => {
    for (const k of envKeys) prevEnv[k] = process.env[k];
    stub = await startSupabaseStub();
    home = await makeClawqlHome();
    applyManagedEnv({ home, stub });
    await provisionInternalWireOrg("org_wire_a");
  });

  afterEach(async () => {
    await stub.close();
    for (const k of envKeys) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
  });

  async function registerApprover(token: string): Promise<void> {
    stub.users.set(token, {
      id: "user-enroll",
      email: "approver@example.com",
      app_metadata: { role: "Approver", org_id: "org_wire_a", org_name: "A" },
      user_metadata: { full_name: "Approver" },
    });
    await ensureInternalWireMember({
      orgId: "org_wire_a",
      userId: "user-enroll",
      email: "approver@example.com",
    });
  }

  async function seedApproverKeys(
    count: number,
    opts?: { orgId?: string; userId?: string },
  ): Promise<string[]> {
    const userId = opts?.userId ?? "user-enroll";
    const orgId = opts?.orgId ?? "org_wire_a";
    const ids: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const credentialId = `cred_wire_${i}`;
      ids.push(credentialId);
      await Effect.runPromise(
        enrollApproveCredentialEffect(
          {
            subjectId: userId,
            credentialId,
            publicKeyBase64Url: Buffer.from(`pk-${i}`).toString("base64url"),
            counter: 0,
            label: `Key ${i}`,
            canApprove: true,
            orgId,
          },
          process.env,
        ),
      );
    }
    return ids;
  }

  it("DB6) first enroll with only fresh iat (no auth_time) → 403 recent_sign_in_required", async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = mintAccessTokenJwt({ sub: "user-enroll", iat: now, aud: "authenticated" });
    await registerApprover(token);
    const { POST } = await import("./route");
    const res = await POST(
      managedRequest(token, {
        method: "POST",
        body: JSON.stringify({ action: "enroll_challenge" }),
        host: "127.0.0.1:3040",
      })
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error?: string; detail?: string };
    expect(`${body.error ?? ""} ${body.detail ?? ""}`).toMatch(
      /recent_sign_in|Sign in again before enrolling/i
    );
  });

  it("DB7) first enroll with fresh auth_time → challenge options issued", async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = mintAccessTokenJwt({
      sub: "user-enroll",
      iat: now,
      auth_time: now,
      aud: "authenticated",
    });
    await registerApprover(token);
    const { POST } = await import("./route");
    const res = await POST(
      managedRequest(token, {
        method: "POST",
        body: JSON.stringify({ action: "enroll_challenge" }),
        host: "127.0.0.1:3040",
      })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      options?: unknown;
      challenge?: string;
      firstKey?: boolean;
    };
    expect(body.options).toBeTruthy();
    expect(body.challenge).toBeTruthy();
    expect(body.firstKey).toBe(true);
  });

  it("revoke_challenge with two keys → 403 two-key rule", async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = mintAccessTokenJwt({
      sub: "user-enroll",
      iat: now,
      auth_time: now,
      aud: "authenticated",
    });
    await registerApprover(token);
    const ids = await seedApproverKeys(2);
    const { POST } = await import("./route");
    const res = await POST(
      managedRequest(token, {
        method: "POST",
        body: JSON.stringify({ action: "revoke_challenge", credentialId: ids[0] }),
        host: "127.0.0.1:3040",
      }),
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error?: string; explanation?: string };
    expect(body.error).toMatch(/two-key/i);
    expect(body.explanation).toMatch(/replacement key first/i);
  });

  it("revoke_verify with three keys + fresh auth_time → ok and audit", async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = mintAccessTokenJwt({
      sub: "user-enroll",
      iat: now,
      auth_time: now,
      aud: "authenticated",
    });
    await registerApprover(token);
    const ids = await seedApproverKeys(3);
    const { POST, GET } = await import("./route");

    const challengeRes = await POST(
      managedRequest(token, {
        method: "POST",
        body: JSON.stringify({ action: "revoke_challenge", credentialId: ids[0] }),
        host: "127.0.0.1:3040",
      }),
    );
    expect(challengeRes.status).toBe(200);
    const challengeBody = (await challengeRes.json()) as {
      options?: { allowCredentials?: Array<{ id: string }> };
      freshSignInAccepted?: boolean;
    };
    expect(challengeBody.freshSignInAccepted).toBe(true);
    expect(challengeBody.options?.allowCredentials?.some((c) => c.id === ids[0])).toBe(false);

    const verifyRes = await POST(
      managedRequest(token, {
        method: "POST",
        body: JSON.stringify({ action: "revoke_verify", credentialId: ids[0] }),
        host: "127.0.0.1:3040",
      }),
    );
    expect(verifyRes.status).toBe(200);
    const verifyBody = (await verifyRes.json()) as {
      ok?: boolean;
      gate?: string;
      revoked?: { id: string };
    };
    expect(verifyBody.ok).toBe(true);
    expect(verifyBody.gate).toBe("fresh_sign_in");
    expect(verifyBody.revoked?.id).toBe(ids[0]);

    const listRes = await GET(managedRequest(token, { method: "GET", host: "127.0.0.1:3040" }));
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { keys?: Array<{ id: string }> };
    expect(listBody.keys?.map((k) => k.id).sort()).toEqual([ids[1], ids[2]].sort());

    const audit = await Effect.runPromise(listSupportAuditRuntimeEffect("org_wire_a"));
    expect(
      audit.some(
        (e) =>
          e.action === "passkey.revoke" &&
          /Revoked passkey/i.test(e.outcome) &&
          e.actor === "approver@example.com",
      ),
    ).toBe(true);
  });
});
