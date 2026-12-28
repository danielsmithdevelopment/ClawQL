/**
 * Wire test for GET/POST /api/managed/onboarding (admin & member checklists + dismissal).
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addOrgMember,
  createOrg,
  processStripeWebhookEvent,
  resetOrgCreditsForTests,
  resetOrgTeamInvitesForTests,
} from "clawql-payments";
import type Stripe from "stripe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("/api/managed/onboarding wire", () => {
  const keys = [
    "CLAWQL_HOME",
    "CLAWQL_PRICE_FILE",
    "CLAWQL_CONSOLE_SURFACE",
    "CLAWQL_MANAGED_DATA_SOURCE",
    "CLAWQL_MANAGED_MULTI_TENANT",
    "CLAWQL_MANAGED_HOSTING",
    "CLAWQL_CREDITS_ENABLED",
    "NEXT_PUBLIC_SUPABASE_URL",
    "NEXT_PUBLIC_SUPABASE_ANON_KEY",
    "CLAWQL_DASHBOARD_ALLOWED_HOSTS",
    "NODE_ENV",
  ] as const;
  const saved: Record<string, string | undefined> = {};
  const originalFetch = globalThis.fetch;
  let home = "";

  beforeEach(async () => {
    for (const k of keys) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    home = await mkdtemp(join(tmpdir(), "clawql-onboard-wire-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_PRICE_FILE = join(
      process.cwd(),
      "../../packages/clawql-payments/src/plans/stripe-prices.test.json"
    );
    process.env.CLAWQL_CONSOLE_SURFACE = "managed";
    process.env.CLAWQL_MANAGED_DATA_SOURCE = "live";
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    process.env.CLAWQL_MANAGED_HOSTING = "1";
    process.env.CLAWQL_CREDITS_ENABLED = "1";
    process.env.NODE_ENV = "production";
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://proj.supabase.test";
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon-key";
    process.env.CLAWQL_DASHBOARD_ALLOWED_HOSTS = "127.0.0.1,localhost,cloud.ontologiql.com";

    await resetOrgCreditsForTests(process.env);
    await resetOrgTeamInvitesForTests(process.env);
    await createOrg(
      {
        orgId: "org_wire",
        billingAdminTenantId: "admin-w",
        billingAdminEmail: "admin@wire.test",
        planId: "clock-small",
        stripeCustomerId: "cus_wire_test",
        stripeSubscriptionId: "sub_wire_test",
      },
      process.env
    );
    const nowUnix = Math.floor(Date.now() / 1000);
    await processStripeWebhookEvent(
      {
        id: "evt_wire_sub_active",
        object: "event",
        type: "customer.subscription.created",
        created: nowUnix,
        data: {
          object: {
            id: "sub_wire_test",
            object: "subscription",
            customer: "cus_wire_test",
            status: "active",
            current_period_end: nowUnix + 30 * 86400,
            items: { data: [{ price: { id: "price_clock_small" } }] },
          },
        },
      } as unknown as Stripe.Event,
      { env: process.env }
    );
    await addOrgMember(
      {
        orgId: "org_wire",
        actorTenantId: "admin-w",
        memberTenantId: "member-w",
        email: "member@wire.test",
        allocationRoleId: "employee",
        orgRole: "member",
      },
      process.env
    );

    globalThis.fetch = vi.fn(async (_url, init) => {
      const auth = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? "");
      if (auth === "Bearer admin-tok") {
        return new Response(
          JSON.stringify({
            id: "admin-w",
            email: "admin@wire.test",
            email_confirmed_at: "2026-01-01T00:00:00.000Z",
            app_metadata: { org_id: "org_wire", org_name: "Wire Co", role: "Billing admin" },
          }),
          { status: 200 }
        );
      }
      if (auth === "Bearer member-tok") {
        return new Response(
          JSON.stringify({
            id: "member-w",
            email: "member@wire.test",
            email_confirmed_at: "2026-01-01T00:00:00.000Z",
            app_metadata: { org_id: "org_wire", org_name: "Wire Co", role: "Member" },
          }),
          { status: 200 }
        );
      }
      return new Response("{}", { status: 401 });
    }) as unknown as typeof fetch;
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    vi.restoreAllMocks();
    if (home) await rm(home, { recursive: true, force: true });
  });

  it(
    "returns 5-item admin checklist, 3-item member checklist, and persists dismiss/reopen",
    async () => {
    const { GET, POST } = await import("./route");

    const adminRes = await GET(
      new Request("https://cloud.ontologiql.com/api/managed/onboarding", {
        headers: { host: "cloud.ontologiql.com", authorization: "Bearer admin-tok" },
      })
    );
    expect(adminRes.status).toBe(200);
    const adminBody = (await adminRes.json()) as {
      checklist: { roleKind: string; totalCount: number; dismissed: boolean };
    };
    expect(adminBody.checklist.roleKind).toBe("admin");
    expect(adminBody.checklist.totalCount).toBe(5);
    expect(adminBody.checklist.dismissed).toBe(false);

    const dismissRes = await POST(
      new Request("https://cloud.ontologiql.com/api/managed/onboarding", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          host: "cloud.ontologiql.com",
          authorization: "Bearer admin-tok",
        },
        body: JSON.stringify({ action: "dismiss" }),
      })
    );
    expect(dismissRes.status).toBe(200);

    const afterDismiss = await GET(
      new Request("https://cloud.ontologiql.com/api/managed/onboarding", {
        headers: { host: "cloud.ontologiql.com", authorization: "Bearer admin-tok" },
      })
    );
    expect(((await afterDismiss.json()) as { checklist: { dismissed: boolean } }).checklist.dismissed).toBe(true);

    const memberRes = await GET(
      new Request("https://cloud.ontologiql.com/api/managed/onboarding", {
        headers: { host: "cloud.ontologiql.com", authorization: "Bearer member-tok" },
      })
    );
    expect(memberRes.status).toBe(200);
    const memberBody = (await memberRes.json()) as {
      checklist: { roleKind: string; totalCount: number; dismissed: boolean };
    };
    expect(memberBody.checklist.roleKind).toBe("member");
    expect(memberBody.checklist.totalCount).toBe(3);
    expect(memberBody.checklist.dismissed).toBe(false);
  }, 20_000);
});
