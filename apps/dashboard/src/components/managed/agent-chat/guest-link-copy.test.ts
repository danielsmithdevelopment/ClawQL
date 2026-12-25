import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

describe("create guest link dialog copy", () => {
  it("warns that anyone with the link can read the conversation until it expires", () => {
    const source = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "AgentChatMessageList.tsx"),
      "utf8"
    );
    expect(source).toContain(
      "Anyone with this link can read the whole conversation until it expires."
    );
  });
});
