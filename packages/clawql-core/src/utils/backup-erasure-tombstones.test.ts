import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  BackupErasureTombstoneError,
  applyBackupErasureTombstones,
  assertOutOfBandErasureTombstonesPath,
  readBackupErasureTombstones,
  recordErasedNoteTombstone,
  recordErasedOrgTombstone,
  removeDiskTerminalCleanupIndexForOrg,
} from "./backup-erasure-tombstones.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("backup erasure tombstones store & file-mode post-restore replay", () => {
  it("encrypts tombstones at rest with AES-256-GCM and rejects wrong key or tampering", async () => {
    const dir = await makeTempDir("clawql-tomb-enc-");
    const storePath = join(dir, "erasure-tombstones.enc.json");
    const env: NodeJS.ProcessEnv = {
      CLAWQL_ERASURE_TOMBSTONES_PATH: storePath,
      CLAWQL_ERASURE_TOMBSTONES_KEY: "super-secret-tombstone-key-32bytes!",
    };

    await recordErasedOrgTombstone({
      orgId: "org_secret_alpha",
      deletionRef: "del_123",
      reason: "org_delete",
      env,
    });
    await recordErasedNoteTombstone({
      orgId: "org_keep_beta",
      notePath: "Memory/uploads/private-brief.md",
      pathId: "pid_abc",
      contentHash: "a".repeat(64),
      reason: "memory_erase",
      env,
    });

    const rawOnDisk = await readFile(storePath, "utf8");
    expect(rawOnDisk).toContain("clawql-tombstones-enc-v1");
    expect(rawOnDisk).not.toContain("org_secret_alpha");
    expect(rawOnDisk).not.toContain("private-brief.md");

    const loaded = await readBackupErasureTombstones({ env });
    expect(loaded.entries).toHaveLength(2);
    expect(loaded.entries.some((e) => e.kind === "org" && e.orgId === "org_secret_alpha")).toBe(
      true
    );
    expect(
      loaded.entries.some(
        (e) =>
          e.kind === "note" &&
          e.orgId === "org_keep_beta" &&
          e.notePath === "Memory/uploads/private-brief.md"
      )
    ).toBe(true);

    // Wrong key fails closed
    await expect(
      readBackupErasureTombstones({
        env: {
          CLAWQL_ERASURE_TOMBSTONES_PATH: storePath,
          CLAWQL_ERASURE_TOMBSTONES_KEY: "wrong-key",
        },
      })
    ).rejects.toThrow(/decrypt/i);

    // Missing key fails closed
    await expect(
      readBackupErasureTombstones({
        env: { CLAWQL_ERASURE_TOMBSTONES_PATH: storePath },
      })
    ).rejects.toThrow(/encrypted/i);

    // Tampered ciphertext fails closed
    const parsed = JSON.parse(rawOnDisk) as { ciphertext: string };
    const buf = Buffer.from(parsed.ciphertext, "base64");
    buf[0] = (buf[0] ?? 0) ^ 0xff;
    await writeFile(
      storePath,
      JSON.stringify({ ...parsed, ciphertext: buf.toString("base64") }),
      "utf8"
    );
    await expect(readBackupErasureTombstones({ env })).rejects.toThrow(/decrypt/i);
  });

  it("rejects path traversal in orgId and notePath", async () => {
    const dir = await makeTempDir("clawql-tomb-trav-");
    const env: NodeJS.ProcessEnv = {
      CLAWQL_ERASURE_TOMBSTONES_PATH: join(dir, "tombstones.json"),
    };

    await expect(recordErasedOrgTombstone({ orgId: "../escape", env })).rejects.toThrow();
    await expect(
      recordErasedNoteTombstone({ orgId: "org_ok", notePath: "../../etc/passwd", env })
    ).rejects.toThrow();
  });

  it("replays tombstones onto a restored pre-erasure CLAWQL_HOME and keeps deleted orgs/notes deleted", async () => {
    const dir = await makeTempDir("clawql-tomb-replay-");
    const restoredHome = join(dir, "restored-home");
    const tombstonesPath = join(dir, "out-of-band-tombstones.enc.json");
    const env: NodeJS.ProcessEnv = {
      CLAWQL_HOME: restoredHome,
      CLAWQL_ERASURE_TOMBSTONES_PATH: tombstonesPath,
      CLAWQL_ERASURE_TOMBSTONES_KEY: "replay-key-material",
    };

    // Simulate pre-erasure restored snapshot containing BOTH orgs + doomed note
    await mkdir(join(restoredHome, "orgs", "org_keep", "Memory", "uploads"), { recursive: true });
    await mkdir(join(restoredHome, "orgs", "org_keep", "Documents"), { recursive: true });
    await mkdir(join(restoredHome, "orgs", "org_keep", "Auth"), { recursive: true });
    await mkdir(join(restoredHome, "orgs", "org_gone", "Memory", "uploads"), { recursive: true });
    await mkdir(join(restoredHome, "orgs", "org_gone", "Documents"), { recursive: true });
    await mkdir(join(restoredHome, "agents", "registry", "orgs", "org_gone"), { recursive: true });
    await mkdir(join(restoredHome, "Payments"), { recursive: true });
    await mkdir(join(restoredHome, "Auth"), { recursive: true });

    await writeFile(
      join(restoredHome, "orgs", "org_keep", "Memory", "uploads", "kept.md"),
      "# Kept note\n",
      "utf8"
    );
    await writeFile(
      join(restoredHome, "orgs", "org_keep", "Documents", "kept.txt"),
      "kept doc\n",
      "utf8"
    );
    await writeFile(
      join(restoredHome, "orgs", "org_keep", "Memory", "uploads", "erased.md"),
      "# Erased note\n",
      "utf8"
    );
    await writeFile(
      join(restoredHome, "orgs", "org_keep", "Memory", "log.md"),
      "# Log\n- kept (`Memory/uploads/kept.md`)\n- erased (`Memory/uploads/erased.md`)\n",
      "utf8"
    );
    await writeFile(
      join(restoredHome, "orgs", "org_keep", "Auth", "memory-uploads.json"),
      JSON.stringify({
        version: 1,
        uploads: [
          { id: "Memory/uploads/kept.md", notePath: "Memory/uploads/kept.md", erased: false },
          { id: "Memory/uploads/erased.md", notePath: "Memory/uploads/erased.md", erased: false },
        ],
      }),
      "utf8"
    );
    await writeFile(
      join(restoredHome, "orgs", "org_gone", "Memory", "uploads", "secret.md"),
      "deleted customer data\n",
      "utf8"
    );
    await writeFile(
      join(restoredHome, "agents", "registry", "orgs", "org_gone", "instances.json"),
      JSON.stringify({ version: 1, instances: [] }),
      "utf8"
    );
    await writeFile(
      join(restoredHome, "Payments", "org-credits.json"),
      JSON.stringify({
        version: 1,
        orgs: { org_keep: { orgId: "org_keep" }, org_gone: { orgId: "org_gone" } },
      }),
      "utf8"
    );
    await writeFile(
      join(restoredHome, "Auth", "identities.json"),
      JSON.stringify({
        version: 1,
        users: [{ userId: "u1", orgIds: ["org_keep", "org_gone"] }],
      }),
      "utf8"
    );

    // Record out-of-band tombstones (from post-backup erasures)
    await recordErasedOrgTombstone({ orgId: "org_gone", deletionRef: "del_1", env });
    await recordErasedNoteTombstone({
      orgId: "org_keep",
      notePath: "Memory/uploads/erased.md",
      pathId: "pid_erased",
      contentHash: "b".repeat(64),
      env,
    });

    const report = await applyBackupErasureTombstones({
      tombstonesPath,
      targetHome: restoredHome,
      env,
    });

    expect(report.erasedOrgsApplied).toEqual(["org_gone"]);
    expect(report.erasedNotesApplied).toEqual([
      { orgId: "org_keep", notePath: "Memory/uploads/erased.md" },
    ]);
    expect(await exists(join(restoredHome, "orgs", "org_gone"))).toBe(false);
    expect(await exists(join(restoredHome, "agents", "registry", "orgs", "org_gone"))).toBe(false);
    expect(
      await exists(join(restoredHome, "orgs", "org_keep", "Memory", "uploads", "erased.md"))
    ).toBe(false);
    expect(
      await exists(join(restoredHome, "orgs", "org_keep", "Memory", "uploads", "kept.md"))
    ).toBe(true);
    expect(await exists(join(restoredHome, "orgs", "org_keep", "Documents", "kept.txt"))).toBe(
      true
    );

    const logAfter = await readFile(
      join(restoredHome, "orgs", "org_keep", "Memory", "log.md"),
      "utf8"
    );
    expect(logAfter).toContain("Memory/uploads/kept.md");
    expect(logAfter).not.toContain("Memory/uploads/erased.md");

    const creditsAfter = JSON.parse(
      await readFile(join(restoredHome, "Payments", "org-credits.json"), "utf8")
    ) as { orgs: Record<string, unknown> };
    expect(creditsAfter.orgs.org_keep).toBeDefined();
    expect(creditsAfter.orgs.org_gone).toBeUndefined();

    const idAfter = JSON.parse(
      await readFile(join(restoredHome, "Auth", "identities.json"), "utf8")
    ) as { users: Array<{ orgIds: string[] }> };
    expect(idAfter.users[0]?.orgIds).toEqual(["org_keep"]);

    // Idempotent second replay
    const second = await applyBackupErasureTombstones({
      tombstonesPath,
      targetHome: restoredHome,
      env,
    });
    expect(second.diskPathsRemoved).toEqual([]);
  });

  it("timestamp-scoped replay preserves a live note recreated after an earlier erasure when restoring a newer backup, while still deleting it on an older backup", async () => {
    const dir = await makeTempDir("clawql-tomb-ts-");
    const tombstonesPath = join(dir, "tombstones.enc.json");
    const baseEnv: NodeJS.ProcessEnv = {
      CLAWQL_ERASURE_TOMBSTONES_PATH: tombstonesPath,
      CLAWQL_ERASURE_TOMBSTONES_KEY: "timestamp-scope-key",
    };

    const tBackupA = "2026-12-26T10:00:00.000Z";
    const tErase = "2026-12-26T11:00:00.000Z";
    const tBackupB = "2026-12-26T12:00:00.000Z";

    // Erase summary.md at T1 (11:00Z)
    await recordErasedNoteTombstone({
      orgId: "org_acme",
      notePath: "Memory/uploads/summary.md",
      erasedAt: tErase,
      env: baseEnv,
    });

    // Scenario 1: User creates a NEW live summary.md, takes Backup B (12:00Z), and restores Backup B.
    const restoredB = join(dir, "restored-backup-b");
    await mkdir(join(restoredB, "orgs", "org_acme", "Memory", "uploads"), { recursive: true });
    const summaryB = join(restoredB, "orgs", "org_acme", "Memory", "uploads", "summary.md");
    await writeFile(summaryB, "# Brand new live summary created after erasure\n", "utf8");

    const reportB = await applyBackupErasureTombstones({
      tombstonesPath,
      targetHome: restoredB,
      backupCreatedAt: tBackupB,
      env: { ...baseEnv, CLAWQL_HOME: restoredB },
    });
    expect(reportB.backupCreatedAt).toBe(tBackupB);
    expect(reportB.skippedPriorToBackupCount).toBe(1);
    expect(reportB.erasedNotesApplied).toEqual([]);
    expect(await exists(summaryB)).toBe(true);
    expect(await readFile(summaryB, "utf8")).toBe(
      "# Brand new live summary created after erasure\n"
    );

    // Scenario 2: Restore earlier Backup A (10:00Z, taken BEFORE the 11:00Z erasure).
    const restoredA = join(dir, "restored-backup-a");
    await mkdir(join(restoredA, "orgs", "org_acme", "Memory", "uploads"), { recursive: true });
    const summaryA = join(restoredA, "orgs", "org_acme", "Memory", "uploads", "summary.md");
    await writeFile(summaryA, "# Old pre-erasure summary that must stay deleted\n", "utf8");

    const reportA = await applyBackupErasureTombstones({
      tombstonesPath,
      targetHome: restoredA,
      backupCreatedAt: tBackupA,
      env: { ...baseEnv, CLAWQL_HOME: restoredA },
    });
    expect(reportA.backupCreatedAt).toBe(tBackupA);
    expect(reportA.skippedPriorToBackupCount).toBe(0);
    expect(reportA.erasedNotesApplied).toEqual([
      { orgId: "org_acme", notePath: "Memory/uploads/summary.md", originalRelPath: undefined },
    ]);
    expect(await exists(summaryA)).toBe(false);
  });

  it("removes unreferenced Documents/<sha256>.pdf originals on note replay while keeping shared referenced originals", async () => {
    const dir = await makeTempDir("clawql-tomb-orig-");
    const restoredHome = join(dir, "restored-home");
    const tombstonesPath = join(dir, "tombstones.json");
    const env: NodeJS.ProcessEnv = {
      CLAWQL_HOME: restoredHome,
      CLAWQL_ERASURE_TOMBSTONES_PATH: tombstonesPath,
    };

    const unrefSha = "1111111111111111111111111111111111111111111111111111111111111111";
    const sharedSha = "2222222222222222222222222222222222222222222222222222222222222222";
    const unrefOrig = `Documents/${unrefSha}.pdf`;
    const sharedOrig = `Documents/${sharedSha}.pdf`;
    const unrefPagesDir = `Documents/pages/${unrefSha}`;
    const sharedPagesDir = `Documents/pages/${sharedSha}`;

    await mkdir(join(restoredHome, "orgs", "org_docs", "Memory", "uploads"), { recursive: true });
    await mkdir(join(restoredHome, "orgs", "org_docs", "Documents"), { recursive: true });
    await mkdir(join(restoredHome, "orgs", "org_docs", unrefPagesDir), { recursive: true });
    await mkdir(join(restoredHome, "orgs", "org_docs", sharedPagesDir), { recursive: true });
    await mkdir(join(restoredHome, "orgs", "org_docs", "Auth"), { recursive: true });

    await writeFile(
      join(restoredHome, "orgs", "org_docs", "Memory", "uploads", "solo.md"),
      "# solo\n",
      "utf8"
    );
    await writeFile(join(restoredHome, "orgs", "org_docs", unrefOrig), "%PDF solo\n", "utf8");
    await writeFile(
      join(restoredHome, "orgs", "org_docs", unrefPagesDir, "page-1.png"),
      "PNG_UNREF_PAGE",
      "utf8"
    );
    await writeFile(
      join(restoredHome, "orgs", "org_docs", "Memory", "uploads", "shared-a.md"),
      "# shared a\n",
      "utf8"
    );
    await writeFile(
      join(restoredHome, "orgs", "org_docs", "Memory", "uploads", "shared-b.md"),
      "# shared b\n",
      "utf8"
    );
    await writeFile(join(restoredHome, "orgs", "org_docs", sharedOrig), "%PDF shared\n", "utf8");
    await writeFile(
      join(restoredHome, "orgs", "org_docs", sharedPagesDir, "page-1.png"),
      "PNG_SHARED_PAGE",
      "utf8"
    );
    await writeFile(
      join(restoredHome, "orgs", "org_docs", "Auth", "memory-uploads.json"),
      JSON.stringify({
        version: 1,
        uploads: [
          {
            id: "Memory/uploads/solo.md",
            notePath: "Memory/uploads/solo.md",
            originalRelPath: unrefOrig,
            erased: false,
          },
          {
            id: "Memory/uploads/shared-a.md",
            notePath: "Memory/uploads/shared-a.md",
            originalRelPath: sharedOrig,
            erased: false,
          },
          {
            id: "Memory/uploads/shared-b.md",
            notePath: "Memory/uploads/shared-b.md",
            originalRelPath: sharedOrig,
            erased: false,
          },
        ],
      }),
      "utf8"
    );

    await recordErasedNoteTombstone({
      orgId: "org_docs",
      notePath: "Memory/uploads/solo.md",
      originalRelPath: unrefOrig,
      env,
    });
    await recordErasedNoteTombstone({
      orgId: "org_docs",
      notePath: "Memory/uploads/shared-a.md",
      originalRelPath: sharedOrig,
      env,
    });

    const report = await applyBackupErasureTombstones({
      tombstonesPath,
      targetHome: restoredHome,
      env,
    });

    expect(
      await exists(join(restoredHome, "orgs", "org_docs", "Memory", "uploads", "solo.md"))
    ).toBe(false);
    expect(await exists(join(restoredHome, "orgs", "org_docs", unrefOrig))).toBe(false);
    expect(await exists(join(restoredHome, "orgs", "org_docs", unrefPagesDir))).toBe(false);
    expect(report.originalsRemoved).toContain(join(restoredHome, "orgs", "org_docs", unrefOrig));
    expect(report.pageDirsRemoved).toContain(join(restoredHome, "orgs", "org_docs", unrefPagesDir));
    // shared-b still references sharedOrig, so sharedOrig and its Documents/pages/ must remain intact
    expect(
      await exists(join(restoredHome, "orgs", "org_docs", "Memory", "uploads", "shared-a.md"))
    ).toBe(false);
    expect(
      await exists(join(restoredHome, "orgs", "org_docs", "Memory", "uploads", "shared-b.md"))
    ).toBe(true);
    expect(await exists(join(restoredHome, "orgs", "org_docs", sharedOrig))).toBe(true);
    expect(await exists(join(restoredHome, "orgs", "org_docs", sharedPagesDir, "page-1.png"))).toBe(
      true
    );
  });

  it("refuses missing or inside-CLAWQL_HOME tombstones path in hosted startup guard", () => {
    expect(() => assertOutOfBandErasureTombstonesPath({ CLAWQL_HOME: "/app/.clawql" })).toThrow(
      /CLAWQL_ERASURE_TOMBSTONES_PATH/
    );

    expect(() =>
      assertOutOfBandErasureTombstonesPath({
        CLAWQL_HOME: "/app/.clawql",
        CLAWQL_ERASURE_TOMBSTONES_PATH: "/app/.clawql",
      })
    ).toThrow(/must not be inside CLAWQL_HOME/);

    expect(() =>
      assertOutOfBandErasureTombstonesPath({
        CLAWQL_HOME: "/app/.clawql",
        CLAWQL_ERASURE_TOMBSTONES_PATH: "/app/.clawql/.clawql/tombstones.json",
      })
    ).toThrow(/must not be inside CLAWQL_HOME/);

    expect(
      assertOutOfBandErasureTombstonesPath({
        CLAWQL_HOME: "/app/.clawql",
        CLAWQL_ERASURE_TOMBSTONES_PATH: "/var/lib/clawql-tombstones/tombstones.enc.json",
      })
    ).toBe("/var/lib/clawql-tombstones/tombstones.enc.json");
  });

  describe("removeDiskTerminalCleanupIndexForOrg error handling", () => {
    it("returns 0 cleanly when the cleanup index directory does not exist (ENOENT)", async () => {
      const home = await makeTempDir("clawql-t32-term-idx-missing-");
      const removed: string[] = [];
      const count = await removeDiskTerminalCleanupIndexForOrg(home, "org_gone", removed);
      expect(count).toBe(0);
      expect(removed).toEqual([]);
    });

    it("removes only the erased org's markers and keeps other orgs' markers intact", async () => {
      const home = await makeTempDir("clawql-t32-term-idx-ok-");
      const idxDir = join(home, "Dashboard", "agent-chat-terminal-cleanup-index");
      await mkdir(idxDir, { recursive: true });
      const gonePath = join(idxDir, "acs_gone.json");
      const keepPath = join(idxDir, "acs_keep.json");
      await writeFile(
        gonePath,
        JSON.stringify({ orgId: "org_gone", sessionId: "acs_gone" }),
        "utf8"
      );
      await writeFile(
        keepPath,
        JSON.stringify({ orgId: "org_keep", sessionId: "acs_keep" }),
        "utf8"
      );

      const removed: string[] = [];
      const count = await removeDiskTerminalCleanupIndexForOrg(home, "org_gone", removed);
      expect(count).toBe(1);
      expect(removed).toEqual([gonePath]);
      expect(await exists(gonePath)).toBe(false);
      expect(await exists(keepPath)).toBe(true);
    });

    it("reports non-ENOENT errors (EISDIR, corrupt JSON, ENOTDIR) instead of swallowing them", async () => {
      // 1. EISDIR: directory entry named *.json
      const homeIsDir = await makeTempDir("clawql-t32-term-idx-eisdir-");
      const idxDirIsDir = join(homeIsDir, "Dashboard", "agent-chat-terminal-cleanup-index");
      await mkdir(join(idxDirIsDir, "bad-entry.json"), { recursive: true });
      const erasablePath = join(idxDirIsDir, "acs_gone.json");
      await writeFile(
        erasablePath,
        JSON.stringify({ orgId: "org_gone", sessionId: "acs_gone" }),
        "utf8"
      );
      await expect(removeDiskTerminalCleanupIndexForOrg(homeIsDir, "org_gone")).rejects.toThrow(
        BackupErasureTombstoneError
      );
      // Other erasable markers were still removed before surfacing the failure.
      expect(await exists(erasablePath)).toBe(false);

      // 2. Corrupt JSON marker file
      const homeCorrupt = await makeTempDir("clawql-t32-term-idx-corrupt-");
      const idxDirCorrupt = join(homeCorrupt, "Dashboard", "agent-chat-terminal-cleanup-index");
      await mkdir(idxDirCorrupt, { recursive: true });
      await writeFile(join(idxDirCorrupt, "corrupt.json"), "{not-valid-json", "utf8");
      await expect(removeDiskTerminalCleanupIndexForOrg(homeCorrupt, "org_gone")).rejects.toThrow(
        /failed to clean 1 terminal cleanup index entry/
      );

      // 3. ENOTDIR: regular file where directory is expected
      const homeNotDir = await makeTempDir("clawql-t32-term-idx-enotdir-");
      await mkdir(join(homeNotDir, "Dashboard"), { recursive: true });
      await writeFile(
        join(homeNotDir, "Dashboard", "agent-chat-terminal-cleanup-index"),
        "x",
        "utf8"
      );
      await expect(removeDiskTerminalCleanupIndexForOrg(homeNotDir, "org_gone")).rejects.toThrow(
        /failed to read terminal cleanup index directory/
      );
    });

    it("fails loudly on unwritable directory (EACCES) so a failed delete never counts as done", async () => {
      if (process.getuid?.() === 0) return;
      const root = await makeTempDir("clawql-t32-term-idx-eacces-");
      const restoredHome = join(root, "home");
      const tombstonesPath = join(root, "tombstones.enc.json");
      const idxDir = join(restoredHome, "Dashboard", "agent-chat-terminal-cleanup-index");
      await mkdir(idxDir, { recursive: true });
      const markerPath = join(idxDir, "acs_locked.json");
      await writeFile(
        markerPath,
        JSON.stringify({ orgId: "org_locked", sessionId: "acs_locked" }),
        "utf8"
      );

      await recordErasedOrgTombstone({
        orgId: "org_locked",
        env: { CLAWQL_ERASURE_TOMBSTONES_PATH: tombstonesPath },
      });

      await chmod(idxDir, 0o500);
      try {
        await expect(
          removeDiskTerminalCleanupIndexForOrg(restoredHome, "org_locked")
        ).rejects.toThrow(/EACCES|permission denied/i);

        // Post-restore tombstone replay must also fail rather than count the deletion as done.
        await expect(
          applyBackupErasureTombstones({
            tombstonesPath,
            targetHome: restoredHome,
            env: { CLAWQL_HOME: restoredHome, CLAWQL_ERASURE_TOMBSTONES_PATH: tombstonesPath },
          })
        ).rejects.toThrow(/failed to remove erased org disk data/);
      } finally {
        await chmod(idxDir, 0o700);
      }
    });
  });
});
