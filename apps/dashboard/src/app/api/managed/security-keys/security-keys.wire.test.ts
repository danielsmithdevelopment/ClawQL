/**
 * D6b Part B — DB6 / DB7 first-passkey enroll (CC2 auth_time).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  applyManagedEnv,
  makeClawqlHome,
  managedRequest,
  mintAccessTokenJwt,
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
  });

  afterEach(async () => {
    await stub.close();
    for (const k of envKeys) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
  });

  function registerApprover(token: string): void {
    stub.users.set(token, {
      id: "user-enroll",
      email: "approver@example.com",
      app_metadata: { role: "Approver", org_id: "org_wire_a", org_name: "A" },
      user_metadata: { full_name: "Approver" },
    });
  }

  it("DB6) first enroll with only fresh iat (no auth_time) → 403 recent_sign_in_required", async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = mintAccessTokenJwt({ sub: "user-enroll", iat: now, aud: "authenticated" });
    registerApprover(token);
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
    registerApprover(token);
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
});
