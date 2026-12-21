import { describe, expect, it } from "vitest";

import { formatRelativeAge, formatRelativeCheckedAt } from "./relative-time";

describe("formatRelativeCheckedAt", () => {
  const now = Date.parse("2026-12-21T00:27:20.000Z");

  it("says just now for a fresh check", () => {
    expect(formatRelativeCheckedAt("2026-12-21T00:27:00.000Z", now)).toBe("checked just now");
  });

  it("uses minutes for a recent Devices check", () => {
    expect(formatRelativeCheckedAt("2026-12-21T00:25:20.000Z", now)).toBe("checked 2 minutes ago");
  });

  it("drops the leading checked for Devices labels", () => {
    expect(formatRelativeAge("2026-12-21T00:25:20.000Z", now)).toBe("2 minutes ago");
  });
});
