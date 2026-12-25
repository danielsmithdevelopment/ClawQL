import { describe, expect, it } from "vitest";

import { selectedAcpSessionMode } from "./acp-mode.js";

describe("selected ACP session mode", () => {
  it("reads currentModeId from the setup response", () => {
    expect(
      selectedAcpSessionMode({
        modes: { currentModeId: "external-sandbox", availableModes: [] },
      })
    ).toBe("external-sandbox");
  });

  it("reads the mode config option when modes are absent", () => {
    expect(
      selectedAcpSessionMode({
        configOptions: [{ id: "mode", currentValue: "workspace-write" }],
      })
    ).toBe("workspace-write");
  });

  it("returns null when the setup response names no mode", () => {
    expect(selectedAcpSessionMode({})).toBeNull();
  });
});
