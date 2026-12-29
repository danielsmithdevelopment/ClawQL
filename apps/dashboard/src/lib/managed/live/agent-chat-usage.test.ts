import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { breakStateWrites } from "../../../../../../scripts/testing/postgres-state/state-store.mjs";

import { readAgentChatUsage, recordAgentChatUsage } from "./agent-chat-usage";

describe("agent chat usage metering", () => {
  it("accumulates turns and tokens per session", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-acu-"));
    const env = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "0",
    };
    await recordAgentChatUsage({
      orgId: "org_live",
      sessionId: "acs_1",
      promptTokens: 10,
      completionTokens: 4,
      env,
    });
    const second = await recordAgentChatUsage({
      orgId: "org_live",
      sessionId: "acs_1",
      promptTokens: 3,
      completionTokens: 2,
      env,
    });
    expect(second.turns).toBe(2);
    expect(second.promptTokens).toBe(13);
    expect(second.completionTokens).toBe(6);
    const file = await readAgentChatUsage("org_live", env);
    expect(file.sessions).toHaveLength(1);
  });

  it("fails the write when the usage path cannot be stored", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-acu-fail-"));
    const env = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "0",
    };
    const blocked = join(home, "Dashboard", "agent-chat-usage.json");
    await breakStateWrites(blocked, env);
    await expect(
      recordAgentChatUsage({
        orgId: "org_live",
        sessionId: "acs_1",
        env,
      })
    ).rejects.toThrow();
  });
});
