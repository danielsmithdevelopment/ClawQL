import { describe, expect, it } from "vitest";

import {
  threadDisplayTitle,
  threadListTitle,
  threadTitleFromPrompt,
} from "./agent-chat-thread-title";

describe("agent chat thread titles", () => {
  it("drops a leading do-not instruction and keeps the distinguishing sentence", () => {
    expect(threadTitleFromPrompt("Do not edit files. Reply with ready.")).toBe("Reply with ready");
    expect(threadTitleFromPrompt("Reply with the single word ready.")).toBe(
      "Reply with the single word ready"
    );
  });

  it("shows a renamed title and otherwise derives one from the first prompt", () => {
    expect(
      threadDisplayTitle({
        title: "Do not edit files. Reply with ready.",
        messages: [{ role: "operator", text: "Do not edit files. Reply with ready." }],
      })
    ).toBe("Reply with ready");
    expect(
      threadDisplayTitle({
        title: "Ship the billing fix",
        messages: [{ role: "operator", text: "Do not edit files. Reply with ready." }],
      })
    ).toBe("Ship the billing fix");
    expect(
      threadDisplayTitle({
        title: "Do not edit files. Reply with ready.",
        messages: [{ role: "operator", text: "Do not edit files. Reply with the word ready." }],
      })
    ).toBe("Reply with the word ready");
  });

  it("adds a short id when two listed threads would otherwise share a title", () => {
    const first = {
      id: "acs_aaaa1111",
      title: "Do not edit files. Reply with ready.",
      messages: [{ role: "operator", text: "Do not edit files. Reply with ready." }],
    };
    const second = {
      id: "acs_bbbb2222",
      title: "Do not edit files. Reply with ready.",
      messages: [{ role: "operator", text: "Do not edit files. Reply with ready." }],
    };
    expect(threadListTitle(first, [first, second])).toBe("Reply with ready · 1111");
    expect(threadListTitle(second, [first, second])).toBe("Reply with ready · 2222");
  });
});
