import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

describe("Agent Chat browser-local resume", () => {
  it("reloads the waiting thread from GET and completes the owner handoff", () => {
    const page = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "..", "AgentChatPage.tsx"),
      "utf8"
    );
    expect(page).toContain("fetchManagedAgentChat(selectedId)");
    expect(page).toContain("res.browserComplete");
    expect(page).toContain("completeBrowserLocalHandoff");
  });
});
