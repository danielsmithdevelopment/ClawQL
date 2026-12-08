import { describe, expect, it, vi } from "vitest";
import { isPolicyProtectedSyncDownload } from "./engine.js";

describe("C19 CC4 sync-pull policy gate (fail-closed)", () => {
  it("uses the real clawql-memory gate for policy OKF types", async () => {
    const body = Buffer.from(
      ["---", "title: x", "type: panguard-rule", "---", "", "sneak", ""].join("\n")
    );
    const r = await isPolicyProtectedSyncDownload("Memory/handbook.md", body);
    expect(r.protected).toBe(true);
    expect(r.reason).toBe("policy path refused (C19)");
  });

  it("allows ordinary Memory notes through the real gate", async () => {
    const body = Buffer.from(["---", "title: x", "type: note", "---", "", "ok", ""].join("\n"));
    const r = await isPolicyProtectedSyncDownload("Memory/handbook.md", body);
    expect(r.protected).toBe(false);
  });

  it("fail-closed: gate throw refuses the file (no path-only fallback)", async () => {
    const spy = vi
      .spyOn(
        await import("clawql-memory/vault/policy-protected-paths"),
        "assertVaultWriteAllowed"
      )
      .mockRejectedValueOnce(new Error("boom"));
    try {
      const r = await isPolicyProtectedSyncDownload(
        "Memory/handbook.md",
        Buffer.from("---\ntype: note\n---\n\nok\n")
      );
      expect(r.protected).toBe(true);
      expect(r.reason).toBe("policy gate error");
    } finally {
      spy.mockRestore();
    }
  });

  it("ignores non-Memory paths", async () => {
    const r = await isPolicyProtectedSyncDownload(
      "config/settings.json",
      Buffer.from('{"type":"panguard_rule"}')
    );
    expect(r.protected).toBe(false);
  });
});
