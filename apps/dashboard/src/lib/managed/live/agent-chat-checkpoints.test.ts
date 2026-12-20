import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import {
  getAgentChatCheckpointEffect,
  persistAgentChatCheckpointEffect,
} from "./agent-chat-checkpoints";
import { attachTurnCheckpointEffect } from "./agent-chat-turn";
import { createAgentChatSession } from "./agent-session-journal";

async function tempHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), "clawql-agent-ckpt-"));
}

function liveEnv(home: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CLAWQL_HOME: home,
    CLAWQL_MANAGED_MULTI_TENANT: "1",
    CLAWQL_MANAGED_DATA_SOURCE: "live",
  };
}

describe("Agent Chat turn checkpoints (C1)", () => {
  it("persists and reloads a turn's changes by checkpoint id", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const checkpoint = await Effect.runPromise(
      persistAgentChatCheckpointEffect({
        orgId: "org_live",
        env,
        sessionId: "acs_demo",
        messageId: "msg_1",
        changes: [
          {
            path: "a.txt",
            status: "added",
            diff: "--- before\n+++ after\n+hello",
            kind: "text",
            renamedFrom: null,
            authoredBy: "agent",
          },
          {
            path: "b.txt",
            status: "changed",
            diff: "--- before\n+++ after\n-old\n+new",
            kind: "text",
            renamedFrom: null,
            authoredBy: "agent",
          },
        ],
      })
    );
    expect(checkpoint.id.startsWith("ckpt_")).toBe(true);
    const onDisk = JSON.parse(
      await readFile(
        join(
          home,
          "orgs",
          "org_live",
          "Dashboard",
          "agent-checkpoints",
          "acs_demo",
          `${checkpoint.id}.json`
        ),
        "utf8"
      )
    ) as { changes: unknown[] };
    expect(onDisk.changes).toHaveLength(2);

    const loaded = await Effect.runPromise(
      getAgentChatCheckpointEffect({
        orgId: "org_live",
        env,
        sessionId: "acs_demo",
        checkpointId: checkpoint.id,
      })
    );
    expect(loaded?.changes.map((c) => c.path)).toEqual(["a.txt", "b.txt"]);
  });

  it("keeps each turn's diff distinct across two checkpoints", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    await mkdir(join(home, "orgs", "org_live", "Dashboard"), { recursive: true });

    let session = createAgentChatSession({
      title: "Multi-turn",
      codingAgent: null,
      providerId: "local",
      providerLabel: "Local",
      modelId: "tiny",
    });
    session = {
      ...session,
      messages: [
        ...session.messages,
        {
          id: "msg_op1",
          role: "operator",
          text: "first",
          at: "2026-12-18T10:00:00.000Z",
        },
      ],
    };

    const turn1 = await Effect.runPromise(
      attachTurnCheckpointEffect({
        orgId: "org_live",
        env,
        session,
        changes: [
          {
            path: "one.txt",
            status: "added",
            diff: "+one",
            kind: "text",
            renamedFrom: null,
            authoredBy: "agent",
          },
        ],
      })
    );
    expect(turn1.checkpointRef).toBeTruthy();
    expect(turn1.activity.at(-1)?.checkpointRef).toBe(turn1.checkpointRef);
    expect(turn1.activity.at(-1)?.wormEntryId).toMatch(/^aud_/);
    expect(turn1.changes.map((c) => c.path)).toEqual(["one.txt"]);

    const turn2Base = {
      ...turn1,
      messages: [
        ...turn1.messages,
        {
          id: "msg_op2",
          role: "operator" as const,
          text: "second",
          at: "2026-12-18T10:01:00.000Z",
        },
      ],
    };
    const turn2 = await Effect.runPromise(
      attachTurnCheckpointEffect({
        orgId: "org_live",
        env,
        session: turn2Base,
        changes: [
          {
            path: "two.txt",
            status: "added",
            diff: "+two",
            kind: "text",
            renamedFrom: null,
            authoredBy: "agent",
          },
        ],
      })
    );
    expect(turn2.checkpointRef).not.toBe(turn1.checkpointRef);
    expect(turn2.changes.map((c) => c.path)).toEqual(["two.txt"]);

    const first = await Effect.runPromise(
      getAgentChatCheckpointEffect({
        orgId: "org_live",
        env,
        sessionId: turn1.id,
        checkpointId: turn1.checkpointRef!,
      })
    );
    const second = await Effect.runPromise(
      getAgentChatCheckpointEffect({
        orgId: "org_live",
        env,
        sessionId: turn2.id,
        checkpointId: turn2.checkpointRef!,
      })
    );
    expect(first?.changes.map((c) => c.path)).toEqual(["one.txt"]);
    expect(second?.changes.map((c) => c.path)).toEqual(["two.txt"]);
  });

  it("rejects path-traversal checkpoint ids", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const loaded = await Effect.runPromise(
      getAgentChatCheckpointEffect({
        orgId: "org_live",
        env,
        sessionId: "acs_demo",
        checkpointId: "../evil",
      })
    );
    expect(loaded).toBeNull();
  });
});
