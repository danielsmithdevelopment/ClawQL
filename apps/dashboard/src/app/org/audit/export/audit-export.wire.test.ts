/**
 * Verifiable audit chain export (`GET /org/audit/export`, T35-5).
 * Verifies auth, billing-admin, fresh sign-in, rate-limit, zip/JSON bundle,
 * standalone verifier script, and audit event recording.
 */
import { Effect } from "effect";
import { unzipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { appendManagedAuditChainEntryEffect, loadManagedAuditChainRecordsEffect } from "@/lib/managed/live/audit-chain";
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

const ORG = "org_wire_audit_export";

describe("GET /org/audit/export wire", () => {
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
    "CLAWQL_CONSOLE_RATE_LIMIT_AUDIT_EXPORT_PER_MIN",
    "CLAWQL_CONSOLE_RATE_LIMIT_AUDIT_EXPORT_IP_PER_MIN",
  ] as const;

  beforeEach(async () => {
    for (const k of envKeys) prevEnv[k] = process.env[k];
    stub = await startSupabaseStub();
    home = await makeClawqlHome();
    applyManagedEnv({ home, stub });
    process.env.CLAWQL_MANAGED_ORG_ID = ORG;
    delete process.env.CLAWQL_E2E_HARNESS;
    await provisionInternalWireOrg(ORG);
    // Tight budgets so 429 is easy to hit in this suite.
    process.env.CLAWQL_CONSOLE_RATE_LIMIT_AUDIT_EXPORT_PER_MIN = "2";
    process.env.CLAWQL_CONSOLE_RATE_LIMIT_AUDIT_EXPORT_IP_PER_MIN = "2";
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
    input: { userId?: string; role?: string; orgId?: string; orgRole?: "billing_admin" | "member" | "org_admin" } = {},
  ): Promise<void> {
    const userId = input.userId ?? "user-audit-admin";
    const orgId = input.orgId ?? ORG;
    const role = input.role ?? "Billing admin";
    stub.users.set(token, {
      id: userId,
      email: "admin@example.com",
      app_metadata: {
        role,
        org_id: orgId,
        org_name: "Audit Export Wire Org",
      },
      user_metadata: {},
    });
    await ensureInternalWireMember({
      orgId,
      userId,
      email: "admin@example.com",
      orgRole: input.orgRole ?? (role === "Member" ? "member" : "billing_admin"),
    });
  }

  it("refuses unauthenticated requests", async () => {
    const { GET } = await import("./route");
    const res = await GET(
      new Request("http://127.0.0.1:3040/org/audit/export", {
        headers: { host: "127.0.0.1:3040" },
      }),
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("refuses non-admin members", async () => {
    const token = mintAccessTokenJwt({
      sub: "user-member",
      auth_time: Math.floor(Date.now() / 1000),
    });
    await registerUser(token, { userId: "user-member", role: "Member" });
    const { GET } = await import("./route");
    const res = await GET(
      managedRequest(token, {
        method: "GET",
        headers: { "x-forwarded-for": "198.51.100.10" },
      }),
    );
    expect(res.status).toBe(403);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("refuses stale sign-in (> 5 minutes) with 401 reauthentication_required", async () => {
    const token = mintAccessTokenJwt({
      sub: "user-audit-stale",
      auth_time: Math.floor(Date.now() / 1000) - 600,
    });
    await registerUser(token, { userId: "user-audit-stale", role: "Billing admin" });
    const { GET } = await import("./route");
    const res = await GET(
      managedRequest(token, {
        method: "GET",
        url: "http://127.0.0.1:3040/org/audit/export",
        headers: { "x-forwarded-for": "198.51.100.15" },
      }),
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe("reauthentication_required");
  });

  it("returns 200 application/zip verifiable audit export bundle and records org.audit_export event", async () => {
    const token = mintAccessTokenJwt({
      sub: "user-audit-admin",
      auth_time: Math.floor(Date.now() / 1000),
    });
    await registerUser(token, { role: "Billing admin" });
    await Effect.runPromise(
      appendManagedAuditChainEntryEffect({
        entry: {
          id: "aud_wire_1",
          orgId: ORG,
          time: "12:00:00",
          actor: "admin@example.com",
          action: "settings.update",
          outcome: "Updated org settings",
          tone: "ok",
        },
      })
    );

    const { GET } = await import("./route");
    const res = await GET(
      managedRequest(token, {
        method: "GET",
        url: "http://127.0.0.1:3040/org/audit/export",
        headers: { "x-forwarded-for": "198.51.100.20" },
      }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-type")).toBe("application/zip");
    expect(res.headers.get("content-disposition")).toMatch(
      /^attachment; filename="clawql-audit-export-org_wire_audit_export-\d{4}-\d{2}-\d{2}\.zip"$/
    );

    const buf = new Uint8Array(await res.arrayBuffer());
    const files = unzipSync(buf);
    expect(files["manifest.json"]).toBeTruthy();
    expect(files["entries-decrypted.json"]).toBeTruthy();
    expect(files["audit-chain.raw.jsonl"]).toBeTruthy();
    expect(files["verify-audit-chain.mjs"]).toBeTruthy();

    const manifest = JSON.parse(Buffer.from(files["manifest.json"]!).toString("utf8")) as {
      chainVerification: { ok: boolean };
      entryCount: number;
    };
    expect(manifest.chainVerification.ok).toBe(true);
    expect(manifest.entryCount).toBeGreaterThanOrEqual(1);

    const records = await Effect.runPromise(loadManagedAuditChainRecordsEffect({ orgId: ORG }));
    expect(records.some((r) => r.action === "org.audit_export")).toBe(true);
  });

  it("rate-limits repeated export requests", async () => {
    const token = mintAccessTokenJwt({
      sub: "user-audit-rate",
      auth_time: Math.floor(Date.now() / 1000),
    });
    await registerUser(token, { userId: "user-audit-rate", role: "Billing admin" });
    const { GET } = await import("./route");
    const statuses: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      const res = await GET(
        managedRequest(token, {
          method: "GET",
          url: "http://127.0.0.1:3040/org/audit/export",
          headers: { "x-forwarded-for": "198.51.100.30" },
        }),
      );
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 2).every((s) => s === 200)).toBe(true);
    expect(statuses.some((s) => s === 429)).toBe(true);
  });
});
