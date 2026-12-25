/**
 * Hosted passkey path: enrollment on the configured console host stores a
 * credential that later works, and a forged Host is refused.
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
import { createSoftAuthenticator } from "@/test-utils/soft-webauthn";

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

  it("enrolls a passkey on the configured console host and the stored credential works", async () => {
    const token = await approverToken();
    const { GET, POST } = await import("./route");
    const challengeRes = await POST(
      managedRequest(token, {
        method: "POST",
        host: "localhost:3040",
        body: JSON.stringify({ action: "enroll_challenge" }),
      })
    );
    expect(challengeRes.status).toBe(200);
    const challenged = (await challengeRes.json()) as {
      challenge?: string;
      options?: { rp?: { id?: string } };
    };
    expect(challenged.challenge).toBeTruthy();
    expect(challenged.options?.rp?.id).toBe("localhost");

    const soft = createSoftAuthenticator();
    const registration = soft.createRegistration({
      challenge: challenged.challenge!,
      rpId: "localhost",
      origin: "http://localhost:3040",
    });
    const verifyRes = await POST(
      managedRequest(token, {
        method: "POST",
        host: "localhost:3040",
        body: JSON.stringify({
          action: "enroll_verify",
          response: registration,
          label: "hosted-key",
        }),
      })
    );
    expect(verifyRes.status).toBe(200);
    const verified = (await verifyRes.json()) as { ok?: boolean; key?: { id?: string } };
    expect(verified.ok).toBe(true);
    expect(verified.key?.id).toBe(soft.credentialId);

    const listed = await GET(
      managedRequest(token, {
        method: "GET",
        host: "localhost:3040",
      })
    );
    expect(listed.status).toBe(200);
    const keys = (await listed.json()) as { keys?: { id?: string; label?: string }[] };
    expect(
      keys.keys?.some((key) => key.id === soft.credentialId && key.label === "hosted-key")
    ).toBe(true);

    const gate = await POST(
      managedRequest(token, {
        method: "POST",
        host: "localhost:3040",
        body: JSON.stringify({ action: "enroll_gate_challenge" }),
      })
    );
    expect(gate.status).toBe(200);
    const gateBody = (await gate.json()) as {
      challenge?: string;
      options?: { rpId?: string; allowCredentials?: { id?: string }[] };
    };
    expect(gateBody.challenge).toBeTruthy();
    expect(gateBody.options?.allowCredentials?.some((cred) => cred.id === soft.credentialId)).toBe(
      true
    );

    const assertion = soft.signAssertion({
      challenge: gateBody.challenge!,
      rpId: "localhost",
      origin: "http://localhost:3040",
      counter: 1,
    });
    const secondChallenge = await POST(
      managedRequest(token, {
        method: "POST",
        host: "localhost:3040",
        body: JSON.stringify({
          action: "enroll_challenge",
          gateResponse: assertion,
        }),
      })
    );
    expect(secondChallenge.status).toBe(200);
    const secondBody = (await secondChallenge.json()) as { challenge?: string; firstKey?: boolean };
    expect(secondBody.challenge).toBeTruthy();
    expect(secondBody.firstKey).toBe(false);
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
