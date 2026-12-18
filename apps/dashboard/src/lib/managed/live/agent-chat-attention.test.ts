import { describe, expect, it } from "vitest";

import {
  compareAgentChatSessionsByAttention,
  sortAgentChatSessionsByAttention,
} from "./agent-chat-attention";

describe("Agent Chat attention sort (E1)", () => {
  it("puts waiting_approval ahead of newer working/done threads", () => {
    const sorted = sortAgentChatSessionsByAttention([
      { id: "done", status: "done" as const, updatedAt: "2026-12-18T12:00:00.000Z" },
      { id: "working", status: "working" as const, updatedAt: "2026-12-18T11:00:00.000Z" },
      {
        id: "waiting",
        status: "waiting_approval" as const,
        updatedAt: "2026-12-18T10:00:00.000Z",
      },
      { id: "blocked", status: "blocked" as const, updatedAt: "2026-12-18T09:00:00.000Z" },
      { id: "idle", status: "idle" as const, updatedAt: "2026-12-18T13:00:00.000Z" },
    ]);
    expect(sorted.map((s) => s.id)).toEqual(["waiting", "blocked", "working", "idle", "done"]);
  });

  it("tie-breaks same status by newest updatedAt", () => {
    const cmp = compareAgentChatSessionsByAttention(
      { status: "waiting_approval", updatedAt: "2026-12-18T10:00:00.000Z" },
      { status: "waiting_approval", updatedAt: "2026-12-18T11:00:00.000Z" }
    );
    expect(cmp).toBeGreaterThan(0);
  });
});
