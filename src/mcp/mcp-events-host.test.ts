import { afterEach, describe, expect, it } from "vitest";
import { Effect } from "effect";
import {
  makeMcpEventsService,
  McpEventsService,
  McpEventsServiceLive,
  resetMcpEventsServiceLiveForTests,
  createMemorySubscriptionStore,
} from "clawql-mcp-events";
import {
  configureMcpEventsProcessEmitter,
  hostMcpEventsServiceLayer,
  resetMcpEventsHostForTests,
} from "./mcp-events-host.js";
import {
  makeNatsJetStreamEventPublisher,
  resolveMcpEventsNatsUrl,
  wireMcpEventsJetStreamPublisherEffect,
} from "./mcp-events-jetstream.js";

const ENV_KEYS = [
  "CLAWQL_CONSOLE_SURFACE",
  "CLAWQL_EVENTS_REQUIRE_JETSTREAM",
  "CLAWQL_GATEWAY_REPLICAS",
  "CLAWQL_ENABLE_MCP_EVENTS",
  "NATS_URL",
  "CLAWQL_NATS_URL",
] as const;

function snapshotEnv(): Record<(typeof ENV_KEYS)[number], string | undefined> {
  const snap = {} as Record<(typeof ENV_KEYS)[number], string | undefined>;
  for (const key of ENV_KEYS) snap[key] = process.env[key];
  return snap;
}

function restoreEnv(snap: Record<(typeof ENV_KEYS)[number], string | undefined>): void {
  for (const key of ENV_KEYS) {
    const value = snap[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

describe("MCP Events host JetStream wiring", () => {
  const snap = snapshotEnv();

  afterEach(() => {
    restoreEnv(snap);
    resetMcpEventsHostForTests();
    resetMcpEventsServiceLiveForTests();
  });

  it("still fail-closes managed mode without a publisher", () => {
    process.env.CLAWQL_CONSOLE_SURFACE = "managed";
    delete process.env.NATS_URL;
    delete process.env.CLAWQL_NATS_URL;
    expect(() => makeMcpEventsService({ store: createMemorySubscriptionStore() })).toThrow(
      /EventStreamPublisher/
    );
  });

  it("wires a JetStream publisher on the host when NATS_URL is set", async () => {
    process.env.CLAWQL_CONSOLE_SURFACE = "managed";
    process.env.NATS_URL = "nats://nats:4222";
    const published: Array<{ subject: string; msgId?: string }> = [];
    await configureMcpEventsProcessEmitter({
      connect: async (url) => {
        expect(url).toBe("nats://nats:4222");
        return {
          js: {
            publish: async (subject, _data, options) => {
              published.push({ subject, msgId: options?.msgID });
              return { seq: published.length };
            },
          },
          close: async () => undefined,
        };
      },
    });

    expect(resolveMcpEventsNatsUrl()).toBe("nats://nats:4222");
    await Effect.runPromise(
      Effect.gen(function* () {
        const svc = yield* McpEventsService;
        return yield* svc.emit({
          eventId: "evt_host_js_1",
          name: "budget.exhausted",
          timestamp: new Date().toISOString(),
          data: { budget_id: "b1" },
        });
      }).pipe(Effect.provide(hostMcpEventsServiceLayer()))
    );
    expect(published).toEqual([
      { subject: "clawql.events.budget.exhausted.default", msgId: "evt_host_js_1" },
    ]);
  });

  it("fail-closes managed boot when NATS_URL is missing", async () => {
    process.env.CLAWQL_CONSOLE_SURFACE = "managed";
    delete process.env.NATS_URL;
    delete process.env.CLAWQL_NATS_URL;
    await expect(configureMcpEventsProcessEmitter()).rejects.toThrow(/NATS_URL/);
  });

  it("fail-closes managed boot when the publisher cannot connect", async () => {
    process.env.CLAWQL_CONSOLE_SURFACE = "managed";
    process.env.NATS_URL = "nats://nats:4222";
    await expect(
      configureMcpEventsProcessEmitter({
        connect: async () => {
          throw new Error("nats unreachable");
        },
      })
    ).rejects.toThrow(/could not connect/);
  });

  it("does not fall back to the ring buffer when managed JetStream connect fails", async () => {
    const publisher = await Effect.runPromise(
      wireMcpEventsJetStreamPublisherEffect({
        env: {
          CLAWQL_CONSOLE_SURFACE: "managed",
          NATS_URL: "nats://nats:4222",
        },
        connect: async () => {
          throw new Error("no jetstream");
        },
      }).pipe(Effect.flip)
    );
    expect(publisher.message).toMatch(/could not connect/);
  });

  it("publishes redacted CloudEvents with subject and message-id helpers", async () => {
    const published: Array<{ subject: string; body: string; msgId?: string }> = [];
    const publisher = makeNatsJetStreamEventPublisher({
      publish: async (subject, data, options) => {
        published.push({
          subject,
          body: new TextDecoder().decode(data),
          msgId: options?.msgID,
        });
      },
    });
    const svc = makeMcpEventsService({
      store: createMemorySubscriptionStore(),
      eventStreamPublisher: publisher,
    });
    await Effect.runPromise(
      svc.emit({
        eventId: "evt_pub_1",
        name: "stream.changed",
        timestamp: "2026-12-24T00:00:00.000Z",
        data: { topic: "docs", tenant: "acme" },
      })
    );
    expect(published).toHaveLength(1);
    expect(published[0]?.subject).toBe("clawql.events.stream.changed.acme");
    expect(published[0]?.msgId).toBe("evt_pub_1");
    expect(published[0]?.body).toContain("evt_pub_1");
  });

  it("builds Live only after the host publisher is set", async () => {
    process.env.CLAWQL_CONSOLE_SURFACE = "managed";
    resetMcpEventsServiceLiveForTests();
    await expect(
      Effect.runPromise(
        Effect.gen(function* () {
          const svc = yield* McpEventsService;
          return yield* svc.list({});
        }).pipe(Effect.provide(McpEventsServiceLive))
      )
    ).rejects.toThrow(/EventStreamPublisher/);
  });
});
