import type { IncomingMessage } from "node:http";
import type { AuthEvent } from "clawql-auth/gateway";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createFailedTokenLimit } from "./failed-token-limit.js";

const from = (address: string, headers: Record<string, string> = {}): IncomingMessage =>
  ({ headers, socket: { remoteAddress: address } }) as unknown as IncomingMessage;

describe("failed token limit", () => {
  const events: AuthEvent[] = [];
  const create = (env: NodeJS.ProcessEnv = {}) =>
    createFailedTokenLimit((event) => Effect.sync(() => void events.push(event)), {
      CLAWQL_AUTH_FAILURE_LIMIT_PER_MIN: "3",
      CLAWQL_AUTH_FAILURE_LIMIT_OVERALL_PER_MIN: "5",
      ...env,
    });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    events.length = 0;
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("limits one address, says when to come back, and starts again after a minute", () => {
    const limit = create();
    for (let i = 0; i < 3; i += 1) expect(limit.fail(from("192.0.2.1"))).toBeUndefined();
    vi.advanceTimersByTime(20_000);
    expect(limit.fail(from("192.0.2.1"))).toEqual({ retryAfterSeconds: 40 });
    expect(limit.fail(from("192.0.2.2"))).toBeUndefined();
    vi.advanceTimersByTime(40_000);
    expect(limit.fail(from("192.0.2.1"))).toBeUndefined();
  });

  it("limits all addresses together, and one address alone cannot reach that limit", () => {
    const limit = create();
    for (let i = 0; i < 100; i += 1) limit.fail(from("192.0.2.1"));
    expect(limit.fail(from("192.0.2.2"))).toBeUndefined();
    expect(limit.fail(from("192.0.2.3"))).toBeUndefined();
    expect(limit.fail(from("192.0.2.4"))).toBeDefined();
  });

  it("reads the visitor behind Cloudflare from its own header, and no other", () => {
    const limit = create({ CLAWQL_CLIENT_IP_SOURCE: "cloudflare" });
    const visitor = (address: string, forged: Record<string, string> = {}) =>
      from("10.0.0.1", { "cf-connecting-ip": address, ...forged });
    for (let i = 0; i < 3; i += 1) limit.fail(visitor("192.0.2.1", { "x-real-ip": "192.0.2.2" }));
    for (const name of ["x-forwarded-for", "x-real-ip", "true-client-ip", "forwarded"]) {
      expect(limit.fail(visitor("192.0.2.1", { [name]: "192.0.2.9" }))).toBeDefined();
    }
    expect(limit.fail(visitor("192.0.2.2"))).toBeUndefined();
  });

  it("believes a forwarded address only from the header the operator names", () => {
    const forwarded = (client: string) => from("10.0.0.1", { "x-forwarded-for": client });
    const untrusted = create();
    for (let i = 0; i < 3; i += 1) untrusted.fail(forwarded(`192.0.2.${i}`));
    expect(untrusted.fail(forwarded("192.0.2.9"))).toBeDefined();

    const trusted = create({ CLAWQL_CLIENT_IP_SOURCE: "xff:1" });
    for (let i = 0; i < 3; i += 1) trusted.fail(forwarded("192.0.2.1"));
    expect(trusted.fail(forwarded("192.0.2.1"))).toBeDefined();
    expect(trusted.fail(forwarded("192.0.2.2"))).toBeUndefined();
    // The client typed the first entry, the proxy added the last one.
    expect(trusted.fail(forwarded("192.0.2.77, 192.0.2.1"))).toBeDefined();
  });

  it("still answers in hosted mode without the secret for shared counts", () => {
    const limit = create({
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_STATE_DATABASE_URL: "postgres://127.0.0.1:1/none",
      CLAWQL_STATE_SYSTEM_DATABASE_URL: "postgres://127.0.0.1:1/none",
    });
    for (let i = 0; i < 3; i += 1) expect(limit.fail(from("192.0.2.1"))).toBeUndefined();
    expect(limit.fail(from("192.0.2.1"))).toBeDefined();
  });

  it("writes one summary entry a minute, without any address", async () => {
    const limit = create();
    const since = new Date().toISOString();
    for (let i = 0; i < 50; i += 1) limit.fail(from("192.0.2.1"));
    for (let i = 0; i < 10; i += 1) limit.fail(from("192.0.2.2"));
    expect(events).toEqual([]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(events).toEqual([
      {
        type: "AUTH_FAILURES_LIMITED",
        count: 55,
        genuine: 0,
        clients: 2,
        since,
        timestamp: new Date().toISOString(),
      },
    ]);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(events).toHaveLength(1);
  });

  it("counts expired tokens apart, only to save audit entries", async () => {
    const limit = create();
    const recorded = Array.from({ length: 10 }, () => limit.recordGenuine(from("192.0.2.1")));
    expect(recorded.filter(Boolean)).toHaveLength(3);
    for (let i = 0; i < 3; i += 1) expect(limit.fail(from("192.0.2.1"))).toBeUndefined();
    await Effect.runPromise(limit.flushSummaryEffect());
    expect(events).toMatchObject([{ count: 0, genuine: 7, clients: 1 }]);
  });

  it("writes the summary early when asked, once", async () => {
    const limit = create();
    for (let i = 0; i < 5; i += 1) limit.fail(from("192.0.2.1"));
    await Effect.runPromise(limit.flushSummaryEffect());
    await Effect.runPromise(limit.flushSummaryEffect());
    expect(events).toMatchObject([{ type: "AUTH_FAILURES_LIMITED", count: 2, clients: 1 }]);
  });
});
