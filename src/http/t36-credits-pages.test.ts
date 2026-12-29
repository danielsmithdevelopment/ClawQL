/**
 * T36 areas 3 and 10 — the billing and credit pages under `/credits` on the gateway.
 *
 * The real gateway app with two companies and real issued keys. No Stripe calls. Each
 * attack names company A's real ids while signed in with company B's key.
 */
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { resetSpecCache } from "clawql-api";
import { createIssuedApiKeyStore } from "clawql-auth";
import { appendCreditEntry, createOrg, getCreditAccount } from "clawql-payments";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { resetClawqlApiForTests } from "../composition/clawql-api-adapters.js";
import { resetClawqlGatewayAuthForTests } from "../composition/gateway-auth.js";
import { createMcpHttpApp } from "../server-http.js";

const here = dirname(fileURLToPath(import.meta.url));
const PRICES = join(here, "../../packages/clawql-payments/src/plans/stripe-prices.test.json");
const SPEC = join(here, "../test-utils/fixtures/minimal-petstore.json");

const ENV: Record<string, string | undefined> = {
  NODE_ENV: "production",
  CLAWQL_AUTH_MODE: "apiKey",
  CLAWQL_API_KEY: undefined,
  CLAWQL_MANAGED_MULTI_TENANT: "1",
  CLAWQL_HOSTED_BILLING: "1",
  CLAWQL_CREDITS_ENABLED: "1",
  CLAWQL_PAYMENTS_AUDIT_STORE: "memory",
  CLAWQL_RATE_LIMIT_HMAC_SECRET: "t36-rate-limit-secret-0123456789abcdef",
  CLAWQL_PRICE_FILE: PRICES,
  CLAWQL_SPEC_PATH: SPEC,
  CLAWQL_HTTP_SKIP_GRAPHQL: "1",
  CLAWQL_HTTP_SKIP_PAYMENTS: undefined,
  CLAWQL_STREAMABLE_HTTP_JSON_RESPONSE: "1",
  CLAWQL_MCP_SESSION_IDLE_MS: "0",
  // A developer machine may have team sync switched on.
  CLAWQL_SYNC_AUTO: "0",
  CLAWQL_SYNC_AUTO_PULL_ON_START: "0",
  STRIPE_SECRET_KEY: undefined,
  CLAWQL_HOME: undefined,
  CLAWQL_ERASURE_TOMBSTONES_PATH: undefined,
  STRIPE_WEBHOOK_SECRET: "whsec_t36_fake_only",
};

describe("T36 — /credits pages on a hosted gateway", { timeout: 60_000 }, () => {
  const saved: Record<string, string | undefined> = {};
  let home: string;
  let base: string;
  let server: Server;
  const secrets: Record<string, string> = {};

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "t36-money-gw-"));
    for (const [k, v] of Object.entries(ENV)) {
      saved[k] = process.env[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    process.env.CLAWQL_HOME = join(home, "state");
    process.env.CLAWQL_ERASURE_TOMBSTONES_PATH = join(home, "tombs", "t.json");
    resetSpecCache();
    resetClawqlApiForTests();
    resetClawqlGatewayAuthForTests();
    for (const o of ["org-a", "org-b"]) {
      await createOrg({
        orgId: o,
        displayName: `Company ${o}`,
        billingAdminTenantId: `usr_admin_${o}`,
        billingAdminEmail: `boss@${o}.test`,
        planId: "internal",
        stripeCustomerId: `cus_${o}`,
      });
      const dir = join(process.env.CLAWQL_HOME!, "orgs", o, "Auth");
      await mkdir(dir, { recursive: true });
      const issued = await Effect.runPromise(
        createIssuedApiKeyStore({ path: join(dir, "api-keys.json") }).issue({
          subjectId: `usr_member_${o}`,
          orgId: o,
          role: "operator",
          scope: ["execute", "search", "memory"],
        })
      );
      secrets[o] = issued.secret;
    }
    const app = await createMcpHttpApp({
      host: "127.0.0.1",
      skipSpecPreload: true,
      skipGraphqlAttach: true,
      skipMcpOAuth: true,
    });
    server = createServer(app);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetClawqlApiForTests();
    resetClawqlGatewayAuthForTests();
    await rm(home, { recursive: true, force: true });
  });

  const as = (o: string) => ({ authorization: `Bearer ${secrets[o]}` });
  const post = (path: string, o: string, body: Record<string, string>) =>
    fetch(base + path, {
      method: "POST",
      redirect: "manual",
      headers: { ...as(o), "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const health = async (secret: string) =>
    (await fetch(`${base}/health`, { headers: { authorization: `Bearer ${secret}` } })).status;
  const balance = async (tenantId: string) =>
    (await getCreditAccount(tenantId, process.env)).balanceCents;

  const ISSUE = { orgId: "org-a", actorTenantId: "usr_admin_org-a" };

  it("control: both keys work, and an unknown key does not", async () => {
    expect(await health(secrets["org-a"]!)).toBe(200);
    expect(await health(secrets["org-b"]!)).toBe(200);
    expect(await health("cqk_nope")).toBe(401);
  });

  it("company B cannot read company A's billing page", async () => {
    for (const query of ["orgId=org-a", "orgId=org-a&tenant=usr_admin_org-a"]) {
      const res = await fetch(`${base}/credits/org?${query}`, { headers: as("org-b") });
      const page = await res.text();
      expect([query, res.status]).toEqual([query, 404]);
      expect(page).not.toContain("Company org-a");
      expect(page).not.toContain("usr_admin_org-a");
    }
  });

  it("no customer key can make or replace an API key through the billing page", async () => {
    const own = { orgId: "org-b", actorTenantId: "usr_admin_org-b" };
    for (const path of ["/credits/org/keys/issue", "/credits/org/keys/rotate"]) {
      for (const body of [ISSUE, own]) {
        const res = await post(path, "org-b", { ...body, keyId: "cqk_any" });
        expect([path, body.orgId, res.status]).toEqual([path, body.orgId, 404]);
        expect(res.headers.get("location")).toBeNull();
      }
    }
    expect(await health(secrets["org-a"]!)).toBe(200);
  });

  it("company B cannot open company A's Stripe billing portal", async () => {
    expect((await post("/credits/org/portal", "org-b", ISSUE)).status).toBe(404);
  });

  it("company B cannot spend company A's credits", async () => {
    await appendCreditEntry(
      {
        tenantId: "usr_admin_org-a",
        deltaCents: 5_000,
        kind: "topup_settled",
        grantSource: "topup",
      },
      process.env
    );
    expect(await balance("usr_admin_org-a")).toBe(5_000);
    const staged = await post("/credits/pay/stage", "org-b", {
      from: "usr_admin_org-a",
      to: "usr_admin_org-b",
      amount: "40",
    });
    const page = await staged.text();
    const actionId = /action_id["= ]+(?:value=")?([A-Za-z0-9_-]{6,})/.exec(page)?.[1] ?? "";
    const code = /name="code"[^>]*value="([^"]+)"/.exec(page)?.[1] ?? "";
    if (actionId && code) {
      await post("/credits/transfer/confirm", "org-b", { action_id: actionId, code });
    }
    expect({ status: staged.status, left: await balance("usr_admin_org-a") }).toEqual({
      status: 404,
      left: 5_000,
    });
  });

  it("company B cannot read company A's balance or activity", async () => {
    for (const path of ["/credits", "/credits/ui", "/credits/activity", "/credits/topup"]) {
      const res = await fetch(`${base}${path}?tenant=usr_admin_org-a`, { headers: as("org-b") });
      expect([path, res.status]).toEqual([path, 404]);
    }
  });
});
