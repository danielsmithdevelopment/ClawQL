/**
 * Child process for the two-process journal create test. Skipped unless the
 * parent test sets CLAWQL_WORKER_CREATE_THREAD.
 */
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import {
  createAgentChatSession,
  listAgentChatSessionsEffect,
  mutateAgentChatJournalEffect,
} from "./agent-session-journal";

const enabled = Boolean(process.env.CLAWQL_WORKER_CREATE_THREAD?.trim());

describe.skipIf(!enabled)("agent session create worker", () => {
  it("creates one thread", async () => {
    const title = process.env.CLAWQL_WORKER_THREAD_TITLE?.trim() || "thread";
    const session = createAgentChatSession({
      title,
      codingAgent: "Cursor",
      providerId: "cursor",
      providerLabel: "Cursor",
      modelId: "Agent default",
    });
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org-race",
        env: process.env,
        mutate: (sessions) => ({ sessions: [session, ...sessions], result: session }),
      })
    );
    const listed = await Effect.runPromise(
      listAgentChatSessionsEffect({
        orgId: "org-race",
        env: process.env,
        includeArchived: true,
        includeDeleted: true,
      })
    );
    expect(listed.some((row) => row.id === session.id)).toBe(true);
  });
});
