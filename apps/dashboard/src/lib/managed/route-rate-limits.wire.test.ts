/**
 * SEC-05 — each sensitive route answers 429 after its limit, with a wait time, and
 * one person's requests do not use up another person's limit.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { waitForOrgExportJobForTests } from "@/lib/managed/live/org-export";
import { resetManagedRateLimitBucketsForTests } from "@/lib/managed/rate-limit";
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

const ORG = "org_wire_route_limits";
const LIMIT = 3;

type Handler = (req: Request) => Promise<Response>;

const ROUTES: readonly {
  readonly name: string;
  readonly limitName: string;
  readonly body: Record<string, unknown>;
  readonly load: () => Promise<Handler>;
}[] = [
  {
    name: "org export",
    limitName: "ORG_EXPORT",
    body: { action: "start" },
    load: async () => (await import("@/app/org/export/route")).POST as Handler,
  },
  {
    name: "org delete",
    limitName: "ORG_DELETE",
    body: {},
    load: async () => (await import("@/app/org/delete/route")).POST as Handler,
  },
  {
    name: "API keys",
    limitName: "API_KEYS",
    body: { name: "limited" },
    load: async () => (await import("@/app/api/managed/keys/route")).POST as Handler,
  },
  {
    name: "team",
    limitName: "TEAM_INVITE",
    body: { action: "invite", email: "not-an-email" },
    load: async () => (await import("@/app/api/managed/team/route")).POST as Handler,
  },
  {
    name: "review",
    limitName: "REVIEW_PASSKEY",
    body: { id: "pex_missing", kind: "change", decision: "decline" },
    load: async () => (await import("@/app/api/managed/review/route")).POST as Handler,
  },
  {
    name: "passkeys",
    limitName: "SECURITY_KEYS",
    body: { action: "unknown" },
    load: async () => (await import("@/app/api/managed/security-keys/route")).POST as Handler,
  },
];

describe("rate limits on sensitive routes", () => {
  const savedEnv = { ...process.env };
  let stub: SupabaseStub;

  beforeEach(async () => {
    stub = await startSupabaseStub();
    applyManagedEnv({
      home: await makeClawqlHome("clawql-route-limits-"),
      stub,
      extra: { CLAWQL_MANAGED_ORG_ID: ORG, CLAWQL_MANAGED_MULTI_TENANT: "1" },
    });
    for (const route of ROUTES) {
      process.env[`CLAWQL_CONSOLE_RATE_LIMIT_${route.limitName}_PER_MIN`] = String(LIMIT);
    }
    resetManagedRateLimitBucketsForTests();
    await provisionInternalWireOrg(ORG);
  });

  afterEach(async () => {
    await stub.close();
    resetManagedRateLimitBucketsForTests();
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) delete process.env[key];
    }
    Object.assign(process.env, savedEnv);
  });

  async function admin(userId: string): Promise<string> {
    const token = mintAccessTokenJwt({ sub: userId, auth_time: Math.floor(Date.now() / 1000) });
    const email = `${userId}@example.test`;
    stub.users.set(token, {
      id: userId,
      email,
      app_metadata: { role: "Billing admin", org_id: ORG, org_name: "Limits" },
    });
    await ensureInternalWireMember({ orgId: ORG, userId, email, orgRole: "billing_admin" });
    return token;
  }

  it.each(ROUTES)("$name: 429 after the limit, and only for that person", async (route) => {
    const handler = await route.load();
    const ana = await admin("user-limit-ana");
    const bea = await admin("user-limit-bea");
    const exportIds: string[] = [];
    const call = async (token: string) => {
      const response = await handler(
        managedRequest(token, { method: "POST", body: JSON.stringify(route.body) })
      );
      if (route.name === "org export" && response.status === 202) {
        const body = (await response.clone().json()) as { exportId?: string };
        if (body.exportId) exportIds.push(body.exportId);
      }
      return response;
    };

    for (let i = 0; i < LIMIT; i += 1) {
      expect((await call(ana)).status, `request ${i + 1}`).not.toBe(429);
    }
    const limited = await call(ana);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await call(bea)).status).not.toBe(429);
    // Background export writes the job record after the response. Wait while this
    // test's home and state database URL are still set, or those writes land on disk.
    for (const exportId of exportIds) {
      await waitForOrgExportJobForTests(exportId);
    }
  });
});
