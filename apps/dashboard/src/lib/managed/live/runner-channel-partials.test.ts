import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  flushAgentChatPartialEffect,
  noteAgentChatDeltaEffect,
  readAgentChatPartialEffect,
  resetAgentChatPartialsForTests,
} from "@/lib/managed/live/runner-channel-partials";

const updateJsonObject = vi.fn();

vi.mock("clawql-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("clawql-core")>();
  return {
    ...actual,
    updateJsonObject: (...args: unknown[]) => updateJsonObject(...args),
    shouldUsePostgresJsonState: () => true,
    readJsonObjectFile: vi.fn(async () => null),
  };
});

const ORG = "org_partials_test";

afterEach(() => {
  resetAgentChatPartialsForTests();
  updateJsonObject.mockReset();
});

async function partialEnv(): Promise<NodeJS.ProcessEnv> {
  const home = await mkdtemp(join(tmpdir(), "clawql-partials-home-"));
  return {
    CLAWQL_HOME: home,
    CLAWQL_MANAGED_MULTI_TENANT: "1",
    CLAWQL_STATE_DATABASE_URL: "postgres://clawql_state_app@127.0.0.1/clawql_state",
  };
}

describe("runner-channel-partials Postgres throttling", () => {
  it("writes at most twice for ten rapid deltas then flushes the full text", async () => {
    const env = await partialEnv();
    const sessionId = "acs_partial_throttle";
    const now = new Date("2026-01-01T00:00:00.000Z");
    updateJsonObject.mockImplementation(async (_path, change) => {
      const next = await change(null);
      return next as Record<string, unknown>;
    });
    for (let seq = 1; seq <= 10; seq += 1) {
      const at = new Date(now.getTime() + seq);
      await Effect.runPromise(
        noteAgentChatDeltaEffect({
          orgId: ORG,
          sessionId,
          messageId: "msg_1",
          textDelta: String(seq),
          seq,
          env,
          now: at,
        })
      );
    }
    expect(updateJsonObject.mock.calls.length).toBeLessThanOrEqual(2);
    await Effect.runPromise(flushAgentChatPartialEffect({ orgId: ORG, sessionId, env }));
    const partial = await Effect.runPromise(
      readAgentChatPartialEffect({ orgId: ORG, sessionId, env })
    );
    expect(partial?.text).toBe("12345678910");
    expect(partial?.seq).toBe(10);
  });
});