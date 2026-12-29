// @ts-expect-error The Worker's types have no Node built-ins. Tests run in Node.
import { createHash, createHmac } from "node:crypto";
// @ts-expect-error Same reason.
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { safeReason } from "./cpc-provision-forward.js";
import type { GatewayEnv } from "./env.js";
import worker from "./index.js";
import { DELIVERY_LEASE_MS } from "./stripe-deliveries.js";

const WEBHOOK_SECRET = "whsec_test_only";
const NODE_URL = "https://node.example/payments/provision-org-from-checkout";
const KEY_PATTERN = /\b(cq|cqk|whsec|sk)_[a-z0-9]{6,}/i;

/** Just enough of D1 for the Worker, on real SQLite. */
const sqlite = new DatabaseSync(":memory:");
const db = {
  prepare(sql: string) {
    const statement = sqlite.prepare(sql);
    const bound = (args: unknown[]) => ({
      bind: (...next: unknown[]) => bound(next),
      run: async () => statement.run(...(args as [])),
      first: async () => statement.get(...(args as [])) ?? null,
      all: async () => ({ results: statement.all(...(args as [])) }),
    });
    return bound([]);
  },
} as unknown as D1Database;

const env: GatewayEnv = {
  CLAWQL_TENANTS: db,
  STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
  CLAWQL_CPC_PROVISION_URL: NODE_URL,
  CLAWQL_CPC_PROVISION_TOKEN: "node-token-test-only",
};

/** Behaves like Node: one organization per checkout, and an id can be created only once. */
class FakeNode {
  orgs = new Map<string, string>();
  keysIssued = 0;
  calls = 0;
  mode: "ok" | "down" | "slow" | "not_an_org" = "ok";
  delayMs = 0;

  fetch = async (_url: unknown, init?: RequestInit): Promise<Response> => {
    this.calls += 1;
    if (this.mode === "down") {
      return Response.json({ error: "database down, key cqk_abcdef123456" }, { status: 500 });
    }
    if (this.mode === "not_an_org") {
      return Response.json({ error: "missing metadata", provisioned: false }, { status: 422 });
    }
    const done = this.provision(init);
    if (this.mode !== "slow") return done;
    // The caller gives up, but Node carries on.
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    });
  };

  private async provision(init?: RequestInit): Promise<Response> {
    const { session } = JSON.parse(String(init?.body));
    const prior = [...this.orgs].find(([, checkout]) => checkout === session.id);
    await new Promise((done) => setTimeout(done, this.delayMs));
    if (prior) return Response.json({ orgId: prior[0], idempotentReplay: true }, { status: 201 });
    const orgId = session.metadata.clawql_org_id ?? `org_random_${this.calls}`;
    if (this.orgs.has(orgId)) {
      return Response.json({ error: `Org already exists: ${orgId}` }, { status: 500 });
    }
    this.orgs.set(orgId, session.id);
    this.keysIssued += 1;
    return Response.json({ orgId, apiKey: "cqk_abcdef1234567890" }, { status: 201 });
  }
}

function checkout(id: string, over: Record<string, unknown> = {}) {
  return {
    id,
    type: "checkout.session.completed",
    data: {
      object: {
        id: "cs_test_1",
        customer: "cus_test_1",
        mode: "subscription",
        payment_status: "paid",
        metadata: { clawql_provision_org: "1", clawql_org_name: "Harbor Lane" },
        ...over,
      },
    },
  };
}

let node: FakeNode;
let logged: string[];
let replies: string[];

async function deliver(event: unknown, withEnv = env) {
  const body = JSON.stringify(event);
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac("sha256", WEBHOOK_SECRET).update(`${t}.${body}`).digest("hex");
  const res = await worker.fetch(
    new Request("https://edge.example/webhooks/stripe", {
      method: "POST",
      headers: { "Stripe-Signature": `t=${t},v1=${v1}` },
      body,
    }),
    withEnv
  );
  const text = await res.text();
  replies.push(text + JSON.stringify([...res.headers]));
  return { status: res.status, body: JSON.parse(text) };
}

const rows = (sql: string) => sqlite.prepare(sql).all() as Record<string, unknown>[];

beforeEach(() => {
  node = new FakeNode();
  logged = [];
  replies = [];
  vi.stubGlobal("fetch", node.fetch);
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args) => void logged.push(args.join(" ")));
  }
});

afterEach(() => {
  const stored = JSON.stringify([
    rows("SELECT * FROM tenants"),
    rows("SELECT * FROM audit_log"),
    rows("SELECT * FROM stripe_deliveries"),
  ]);
  for (const text of [...replies, ...logged, stored]) expect(text).not.toMatch(KEY_PATTERN);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const table of ["tenants", "audit_log", "stripe_deliveries"]) {
    sqlite.exec(`DELETE FROM ${table}`);
  }
});

describe("Stripe webhook", () => {
  it("answers an error when the organization is not made, then succeeds on the retry", async () => {
    node.mode = "down";
    const failed = await deliver(checkout("evt_1"));
    expect(failed.status).toBe(500);
    expect(failed.body).toMatchObject({ received: false, error: "organization_not_created" });

    expect(rows("SELECT status, attempts, last_error FROM stripe_deliveries")).toEqual([
      {
        status: "failed",
        attempts: 1,
        last_error: expect.stringContaining("Node answered 500: database down"),
      },
    ]);
    expect(rows("SELECT event_kind FROM audit_log")).toEqual([
      { event_kind: "STRIPE_CHECKOUT_CPC_FORWARD_FAILED" },
    ]);
    expect(logged.join()).toContain("stripe_delivery_failed");

    node.mode = "ok";
    expect((await deliver(checkout("evt_1"))).status).toBe(200);
    expect(node.orgs.size).toBe(1);
    expect(rows("SELECT status, attempts, last_error FROM stripe_deliveries")).toEqual([
      { status: "done", attempts: 2, last_error: null },
    ]);
    expect(rows("SELECT tenant_id FROM tenants")).toHaveLength(1);
  });

  it("makes one organization when Node is slow and the retry overlaps it", async () => {
    node.mode = "slow";
    node.delayMs = 120;
    const realTimeout = AbortSignal.timeout;
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => realTimeout.call(AbortSignal, 20));
    expect((await deliver(checkout("evt_1"))).status).toBe(500);
    expect(rows("SELECT last_error FROM stripe_deliveries")[0]?.last_error).toMatch(/no answer/);

    expect((await deliver(checkout("evt_1"))).status).toBe(409);
    expect(node.calls).toBe(1);

    sqlite.exec("UPDATE stripe_deliveries SET lease_until = 0");
    await deliver(checkout("evt_1"));
    expect(node.calls).toBe(2);
    await new Promise((done) => setTimeout(done, 250));

    sqlite.exec("UPDATE stripe_deliveries SET lease_until = 0");
    node.mode = "ok";
    expect((await deliver(checkout("evt_1"))).status).toBe(200);
    const id = createHash("sha256").update("stripe-checkout:cs_test_1").digest("hex").slice(0, 32);
    expect([...node.orgs.keys()]).toEqual([`org_${id}`]);
    expect(node.keysIssued).toBe(1);
  });

  it("does nothing the second time an event arrives", async () => {
    await deliver(checkout("evt_1"));
    const audits = rows("SELECT id FROM audit_log").length;
    const replay = await deliver(checkout("evt_1"));
    expect(replay).toMatchObject({ status: 200, body: { duplicate: true } });
    expect(node.calls).toBe(1);
    expect(rows("SELECT id FROM audit_log")).toHaveLength(audits);
  });

  it("applies one of two deliveries that arrive together, and has Stripe retry the other", async () => {
    node.delayMs = 30;
    const both = await Promise.all([deliver(checkout("evt_1")), deliver(checkout("evt_1"))]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(node.calls).toBe(1);
    expect((await deliver(checkout("evt_1"))).body.duplicate).toBe(true);
    expect(node.orgs.size).toBe(1);
    expect(node.keysIssued).toBe(1);
  });

  it("treats two events for one checkout as the same work", async () => {
    node.delayMs = 30;
    const both = await Promise.all([deliver(checkout("evt_1")), deliver(checkout("evt_2"))]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await deliver(checkout("evt_2"))).body.duplicate).toBe(true);
    expect(node.calls).toBe(1);
  });

  it("takes over a delivery whose Worker died", async () => {
    await deliver(checkout("evt_1"));
    sqlite.exec(`UPDATE stripe_deliveries SET status = 'processing', lease_until = 0`);
    expect((await deliver(checkout("evt_1"))).status).toBe(200);
    sqlite.exec(
      `UPDATE stripe_deliveries SET status = 'processing', lease_until = ${Date.now() + DELIVERY_LEASE_MS}`
    );
    expect((await deliver(checkout("evt_1"))).status).toBe(409);
  });

  it("does not claim success when nothing here can make the organization", async () => {
    for (const missing of ["CLAWQL_CPC_PROVISION_URL", "CLAWQL_CPC_PROVISION_TOKEN"] as const) {
      const reply = await deliver(checkout(`evt_${missing}`), { ...env, [missing]: "" });
      expect(reply.status).toBe(500);
    }
    expect(
      (await deliver(checkout("evt_no_db"), { ...env, CLAWQL_TENANTS: undefined })).status
    ).toBe(500);
  });

  it("accepts a checkout that does not ask for an organization", async () => {
    node.mode = "not_an_org";
    expect((await deliver(checkout("evt_1", { id: "cs_topup", metadata: {} }))).status).toBe(200);
    expect((await deliver(checkout("evt_2"))).status).toBe(500);
  });

  it("makes no edge token for a new customer and keeps the one an existing customer has", async () => {
    const subscription = {
      id: "evt_sub",
      type: "customer.subscription.created",
      data: { object: { id: "sub_1", customer: "cus_test_1", status: "active", items: {} } },
    };
    const reply = await deliver(subscription);
    expect(reply.body).toEqual({
      received: true,
      handled: true,
      tenantId: "stripe_cus_test_1",
      eventType: "customer.subscription.created",
      eventId: "evt_sub",
    });
    expect(rows("SELECT api_token_hash FROM tenants")).toEqual([{ api_token_hash: null }]);

    sqlite.exec("UPDATE tenants SET api_token_hash = 'existing-hash'");
    await deliver({ ...subscription, id: "evt_sub_2" });
    expect(rows("SELECT api_token_hash FROM tenants")).toEqual([
      { api_token_hash: "existing-hash" },
    ]);
  });
});

describe("safeReason", () => {
  it("removes keys and bearer tokens but keeps the message", () => {
    expect(safeReason("no row for cqk_abc123 using Bearer abc.def and sk_live_123abc")).toBe(
      "no row for cqk_[removed] using Bearer [removed] and sk_[removed]"
    );
  });
});
