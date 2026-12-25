import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  applyManagedEnv,
  ensureInternalWireMember,
  makeClawqlHome,
  mintAccessTokenJwt,
  provisionInternalWireOrg,
  startSupabaseStub,
  type SupabaseStub,
} from "@/test-utils/d6b-wire-harness";

const ORG = "org_agent_chat_runner_refusal";

describe("removed add runner host action", () => {
  let stub: SupabaseStub;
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
    const home = await makeClawqlHome("clawql-runner-refusal-");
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

  it("returns 400 unsupported_action for add_runner_host", async () => {
    const token = mintAccessTokenJwt({
      sub: "user-admin",
      auth_time: Math.floor(Date.now() / 1000),
    });
    stub.users.set(token, {
      id: "user-admin",
      email: "admin@example.com",
      app_metadata: { role: "Org admin", org_id: ORG, org_name: "Runner Refusal Org" },
      user_metadata: {},
    });
    await ensureInternalWireMember({
      orgId: ORG,
      userId: "user-admin",
      email: "admin@example.com",
    });
    const { POST } = await import("./route");
    const res = await POST(
      new Request("http://127.0.0.1:3040/api/managed/agent-chat", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          host: "127.0.0.1:3040",
        },
        body: JSON.stringify({
          action: "add_runner_host",
          runnerLabel: "lab",
          runnerUrl: "http://127.0.0.1:9",
        }),
      })
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toBe("unsupported_action");
  });
});
