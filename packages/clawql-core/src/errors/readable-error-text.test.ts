import { Data } from "effect";
import { describe, expect, it } from "vitest";

import { readableErrorText } from "./readable-error-text.js";

class BlankMessageError extends Data.TaggedError("BlankMessageError")<{
  readonly reason: string;
}> {}

describe("readableErrorText", () => {
  it("reads reason when message is empty", () => {
    const error = new BlankMessageError({ reason: "WORM boot failed" });
    expect(error.message).toBe("");
    expect(readableErrorText(error)).toBe("WORM boot failed");
  });

  it("reads a nested cause reason", () => {
    const error = new Error("");
    (error as Error & { cause: unknown }).cause = new BlankMessageError({
      reason: "ACP session/new rejected the MCP server",
    });
    expect(readableErrorText(error)).toBe("ACP session/new rejected the MCP server");
  });
});
