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

const ORG = "org_wire_local_inf_admin";

describe("POST /api/managed/local-inference admin-only setup", () => {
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
    home = await makeClawqlHome("clawql-local-inf-admin-wire-");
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
      email: `${userId}@example.com`,
      app_metadata: {
        role: input.role ?? "Org admin",
        org_id: orgId,
        org_name: "Local Inference Admin Org",
      },
      user_metadata: {},
    });
    await ensureInternalWireMember({
      orgId,
      userId,
      email: `${userId}@example.com`,
    });
  }

  async function seedDetect(): Promise<void> {
    await Effect.runPromise(
      saveLocalInferenceEffect({
        orgId: ORG,
        env: process.env,
        next: {
          ...EMPTY_LOCAL_INFERENCE,
          detect: {
            source: "browser-reported",
            at: new Date().toISOString(),
            memoryBytes: 16 * 1024 * 1024 * 1024,
            cpuCount: 8,
            platform: "linux",
            gpuModel: null,
            webgpu: null,
          },
        },
      })
    );
  }

  it("returns 403 when a member tries to install", async () => {
    await seedDetect();
    const token = mintAccessTokenJwt({
      sub: "user-member",
      auth_time: Math.floor(Date.now() / 1000),
    });
    await registerUser(token, { userId: "user-member", role: "Member" });
    const { POST } = await import("./route");
    const res = await POST(
      managedRequest(token, {
        method: "POST",
        body: JSON.stringify({ action: "install", consoleOrigin: "https://cloud.example.test" }),
      })
    );
    expect(res.status).toBe(403);
    const stored = await Effect.runPromise(
      loadLocalInferenceEffect({ orgId: ORG, env: process.env })
    );
    expect(stored.installCommand).toBeNull();
  });

  it("returns 403 when a member tries mesh setup or register", async () => {
    const token = mintAccessTokenJwt({
      sub: "user-member-mesh",
      auth_time: Math.floor(Date.now() / 1000),
    });
    await registerUser(token, { userId: "user-member-mesh", role: "Member" });
    const { POST } = await import("./route");
    const mesh = await POST(
      managedRequest(token, {
        method: "POST",
        body: JSON.stringify({
          action: "mesh",
          authKey: "tskey-auth-k-member-should-not-use",
          controlPlane: "tailscale",
          certTier: "own-domain",
        }),
      })
    );
    expect(mesh.status).toBe(403);
    const register = await POST(
      managedRequest(token, {
        method: "POST",
        body: JSON.stringify({
          action: "register",
          httpsUrl: "https://gpu-box.tailnet.ts.net",
        }),
      })
    );
    expect(register.status).toBe(403);
    const stored = await Effect.runPromise(
      loadLocalInferenceEffect({ orgId: ORG, env: process.env })
    );
    expect(stored.meshControlPlane).toBeNull();
    expect(stored.httpsUrl).toBeNull();
  });

  it("lets a member still read state and verify", async () => {
    const token = mintAccessTokenJwt({
      sub: "user-member-read",
      auth_time: Math.floor(Date.now() / 1000),
    });
    await registerUser(token, { userId: "user-member-read", role: "Member" });
    const { GET, POST } = await import("./route");
    const read = await GET(managedRequest(token, { method: "GET" }));
    expect(read.status).toBe(200);
    const verify = await POST(
      managedRequest(token, {
        method: "POST",
        body: JSON.stringify({
          action: "verify",
          healthOk: false,
          healthStatus: null,
          completionOk: false,
          completionChars: 0,
          completionTimedOut: false,
          browserError: "not registered",
          mixedContent: false,
          corsBlocked: false,
          endpointIsHttp: false,
          pageIsHttps: true,
          reporter: "desktop",
          tlsOrDnsFailed: false,
        }),
      })
    );
    expect(verify.status).not.toBe(403);
  });
});
