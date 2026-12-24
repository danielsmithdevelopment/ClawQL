/**
 * Hosted passkey path: a request on the configured console host is accepted,
 * and a forged Host is refused before a challenge is issued.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  applyManagedEnv,
  ensureInternalWireMember,
  makeClawqlHome,
  managedRequest,
  mintAccessTokenJwt,
  provisionInternalWireOrg,
  startSupabaseStub,
  type SupabaseStub,
} from "@/test-utils/d6b-wire-harness";

describe("hosted passkey request path", () => {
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
    "CLAWQL_MANAGED_MULTI_TENANT",
    "CLAWQL_CONSOLE_ORIGIN",
    "CLAWQL_PASSKEY_RP_ID",
  ] as const;

  beforeEach(async () => {
    for (const k of envKeys) prevEnv[k] = process.env[k];
    stub = await startSupabaseStub();
    home = await makeClawqlHome("clawql-hosted-passkey-");
    applyManagedEnv({
      home,
      stub,
      extra: {
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_CONSOLE_ORIGIN: "http://localhost:3040",
        CLAWQL_PASSKEY_RP_ID: "localhost",
      },
    });
    await provisionInternalWireOrg("org_hosted_passkey");
  });

  afterEach(async () => {
    await stub.close();
    for (const k of envKeys) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
  });

  async function approverToken(): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const token = mintAccessTokenJwt({
      sub: "user-hosted-passkey",
      iat: now,
      auth_time: now,
      aud: "authenticated",
    });
    stub.users.set(token, {
      id: "user-hosted-passkey",
      email: "approver@example.com",
      app_metadata: { role: "Approver", org_id: "org_hosted_passkey", org_name: "Hosted" },
      user_metadata: { full_name: "Approver" },
    });
    await ensureInternalWireMember({
      orgId: "org_hosted_passkey",
      userId: "user-hosted-passkey",
      email: "approver@example.com",
    });
    return token;
  }

  it("issues a passkey challenge on the configured console host", async () => {
    const token = await approverToken();
    const { POST } = await import("./route");
    const res = await POST(
      managedRequest(token, {
        method: "POST",
        host: "localhost:3040",
        body: JSON.stringify({ action: "enroll_challenge" }),
      })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { challenge?: string; options?: { rp?: { id?: string } } };
    expect(body.challenge).toBeTruthy();
    expect(body.options?.rp?.id).toBe("localhost");
  });

  it("refuses a passkey challenge with a forged Host header", async () => {
    const token = await approverToken();
    const { POST } = await import("./route");
    const res = await POST(
      managedRequest(token, {
        method: "POST",
        host: "evil.example",
        body: JSON.stringify({ action: "enroll_challenge" }),
      })
    );
    expect(res.status).toBe(403);
  });
});
