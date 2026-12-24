/**
 * POST /api/managed/audit — Verify chain now (rate-limited).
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

const ORG = "org_wire_audit_verify";

describe("POST /api/managed/audit verify_chain wire", () => {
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
    "CLAWQL_MANAGED_MULTI_TENANT",
    "CLAWQL_CONSOLE_RATE_LIMIT_AUDIT_VERIFY_PER_MIN",
    "CLAWQL_CONSOLE_RATE_LIMIT_AUDIT_VERIFY_IP_PER_MIN",
  ] as const;

  beforeEach(async () => {
    for (const k of envKeys) prevEnv[k] = process.env[k];
    stub = await startSupabaseStub();
    home = await makeClawqlHome();
    applyManagedEnv({ home, stub });
    process.env.CLAWQL_MANAGED_ORG_ID = ORG;
    process.env.CLAWQL_MANAGED_DATA_SOURCE = "live";
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    delete process.env.CLAWQL_E2E_HARNESS;
    await provisionInternalWireOrg(ORG);
    process.env.CLAWQL_CONSOLE_RATE_LIMIT_AUDIT_VERIFY_PER_MIN = "2";
    process.env.CLAWQL_CONSOLE_RATE_LIMIT_AUDIT_VERIFY_IP_PER_MIN = "2";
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
    input: { userId?: string; role?: string; orgId?: string } = {},
  ): Promise<void> {
    const userId = input.userId ?? "user-audit-verify";
    const orgId = input.orgId ?? ORG;
    stub.users.set(token, {
      id: userId,
      email: "member@example.com",
      app_metadata: {
        role: input.role ?? "Member",
        org_id: orgId,
        org_name: "Audit Verify Wire Org",
      },
      user_metadata: {},
    });
    await ensureInternalWireMember({
      orgId,
      userId,
      email: "member@example.com",
    });
  }

  it("refuses unauthenticated requests", async () => {
    const { POST } = await import("./route");
    const res = await POST(
      new Request("http://127.0.0.1:3040/api/managed/audit", {
        method: "POST",
        headers: { host: "127.0.0.1:3040", "content-type": "application/json" },
        body: JSON.stringify({ action: "verify_chain" }),
      }),
    );
    expect(res.status).toBe(401);
  });

  it("rejects unknown actions", async () => {
    const token = mintAccessTokenJwt({
      sub: "user-audit-verify",
      auth_time: Math.floor(Date.now() / 1000),
    });
    await registerUser(token);
    const { POST } = await import("./route");
    const res = await POST(
      managedRequest(token, {
        method: "POST",
        body: JSON.stringify({ action: "nope" }),
      }),
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe("invalid_action");
  });

  it("runs verify_chain and returns integrity status with verifiedAt", async () => {
    const token = mintAccessTokenJwt({
      sub: "user-audit-verify",
      auth_time: Math.floor(Date.now() / 1000),
    });
    await registerUser(token);
    const { POST } = await import("./route");
    const res = await POST(
      managedRequest(token, {
        method: "POST",
        body: JSON.stringify({ action: "verify_chain" }),
      }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as {
      source?: string;
      chain?: { status?: string; verifiedAt?: string | null; entries?: number };
    };
    expect(body.source).toBe("live");
    expect(body.chain?.status).toBe("verified");
    expect(body.chain?.verifiedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(typeof body.chain?.entries).toBe("number");
  });

  it("rate-limits repeated verify_chain calls", async () => {
    const token = mintAccessTokenJwt({
      sub: "user-audit-verify-rate",
      auth_time: Math.floor(Date.now() / 1000),
    });
    await registerUser(token, { userId: "user-audit-verify-rate" });
    const { POST } = await import("./route");
    const statuses: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      const res = await POST(
        managedRequest(token, {
          method: "POST",
          body: JSON.stringify({ action: "verify_chain" }),
        }),
      );
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 2).every((s) => s === 200)).toBe(true);
    expect(statuses.some((s) => s === 429)).toBe(true);
  });
});
