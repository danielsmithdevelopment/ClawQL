/**
 * Managed org delete gate — WebAuthn required; pinVerified ignored.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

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
import { createSoftAuthenticator } from "@/test-utils/soft-webauthn";
import { Effect } from "effect";
import { enrollApproveCredentialEffect } from "@/lib/managed/approve-webauthn";

const ORG = "org_wire_delete";

describe("POST /org/delete wire", () => {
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
    "CLAWQL_WORM_ENABLED",
    "CLAWQL_WORM_LOCAL",
    "NODE_ENV",
    "CLAWQL_E2E_HARNESS",
    "CLAWQL_MANAGED_AUTH_MOCK",
    "CLAWQL_DESKTOP_MANAGED_FIXTURE",
    "CLAWQL_DESKTOP_MODE",
    "CLAWQL_MANAGED_ORG_ID",
  ] as const;

  beforeEach(async () => {
    for (const k of envKeys) prevEnv[k] = process.env[k];
    stub = await startSupabaseStub();
    home = await makeClawqlHome();
    applyManagedEnv({ home, stub });
    process.env.CLAWQL_MANAGED_ORG_ID = ORG;
    delete process.env.CLAWQL_E2E_HARNESS;
    await provisionInternalWireOrg(ORG);
  });

  afterEach(async () => {
    await stub.close();
    for (const k of envKeys) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
  });

  async function registerAdmin(token: string, userId = "user-delete-admin"): Promise<void> {
    stub.users.set(token, {
      id: userId,
      email: "admin@example.com",
      app_metadata: {
        role: "Org admin",
        org_id: ORG,
        org_name: "Delete Wire Org",
      },
      user_metadata: {},
    });
    await ensureInternalWireMember({
      orgId: ORG,
      userId,
      email: "admin@example.com",
      orgRole: "billing_admin",
    });
  }

  it("refuses delete when only pinVerified is set (no WebAuthn)", async () => {
    const token = mintAccessTokenJwt({
      sub: "user-delete-admin",
      auth_time: Math.floor(Date.now() / 1000),
    });
    await registerAdmin(token);
    const { POST } = await import("./route");
    const res = await POST(
      managedRequest(token, {
        method: "POST",
        body: JSON.stringify({ pinVerified: true }),
      }),
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toMatch(/Passkey required/i);
  });

  it("refuses delete_challenge when sign-in is stale", async () => {
    const token = mintAccessTokenJwt({
      sub: "user-delete-admin",
      auth_time: Math.floor(Date.now() / 1000) - 600,
    });
    await registerAdmin(token);
    const { POST } = await import("./route");
    const res = await POST(
      managedRequest(token, {
        method: "POST",
        body: JSON.stringify({ action: "delete_challenge" }),
      }),
    );
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toMatch(/sign in again/i);
  });

  it("issues delete_challenge after fresh sign-in + enrolled passkey", async () => {
    const userId = "user-delete-admin";
    const token = mintAccessTokenJwt({
      sub: userId,
      auth_time: Math.floor(Date.now() / 1000),
    });
    await registerAdmin(token, userId);
    const soft = createSoftAuthenticator();
    await Effect.runPromise(
      enrollApproveCredentialEffect(
        {
          subjectId: userId,
          credentialId: soft.credentialId,
          publicKeyBase64Url: soft.publicKeyCoseBase64Url,
          counter: 0,
          canApprove: true,
          transports: ["internal"],
          orgId: ORG,
          label: "Wire delete key",
        },
        process.env,
      ),
    );
    const { POST } = await import("./route");
    const res = await POST(
      managedRequest(token, {
        method: "POST",
        body: JSON.stringify({ action: "delete_challenge" }),
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { options?: { challenge?: string } };
    expect(body.options?.challenge).toBeTruthy();
  });
});
