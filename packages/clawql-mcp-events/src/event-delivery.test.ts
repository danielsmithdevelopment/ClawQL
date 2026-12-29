/**
 * EVT-02, EVT-03 and EVT-05: what a webhook receiver really gets. Events come from the
 * producers the gateway calls, through the process emitter, in the context of the org that
 * caused them.
 */
import { runWithMcpRequestContext } from "clawql-core";
import { Effect } from "effect";
import { Webhook } from "standardwebhooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BUILTIN_MCP_EVENT_CATALOG } from "./catalog.js";
import { handleMcpEventsJsonRpc } from "./jsonrpc.js";
import { setMcpEventsProcessEmitter } from "./process-bridge.js";
import {
  emitBudgetExhausted,
  emitDocumentProcessed,
  emitHookBlocked,
  emitNotificationSent,
  emitScheduleCompleted,
  emitSchedulePaused,
  emitStreamChanged,
} from "./producers.js";
import { generateWhsecSecretSync } from "./secret.js";
import { makeMcpEventsService, McpEventsService } from "./service.js";
import { createMemorySubscriptionStore } from "./store.js";

type Received = {
  readonly path: string;
  readonly at: number;
  readonly answered: number;
  readonly raw: string;
  readonly headers: Record<string, string>;
  readonly body: { readonly eventId: string; readonly name: string; readonly data: object };
};

/** One gateway with a receiver per org. `down` makes every receiver answer 503. */
function startGateway() {
  const received: Received[] = [];
  const state = { down: false };
  const service = makeMcpEventsService({
    store: createMemorySubscriptionStore(),
    accessCheck: () => true,
    webhookFetch: async (url, init) => {
      const raw = String(init.body);
      const body = JSON.parse(raw) as Received["body"] & { type?: string; challenge?: string };
      if (body.type === "verification") {
        return new Response(JSON.stringify({ challenge: body.challenge }));
      }
      const answered = state.down ? 503 : 200;
      received.push({
        path: new URL(url).pathname,
        at: Date.now(),
        answered,
        raw,
        headers: init.headers as Record<string, string>,
        body,
      });
      return new Response(state.down ? "down" : "ok", { status: answered });
    },
  });
  setMcpEventsProcessEmitter((event) => Effect.runPromise(service.emit(event)));

  const rpc = async (
    org: string | undefined,
    method: "events/subscribe" | "events/unsubscribe",
    name: string,
    args: Record<string, unknown>,
    secret?: string
  ) => {
    const reply = await Effect.runPromise(
      handleMcpEventsJsonRpc(
        {
          jsonrpc: "2.0",
          id: 1,
          method,
          params: {
            name,
            arguments: args,
            delivery: { mode: "webhook", url: `http://127.0.0.1:1/${org}`, secret },
          },
        },
        `person@${org}`,
        { claimsTenant: org }
      ).pipe(Effect.provideService(McpEventsService, service))
    );
    expect(reply).not.toHaveProperty("error");
  };
  return { received, state, service, rpc };
}

/** Every event in the catalog, caused inside one org. `word` marks its text. */
async function emitAll(org: string, word: string): Promise<void> {
  await runWithMcpRequestContext({ orgId: org, tenantId: org }, async () => {
    emitStreamChanged({ topic: "prices", summary: word });
    emitDocumentProcessed({ document_id: word, status: "completed" });
    emitHookBlocked({ tool: "execute", reason: word });
    emitBudgetExhausted({ budget_id: word });
    emitScheduleCompleted({ schedule_id: word, status: "ok" });
    emitSchedulePaused({ schedule_id: word, reason: "upstream_auth", summary: word });
    emitNotificationSent({ text: word });
  });
}

const EVENT_NAMES = BUILTIN_MCP_EVENT_CATALOG.map((event) => event.name).sort();
const argsFor = (name: string) => (name === "stream.changed" ? { topic: "prices" } : {});

describe("webhook deliveries", () => {
  const before = { ...process.env };
  beforeEach(() => {
    process.env.CLAWQL_MCP_EVENTS_ALLOW_LOCALHOST = "1";
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
  });
  afterEach(() => {
    vi.useRealTimers();
    setMcpEventsProcessEmitter(null);
    process.env = { ...before };
  });

  it("EVT-02: delivers each of the seven events once, with a signature the receiver can check", async () => {
    const { received, rpc } = startGateway();
    const secret = generateWhsecSecretSync();
    for (const name of EVENT_NAMES) {
      await rpc("org-a", "events/subscribe", name, argsFor(name), secret);
    }
    await emitAll("org-a", "alpha");
    await vi.waitFor(() => expect(received).toHaveLength(7));
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(received.map((r) => r.body.name).sort()).toEqual(EVENT_NAMES);
    expect(new Set(received.map((r) => r.body.eventId)).size).toBe(7);
    for (const { raw, headers, body } of received) {
      const receiver = new Webhook(secret);
      expect(receiver.verify(raw, headers)).toMatchObject({ eventId: body.eventId });
      expect(() => receiver.verify(raw.replace("alpha", "forged"), headers)).toThrow();
      expect(() => new Webhook(generateWhsecSecretSync()).verify(raw, headers)).toThrow();
      expect(raw).not.toContain("tenantId");
    }
  });

  it("EVT-05: Org B's subscriptions never receive an Org A event, and Org A gets its own", async () => {
    const { received, rpc } = startGateway();
    for (const org of ["org-a", "org-b"]) {
      for (const name of EVENT_NAMES) {
        await rpc(org, "events/subscribe", name, argsFor(name), generateWhsecSecretSync());
      }
    }
    // Naming the other org in the filter must not help.
    await rpc(
      "org-b",
      "events/subscribe",
      "notification.sent",
      { tenant_id: "org-a", tenant: "org-a" },
      generateWhsecSecretSync()
    );

    await emitAll("org-a", "alpha");
    await vi.waitFor(() => expect(received).toHaveLength(7));
    await emitAll("org-b", "bravo");
    await vi.waitFor(() => expect(received).toHaveLength(14));
    // An event that belongs to no org goes to nobody.
    emitNotificationSent({ text: "nobody" });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(received).toHaveLength(14);
    for (const { path, raw } of received) {
      expect(raw).toContain(path === "/org-a" ? "alpha" : "bravo");
    }
  });

  it("stops after an unsubscribe by a caller whose key is bound to an org", async () => {
    const { received, rpc } = startGateway();
    await rpc("org-a", "events/subscribe", "notification.sent", {}, generateWhsecSecretSync());
    await rpc("org-a", "events/unsubscribe", "notification.sent", {});
    await emitAll("org-a", "alpha");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(received).toEqual([]);
  });

  /** Let virtual time pass. Effect resumes on real turns of the event loop. */
  async function pass(ms: number): Promise<void> {
    for (let left = ms; left > 0; left -= 1_000) {
      vi.advanceTimersByTime(Math.min(left, 1_000));
      for (let turn = 0; turn < 3; turn += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
    }
  }

  it("EVT-03: retries a receiver that is down for five minutes with growing waits, then delivers once", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { received, state, rpc } = startGateway();
    const secret = generateWhsecSecretSync();
    await rpc("org-a", "events/subscribe", "notification.sent", {}, secret);
    state.down = true;
    const start = Date.now();
    await runWithMcpRequestContext({ tenantId: "org-a" }, async () =>
      emitNotificationSent({ text: "alpha" })
    );
    await pass(5 * 60_000);
    expect(received.every((r) => r.answered === 503)).toBe(true);
    const waits = received.slice(1).map((r, i) => r.at - received[i]!.at);
    expect(waits.length).toBeGreaterThan(8);
    expect(waits.slice(0, 8).every((wait, i) => i === 0 || wait >= waits[i - 1]!)).toBe(true);
    expect(waits[0]).toBeLessThan(2_000);
    expect(Math.max(...waits)).toBeLessThanOrEqual(62_000);

    state.down = false;
    await pass(5 * 60_000);
    const accepted = received.filter((r) => r.answered === 200);
    expect(accepted).toHaveLength(1);
    expect(accepted[0]!.at - start).toBeGreaterThan(5 * 60_000);
    expect(accepted[0]!.at - start).toBeLessThan(6 * 60_000 + 5_000);
    expect(new Set(received.map((r) => r.body.eventId)).size).toBe(1);
    expect(new Set(received.map((r) => r.headers["webhook-id"])).size).toBe(1);
  });

  it("stops retrying when the subscription is removed while the receiver is down", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { received, state, rpc } = startGateway();
    await rpc("org-a", "events/subscribe", "notification.sent", {}, generateWhsecSecretSync());
    state.down = true;
    await runWithMcpRequestContext({ tenantId: "org-a" }, async () =>
      emitNotificationSent({ text: "alpha" })
    );
    await pass(30_000);
    await rpc("org-a", "events/unsubscribe", "notification.sent", {});
    await pass(60_000);
    const sent = received.length;
    state.down = false;
    await pass(5 * 60_000);
    expect(received).toHaveLength(sent);
  });
});
