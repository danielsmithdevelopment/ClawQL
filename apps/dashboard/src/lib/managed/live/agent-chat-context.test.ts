import { describe, expect, it } from "vitest";

import {
  documentReleaseDestination,
  mergeTurnContextIntoUserText,
  withheldCloudModelNotice,
} from "@/lib/managed/live/agent-chat-context-policy";

describe("agent-chat-context policy", () => {
  it("maps destinations for cloud, local, and runner agents", () => {
    const base = {
      orgId: "o",
      userId: "u",
      sessionId: "s",
      query: "q",
      attachedNotePaths: [],
      env: process.env,
    };
    expect(
      documentReleaseDestination({ ...base, destination: "cloud-model", provider: "anthropic" })
    ).toEqual({ kind: "third-party", provider: "anthropic" });
    expect(
      documentReleaseDestination({ ...base, destination: "local-model", provider: null })
    ).toEqual({ kind: "org-computer" });
    expect(
      documentReleaseDestination({ ...base, destination: "runner-agent", provider: "local" })
    ).toEqual({ kind: "org-computer" });
  });

  it("formats withheld notices and merges context ahead of user text", () => {
    expect(withheldCloudModelNotice(1)).toBe(
      "1 note was not sent to this cloud model because of its label."
    );
    expect(withheldCloudModelNotice(2)).toMatch(/2 notes/);
    expect(mergeTurnContextIntoUserText("Hi", "notes block")).toBe("notes block\n\nHi");
    expect(mergeTurnContextIntoUserText("Hi", null)).toBe("Hi");
  });
});