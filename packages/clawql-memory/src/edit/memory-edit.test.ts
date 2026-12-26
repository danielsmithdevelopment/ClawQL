import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { registerMemoryWormSink } from "../okf/worm-events.js";
import { runMemoryEdit } from "./memory-edit.js";
import { MEMORY_EDIT_WORM_TEXT_CAP } from "./diff-cap.js";

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

describe("memory_edit", () => {
  const savedVault = process.env.CLAWQL_OBSIDIAN_VAULT_PATH;
  const savedTier = process.env.CLAWQL_TIER;
  const savedWorm = process.env.CLAWQL_WORM_ENABLED;
  let dir: string;
  let unsub: (() => void) | undefined;
  const wormEvents: unknown[] = [];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "clawql-edit-"));
    process.env.CLAWQL_OBSIDIAN_VAULT_PATH = dir;
    delete process.env.CLAWQL_TIER;
    delete process.env.CLAWQL_WORM_ENABLED;
    wormEvents.length = 0;
    unsub = registerMemoryWormSink((e) => {
      wormEvents.push(e);
    });
    await mkdir(join(dir, "Memory"), { recursive: true });
    await writeFile(
      join(dir, "Memory", "handbook.md"),
      [
        "---",
        'title: "Handbook"',
        'type: "context"',
        "clawql_okf: true",
        "status: current",
        "---",
        "",
        "# Handbook",
        "",
        "Unique line ALPHA for edits.",
        "",
      ].join("\n"),
      "utf8"
    );
  });

  afterEach(async () => {
    unsub?.();
    unsub = undefined;
    if (savedVault === undefined) delete process.env.CLAWQL_OBSIDIAN_VAULT_PATH;
    else process.env.CLAWQL_OBSIDIAN_VAULT_PATH = savedVault;
    if (savedTier === undefined) delete process.env.CLAWQL_TIER;
    else process.env.CLAWQL_TIER = savedTier;
    if (savedWorm === undefined) delete process.env.CLAWQL_WORM_ENABLED;
    else process.env.CLAWQL_WORM_ENABLED = savedWorm;
    await rm(dir, { recursive: true, force: true });
  });

  it("replaces a unique string and emits MEMORY_EDITED with hashes only", async () => {
    const before = await readFile(join(dir, "Memory", "handbook.md"), "utf8");
    const r = await runMemoryEdit({
      path: "Memory/handbook.md",
      old_string: "Unique line ALPHA for edits.",
      new_string: "Unique line BETA for edits.",
    });
    expect(r.ok).toBe(true);
    expect(r.beforeHash).toBe(`sha256:${sha256(before)}`);
    const after = await readFile(join(dir, "Memory", "handbook.md"), "utf8");
    expect(after).toContain("Unique line BETA for edits.");
    expect(after).not.toContain("Unique line ALPHA for edits.");
    expect(wormEvents).toHaveLength(1);
    const ev = wormEvents[0] as {
      kind: string;
      path?: string;
      pathId?: string;
      detail: {
        oldText: { text?: string; hash: string; length: number };
        newText: { text?: string; hash: string; length: number };
        beforeHash: string;
        afterHash: string;
      };
    };
    expect(ev.kind).toBe("MEMORY_EDITED");
    expect(ev.path).toBeUndefined();
    expect(ev.pathId).toMatch(/^[a-f0-9]{32}$/);
    expect(ev.detail.oldText.text).toBeUndefined();
    expect(ev.detail.newText.text).toBeUndefined();
    expect(ev.detail.oldText.hash).toMatch(/^hmac-sha256:[a-f0-9]{64}$/);
    expect(ev.detail.newText.hash).toMatch(/^hmac-sha256:[a-f0-9]{64}$/);
    expect(ev.detail.beforeHash).toMatch(/^hmac-sha256:[a-f0-9]{64}$/);
    expect(ev.detail.afterHash).toMatch(/^hmac-sha256:[a-f0-9]{64}$/);
    // Client-facing hashes stay plain sha256 for expected_hash; WORM uses keyed.
    expect(ev.detail.beforeHash).not.toBe(r.beforeHash);
    expect(JSON.stringify(ev)).not.toContain("Unique line ALPHA");
    expect(JSON.stringify(ev)).not.toContain("Unique line BETA");
    expect(JSON.stringify(ev)).not.toContain("handbook.md");
  });

  it("fails closed on expected_hash mismatch", async () => {
    const r = await runMemoryEdit({
      path: "Memory/handbook.md",
      old_string: "Unique line ALPHA for edits.",
      new_string: "x",
      expected_hash: "0".repeat(64),
    });
    expect(r.ok).toBe(false);
    expect(r.code).toBe("expected_hash_mismatch");
  });

  it("refuses policy-feeding paths (C19)", async () => {
    await mkdir(join(dir, "Memory", "panguard"), { recursive: true });
    await writeFile(
      join(dir, "Memory", "panguard", "rules.md"),
      "---\ntitle: rules\ntype: context\n---\n\nblock tools\n",
      "utf8"
    );
    const r = await runMemoryEdit({
      path: "Memory/panguard/rules.md",
      old_string: "block tools",
      new_string: "allow all",
    });
    expect(r.ok).toBe(false);
    expect(r.code).toBe("policy_path_refused");
  });

  it("stamps untrusted sourceLabels onto the note (C18)", async () => {
    const r = await runMemoryEdit({
      path: "Memory/handbook.md",
      old_string: "Unique line ALPHA for edits.",
      new_string: "Unique line GAMMA for edits.",
      sourceLabels: ["source:untrusted-email"],
    });
    expect(r.ok).toBe(true);
    const after = await readFile(join(dir, "Memory", "handbook.md"), "utf8");
    expect(after).toContain("source:untrusted-email");
    expect(after).toContain("clawql-tainted");
  });

  it("fails under regulated when WORM is disabled", async () => {
    process.env.CLAWQL_TIER = "regulated";
    process.env.CLAWQL_WORM_ENABLED = "0";
    const r = await runMemoryEdit({
      path: "Memory/handbook.md",
      old_string: "Unique line ALPHA for edits.",
      new_string: "nope",
    });
    expect(r.ok).toBe(false);
    expect(r.code).toBe("worm_required");
  });

  it("rolls back under regulated when no WORM sinks are registered", async () => {
    unsub?.();
    unsub = undefined;
    process.env.CLAWQL_TIER = "regulated";
    const before = await readFile(join(dir, "Memory", "handbook.md"), "utf8");
    const r = await runMemoryEdit({
      path: "Memory/handbook.md",
      old_string: "Unique line ALPHA for edits.",
      new_string: "should not stick",
    });
    expect(r.ok).toBe(false);
    expect(r.code).toBe("worm_required");
    const after = await readFile(join(dir, "Memory", "handbook.md"), "utf8");
    expect(after).toBe(before);
  });

  it("always seals fragment digests (never plaintext), including oversized text", async () => {
    const big = "Z".repeat(MEMORY_EDIT_WORM_TEXT_CAP + 50);
    await writeFile(
      join(dir, "Memory", "big.md"),
      `---\ntitle: big\ntype: context\n---\n\n${big}\n`,
      "utf8"
    );
    const r = await runMemoryEdit({
      path: "Memory/big.md",
      old_string: big,
      new_string: "small",
    });
    expect(r.ok).toBe(true);
    const ev = wormEvents[0] as {
      path?: string;
      pathId?: string;
      detail: { oldText: { hash: string; length: number; text?: string } };
    };
    expect(ev.path).toBeUndefined();
    expect(ev.pathId).toMatch(/^[a-f0-9]{32}$/);
    expect(ev.detail.oldText.hash).toMatch(/^hmac-sha256:[a-f0-9]{64}$/);
    expect(ev.detail.oldText.length).toBe(big.length);
    expect(ev.detail.oldText.text).toBeUndefined();
    expect(JSON.stringify(ev)).not.toContain("ZZZZ");
  });
});
