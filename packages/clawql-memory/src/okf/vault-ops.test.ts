import { mkdtemp, mkdir, unlink, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { deletePathMapEntry, lookupPathMapByPath, upsertPathMapEntry } from "../crypto/shred.js";
import { withVaultWriteLock } from "../vault/utils.js";
import { lintVaultOkf, migrateVaultToOkfV02, queryVaultOkf } from "./vault-ops.js";

describe("OKF vault-ops", () => {
  it("migrates legacy notes to okf 0.2 and lints/query them", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-okf-"));
    const mem = join(root, "Memory");
    await mkdir(mem, { recursive: true });
    await writeFile(
      join(mem, "legacy.md"),
      `---
title: Legacy note
---

# Legacy note

body
`,
      "utf8"
    );
    await writeFile(
      join(mem, "decision.cqk"),
      `---
type: decision
title: Auth JWT
okf_version: "0.2"
status: current
correlation_id: sess-1
verified:
  by: human
  method: pr-review
worm_ref: sha256:abc
---

# Auth JWT
`,
      "utf8"
    );

    const migrated = await migrateVaultToOkfV02({ vault: root });
    expect(migrated.migrated).toBeGreaterThanOrEqual(1);
    expect(migrated.skippedPolicy).toBe(0);
    expect(migrated.skippedConcurrent).toBe(0);
    const legacy = await readFile(join(mem, "legacy.md"), "utf8");
    expect(legacy).toMatch(/okf_version/);
    expect(legacy).toMatch(/status:\s*"?current"?/);

    const lint = await lintVaultOkf({ vault: root, checkStale: true });
    expect(lint.scanned).toBeGreaterThanOrEqual(2);
    expect(lint.ok).toBe(true);

    const q = await queryVaultOkf({
      vault: root,
      filter: "verified.by == human AND type == decision",
    });
    expect(q.count).toBe(1);
    expect(q.rows[0]?.path).toContain("decision.cqk");
  });

  it("skips notes erased between scan and locked write (no path-map resurrection)", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-okf-race-"));
    const mem = join(root, "Memory");
    await mkdir(mem, { recursive: true });
    const rel = "Memory/race-erase.md";
    await writeFile(
      join(root, rel),
      `---
title: Race erase
---

body
`,
      "utf8"
    );
    await upsertPathMapEntry(root, { path: rel });

    // Hold the vault lock across migrate's scan → locked write gap. Migrate
    // loads the note while the file still exists, then blocks on the lock;
    // we delete note + path-map entry before releasing so the re-read skips.
    const holder = withVaultWriteLock(root, async () => {
      await new Promise((r) => setTimeout(r, 100));
      await unlink(join(root, rel));
      await deletePathMapEntry(root, rel);
    });
    await new Promise((r) => setTimeout(r, 20));
    const migrated = await migrateVaultToOkfV02({ vault: root });
    await holder;

    expect(migrated.skippedConcurrent).toBeGreaterThanOrEqual(1);
    expect(migrated.files).not.toContain(rel);
    expect(await lookupPathMapByPath(root, rel)).toBeUndefined();
  });

  it("CC2: skips policy notes during migrate and continues the walk", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-okf-policy-"));
    const mem = join(root, "Memory");
    const policyDir = join(mem, "panguard");
    await mkdir(policyDir, { recursive: true });
    await writeFile(
      join(mem, "legacy.md"),
      `---
title: Legacy note
---

body
`,
      "utf8"
    );
    await writeFile(
      join(policyDir, "rule.md"),
      `---
title: Policy rule needing migrate
type: panguard_rule
---

do not rewrite via migrate
`,
      "utf8"
    );

    const migrated = await migrateVaultToOkfV02({ vault: root });
    expect(migrated.ok).toBe(true);
    expect(migrated.migrated).toBeGreaterThanOrEqual(1);
    expect(migrated.skippedPolicy).toBeGreaterThanOrEqual(1);
    expect(migrated.skippedPolicyFiles?.some((p) => p.includes("panguard"))).toBe(true);

    const legacy = await readFile(join(mem, "legacy.md"), "utf8");
    expect(legacy).toMatch(/okf_version/);
    const policy = await readFile(join(policyDir, "rule.md"), "utf8");
    expect(policy).not.toMatch(/okf_version/);
    expect(policy).toContain("type: panguard_rule");
  });
});
