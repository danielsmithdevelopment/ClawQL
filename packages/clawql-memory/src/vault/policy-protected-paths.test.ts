import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import {
  assertEditableVaultNoteEffect,
  assertVaultWriteAllowedEffect,
  extractOkfTypeFromMarkdownEffect,
  isPolicyProtectedVaultPath,
} from "./policy-protected-paths.js";

describe("policy-protected vault paths (C19)", () => {
  it("refuses Memory/panguard/ notes", async () => {
    const r = await isPolicyProtectedVaultPath("Memory/panguard/block-tools.md");
    expect(r.protected).toBe(true);
    expect(r.reason).toBe("policy_path_prefix");
  });

  it("refuses mandate basename", async () => {
    const r = await isPolicyProtectedVaultPath("Memory/team/mandate-approval.md");
    expect(r.protected).toBe(true);
    expect(r.reason).toBe("policy_basename");
  });

  it("allows ordinary Memory notes", async () => {
    const r = await isPolicyProtectedVaultPath("Memory/handbook.md");
    expect(r.protected).toBe(false);
  });

  it("refuses policy OKF types", () => {
    const r = Effect.runSync(
      assertEditableVaultNoteEffect({ path: "Memory/ok.md", okfType: "panguard_rule" })
    );
    expect(r.protected).toBe(true);
    expect(r.reason).toBe("policy_okf_type");
  });

  it("assertVaultWriteAllowed reads type from content via parseVaultFrontmatter", () => {
    const body = ["---", 'title: "x"', 'type: "panguard_rule"', "---", "", "rules", ""].join("\n");
    const r = Effect.runSync(
      assertVaultWriteAllowedEffect({ path: "Memory/harmless.md", content: body })
    );
    expect(r.protected).toBe(true);
    expect(r.reason).toBe("policy_okf_type");
  });

  it("CC1: refuses duplicate top-level type keys", () => {
    const body = [
      "---",
      'title: "x"',
      "type: note",
      'type: "panguard_rule"',
      "---",
      "",
      "sneak",
      "",
    ].join("\n");
    const r = Effect.runSync(
      assertVaultWriteAllowedEffect({ path: "Memory/harmless.md", content: body })
    );
    expect(r.protected).toBe(true);
    expect(r.reason).toBe("duplicate_type_key");
  });

  it("CC1: refuses unicode-escaped policy type (same as readers)", () => {
    // JSON-style \u005f → "_" so readers see panguard_rule; gate must match.
    const body = ["---", 'title: "x"', 'type: "panguard\\u005frule"', "---", "", "sneak", ""].join(
      "\n"
    );
    const t = Effect.runSync(extractOkfTypeFromMarkdownEffect(body));
    expect(t).toBe("panguard_rule");
    const r = Effect.runSync(
      assertVaultWriteAllowedEffect({ path: "Memory/harmless.md", content: body })
    );
    expect(r.protected).toBe(true);
    expect(r.reason).toBe("policy_okf_type");
  });

  it("extractOkfTypeFromMarkdownEffect parses quoted type", () => {
    const t = Effect.runSync(
      extractOkfTypeFromMarkdownEffect('---\ntype: "mandate"\n---\n\nbody\n')
    );
    expect(t).toBe("mandate");
  });
});
