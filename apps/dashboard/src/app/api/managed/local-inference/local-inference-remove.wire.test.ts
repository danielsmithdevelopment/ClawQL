import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  EMPTY_LOCAL_INFERENCE,
  loadLocalInferenceEffect,
  saveLocalInferenceEffect,
} from "@/lib/managed/live/local-inference-store";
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

const ORG = "org_wire_local_inf_remove";

describe("POST /api/managed/local-inference remove", () => {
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
    "CLAWQL_MANAGED_MULTI_TENANT",
    "CLAWQL_MANAGED_ORG_ID",
    "NODE_ENV",
    "CLAWQL_E2E_HARNESS",
    "CLAWQL_MANAGED_AUTH_MOCK",
  ] as const;

  beforeEach(async () => {
    for (const k of envKeys) prevEnv[k] = process.env[k];
    stub = await startSupabaseStub();
    home = await makeClawqlHome("clawql-local-inf-remove-wire-");
    applyManagedEnv({ home, stub });
    process.env.CLAWQL_MANAGED_ORG_ID = ORG;
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    await provisionInternalWireOrg(ORG);
  });

  afterEach(async () => {
    await stub.close();
    for (const k of envKeys) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
  });

  async function registerUser(
    token: string,
    input: { userId?: string; role?: string; orgId?: string } = {}
  ): Promise<void> {
    const userId = input.userId ?? "user-local-inf";
    const orgId = input.orgId ?? ORG;
    stub.users.set(token, {
      id: userId,
      email: "admin@example.com",
      app_metadata: {
        role: input.role ?? "Org admin",
        org_id: orgId,
        org_name: "Local Inference Remove Org",
      },
      user_metadata: {},
    });
    await ensureInternalWireMember({
      orgId,
      userId,
      email: "admin@example.com",
      orgRole: input.role === "Member" ? "member" : "billing_admin",
    });
  }

  async function seedEndpoint(): Promise<void> {
    await Effect.runPromise(
      saveLocalInferenceEffect({
        orgId: ORG,
        env: process.env,
        next: {
          ...EMPTY_LOCAL_INFERENCE,
          httpsUrl: "https://gpu-box.tailnet.ts.net",
          nodeName: "gpu-box",
          registeredAt: new Date().toISOString(),
          pairingIssued: [
            {
              intentId: "intent-open",
              qrJti: "qr-open",
              linkJti: null,
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
              usedAt: null,
            },
          ],
        },
      })
    );
  }

  it("refuses a member", async () => {
    await seedEndpoint();
    const token = mintAccessTokenJwt({
      sub: "user-member",
      auth_time: Math.floor(Date.now() / 1000),
    });
    await registerUser(token, { userId: "user-member", role: "Member" });
    const { POST } = await import("./route");
    const res = await POST(
      managedRequest(token, {
        method: "POST",
        body: JSON.stringify({ action: "remove" }),
      })
    );
    expect(res.status).toBe(403);
    const stored = await Effect.runPromise(
      loadLocalInferenceEffect({ orgId: ORG, env: process.env })
    );
    expect(stored.httpsUrl).toBe("https://gpu-box.tailnet.ts.net");
    expect(stored.pairingIssued).toHaveLength(1);
  });

  it("lets an admin clear the address and pairings", async () => {
    await seedEndpoint();
    const token = mintAccessTokenJwt({
      sub: "user-admin",
      auth_time: Math.floor(Date.now() / 1000),
    });
    await registerUser(token, { userId: "user-admin", role: "Org admin" });
    const { POST } = await import("./route");
    const res = await POST(
      managedRequest(token, {
        method: "POST",
        body: JSON.stringify({ action: "remove" }),
      })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { httpsUrl?: string | null; pairingIssued?: unknown[] };
    expect(body.httpsUrl).toBeNull();
    expect(body.pairingIssued).toEqual([]);
    const stored = await Effect.runPromise(
      loadLocalInferenceEffect({ orgId: ORG, env: process.env })
    );
    expect(stored.httpsUrl).toBeNull();
    expect(stored.pairingIssued).toEqual([]);
  });
});
