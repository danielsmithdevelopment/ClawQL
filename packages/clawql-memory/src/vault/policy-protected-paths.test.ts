import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import {
  assertEditableVaultNoteEffect,
  assertVaultWriteAllowedEffect,
  extractOkfTypeFromMarkdownEffect,
  isPolicyProtectedVaultPath,
} from "./policy-protected-paths.js";
import { writeVaultTextFileAtomic as writeVault } from "./utils.js";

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

  it("CC3: refuses NFKC / underscore / case spelling variants of policy prefixes", async () => {
    // Case
    expect((await isPolicyProtectedVaultPath("memory/PANGUARD/block.md")).protected).toBe(true);
    // Underscore spelling of agent-instructions
    expect((await isPolicyProtectedVaultPath("Memory/agent_instructions/rule.md")).protected).toBe(
      true
    );
    // NFKC via the gate itself (fullwidth solidus + letters) — do not pre-normalize.
    expect((await isPolicyProtectedVaultPath("Memory／ｐａｎｇｕａｒｄ／x.md")).protected).toBe(
      true
    );
  });

  it("CC3: refuses path containing .. without relying on resolveVaultPath", async () => {
    const r = await isPolicyProtectedVaultPath("Memory/../panguard/x.md");
    expect(r.protected).toBe(true);
    expect(r.detail).toMatch(/\.\./);
  });

  it("CC3: refuses OKF type spelling variants (hyphen/case/plural/NFKC)", () => {
    for (const okfType of [
      "panguard-rule",
      "Agent-Instruction",
      "mandate-template",
      "atr-rule",
      "ｐｏｌｉｃｙ",
      "PANGUARD_RULES",
      "policies",
      "panguard\u2014rule",
      "panguard\u2010rules",
      "agent\u2013instructions",
      "panguard rule",
      "policy\u2014",
    ]) {
      const r = Effect.runSync(assertEditableVaultNoteEffect({ path: "Memory/ok.md", okfType }));
      expect(r.protected, okfType).toBe(true);
      expect(r.reason, okfType).toBe("policy_okf_type");
    }
  });

  it("BB4: refuses write through a symlink into a policy prefix", async () => {
    const root = mkdtempSync(join(tmpdir(), "clawql-c19-bb4-"));
    mkdirSync(join(root, "Memory", "panguard"), { recursive: true });
    writeFileSync(join(root, "Memory", "panguard", "keep.md"), "# keep\n");
    // Alias that looks innocent: Memory/notes → Memory/panguard
    symlinkSync(join(root, "Memory", "panguard"), join(root, "Memory", "notes"));

    const check = await isPolicyProtectedVaultPath("Memory/notes/sneak.md", {
      vaultRoot: root,
    });
    expect(check.protected).toBe(true);
    expect(check.reason).toBe("policy_path_prefix");

    await expect(writeVault(root, "Memory/notes/sneak.md", "# sneak\n")).rejects.toThrow(/policy/i);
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
