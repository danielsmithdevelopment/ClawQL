import { mkdtemp, mkdir, unlink, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CRYPTO_SHRED_MARKER,
  deletePathMapEntry,
  lookupPathMapByPath,
  upsertPathMapEntry,
} from "../crypto/shred.js";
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
    expect(migrated.skippedEncrypted).toBe(0);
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

  it("deterministically skips notes erased between scan and locked write (no path-map resurrection)", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-okf-race-erase-"));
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

    const migrated = await migrateVaultToOkfV02({
      vault: root,
      beforeMigrateLock: async ({ rel: lockedRel }) => {
        expect(lockedRel).toBe(rel);
        await unlink(join(root, rel));
        await deletePathMapEntry(root, rel);
      },
    });

    expect(migrated.skippedConcurrent).toBe(1);
    expect(migrated.migrated).toBe(0);
    expect(migrated.files).not.toContain(rel);
    expect(await lookupPathMapByPath(root, rel)).toBeUndefined();
  });

  it("deterministically skips notes changed between scan and locked write (no path-map upsert)", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-okf-race-change-"));
    const mem = join(root, "Memory");
    await mkdir(mem, { recursive: true });
    const rel = "Memory/race-change.md";
    const original = `---
title: Race change
---

body
`;
    await writeFile(join(root, rel), original, "utf8");

    const migrated = await migrateVaultToOkfV02({
      vault: root,
      beforeMigrateLock: async ({ rel: lockedRel, scannedText }) => {
        expect(lockedRel).toBe(rel);
        expect(scannedText).toBe(original);
        await writeFile(
          join(root, rel),
          `---
title: Race change
---

edited concurrently
`,
          "utf8"
        );
      },
    });

    expect(migrated.skippedConcurrent).toBe(1);
    expect(migrated.migrated).toBe(0);
    expect(migrated.files).not.toContain(rel);
    expect(await lookupPathMapByPath(root, rel)).toBeUndefined();
    const onDisk = await readFile(join(root, rel), "utf8");
    expect(onDisk).toContain("edited concurrently");
    expect(onDisk).not.toMatch(/okf_version/);
  });

  it("skips notes that are already crypto-shred encrypted", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-okf-enc-"));
    const mem = join(root, "Memory");
    await mkdir(mem, { recursive: true });
    const envelope = `---
clawql_crypto: v1
note_id: 11111111-2222-3333-4444-555555555555
content_hash: sha256:deadbeef
---

${CRYPTO_SHRED_MARKER}AAAAAAAAAAAAAAAAAAAAAA==
`;
    await writeFile(join(mem, "sealed.md"), envelope, "utf8");
    await writeFile(
      join(mem, "legacy.md"),
      `---
title: Plain legacy
---

body
`,
      "utf8"
    );

    const migrated = await migrateVaultToOkfV02({ vault: root });
    expect(migrated.ok).toBe(true);
    expect(migrated.skippedEncrypted).toBe(1);
    expect(migrated.migrated).toBeGreaterThanOrEqual(1);
    expect(migrated.files).not.toContain("Memory/sealed.md");

    const sealed = await readFile(join(mem, "sealed.md"), "utf8");
    expect(sealed).toBe(envelope);
    expect(sealed).toContain(CRYPTO_SHRED_MARKER);
    expect(sealed).not.toMatch(/okf_version/);

    const legacy = await readFile(join(mem, "legacy.md"), "utf8");
    expect(legacy).toMatch(/okf_version/);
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
