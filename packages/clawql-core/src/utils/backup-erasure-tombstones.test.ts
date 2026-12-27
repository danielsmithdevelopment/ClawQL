import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  BackupErasureTombstoneError,
  applyBackupErasureTombstones,
  assertOutOfBandErasureTombstonesPath,
  pruneExpiredErasureTombstones,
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

  describe("T35-3 deletion gaps, post-restore Vault destroy, sync bucket wipe, and tombstone TTL pruning", () => {
    async function startStubS3Server() {
      const objects = new Map<string, Buffer>();
      const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const pathParts = url.pathname.replace(/^\/+/, "").split("/");
        const key = pathParts.slice(1).map(decodeURIComponent).join("/");
        if (req.method === "GET" && url.searchParams.get("list-type") === "2") {
          const prefix = url.searchParams.get("prefix") ?? "";
          const keys = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
          const body =
            `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult>` +
            `<IsTruncated>false</IsTruncated>` +
            keys.map((k) => `<Contents><Key>${k}</Key></Contents>`).join("") +
            `</ListBucketResult>`;
          res.writeHead(200, { "content-type": "application/xml" });
          res.end(body);
          return;
        }
        if (req.method === "PUT") {
          const chunks: Buffer[] = [];
          req.on("data", (c) => chunks.push(Buffer.from(c)));
          req.on("end", () => {
            objects.set(key, Buffer.concat(chunks));
            res.writeHead(200);
            res.end();
          });
          return;
        }
        if (req.method === "GET") {
          const buf = objects.get(key);
          if (!buf) {
            res.writeHead(404);
            res.end();
            return;
          }
          res.writeHead(200, { "content-type": "application/octet-stream" });
          res.end(buf);
          return;
        }
        if (req.method === "DELETE") {
          objects.delete(key);
          res.writeHead(204);
          res.end();
          return;
        }
        res.writeHead(405);
        res.end();
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const address = server.address() as { port: number };
      return {
        endpoint: `http://127.0.0.1:${address.port}`,
        objects,
        close: () => new Promise<void>((resolve) => server.close(() => resolve())),
      };
    }

    it("scrubs all disk system-state gaps, SQLite pending_executions, derived DBs, and CLAWQL_SYNC_BUCKET while preserving sibling orgs", async () => {
      const root = await makeTempDir("clawql-t35-3-gaps-");
      const home = join(root, "home");
      const tombstonesPath = join(root, "tombstones.json");
      const syncStub = await startStubS3Server();

      try {
        // Seed erased org & sibling org across every previously gapped system store.
        await mkdir(join(home, "orgs", "org_gone", "Memory"), { recursive: true });
        await mkdir(join(home, "orgs", "org_keep", "Memory"), { recursive: true });
        await mkdir(join(home, "orgs", "org_keep", "lab"), { recursive: true });
        await mkdir(join(home, "Dashboard", "runner-channel-watch"), { recursive: true });
        await mkdir(join(home, "idp-archive", "org_gone", "objects", "obj1"), { recursive: true });
        await mkdir(join(home, "idp-archive", "org_keep", "objects", "obj2"), { recursive: true });
        await mkdir(join(home, "Payments", "credits-balances"), { recursive: true });
        await mkdir(join(home, "Payments", "credits-transfers"), { recursive: true });
        await mkdir(join(home, "Payments", "credits-history", "org_gone"), { recursive: true });
        await mkdir(join(home, "Payments", "credits-history", "org_keep"), { recursive: true });
        await mkdir(join(home, "Auth"), { recursive: true });

        await writeFile(
          join(home, "Dashboard", "runner-channel-watch", "rnr_1111111111111111.json"),
          JSON.stringify({ orgId: "org_gone", runnerId: "rnr_1111111111111111" })
        );
        await writeFile(
          join(home, "Dashboard", "runner-channel-watch", "rnr_2222222222222222.json"),
          JSON.stringify({ orgId: "org_keep", runnerId: "rnr_2222222222222222" })
        );
        await writeFile(
          join(home, "Dashboard", "agent-chat-automation-index.json"),
          JSON.stringify({
            version: 1,
            entries: [
              { tokenHash: "h_gone", orgId: "org_gone", automationId: "aut_1" },
              { tokenHash: "h_keep", orgId: "org_keep", automationId: "aut_2" },
            ],
          })
        );
        await writeFile(
          join(home, "idp-archive", "org_gone", "objects", "obj1", "extracted.md"),
          "SENSITIVE_IDP_TEXT"
        );
        await writeFile(
          join(home, "idp-archive", "org_keep", "objects", "obj2", "extracted.md"),
          "KEEP_IDP_TEXT"
        );
        await writeFile(join(home, "Payments", "credits-balances", "org_gone.json"), "{}");
        await writeFile(join(home, "Payments", "credits-transfers", "org_gone.json"), "{}");
        await writeFile(
          join(home, "Payments", "credits-history", "org_gone", "2026-12.json"),
          "{}"
        );
        await writeFile(
          join(home, "Payments", "credits-history", "org_keep", "2026-12.json"),
          "{}"
        );
        await writeFile(
          join(home, "Payments", "org-team-invites.json"),
          JSON.stringify({
            version: 1,
            invites: {
              inv_gone: { inviteId: "inv_gone", orgId: "org_gone", email: "pending@gone.example" },
              inv_keep: { inviteId: "inv_keep", orgId: "org_keep", email: "pending@keep.example" },
            },
          })
        );
        await writeFile(
          join(home, "Payments", "usage.json"),
          JSON.stringify({
            records: [
              { tenantId: "org_gone", month: "2026-12", inferenceCalls: 42 },
              { tenantId: "org_keep", month: "2026-12", inferenceCalls: 7 },
            ],
            memoryStoredMb: { org_gone: 120, org_keep: 15 },
          })
        );
        await writeFile(
          join(home, "Payments", "cancelled-org-reminder-claims.json"),
          JSON.stringify({
            version: 1,
            claims: {
              "org_gone:1700000000:1": { claimedAtUnix: 1700000001, pid: 1, sent: true },
              "org_keep:1700000000:1": { claimedAtUnix: 1700000001, pid: 1, sent: true },
            },
          })
        );
        await writeFile(
          join(home, "Auth", "account-deletion-jobs.json"),
          JSON.stringify({
            version: 1,
            jobs: [
              {
                jobId: "adj_gone",
                status: "completed",
                orgIds: ["org_gone"],
                stripeCustomerIds: ["cus_gone_pii"],
                supabaseSubjects: ["sub_gone_pii"],
                email: "owner@gone.example",
                createdAt: "2026-12-20T00:00:00.000Z",
                updatedAt: "2026-12-20T00:01:00.000Z",
              },
              {
                jobId: "adj_keep",
                status: "completed",
                orgIds: ["org_keep"],
                stripeCustomerIds: ["cus_keep"],
                supabaseSubjects: ["sub_keep"],
                createdAt: "2026-12-20T00:00:00.000Z",
                updatedAt: "2026-12-20T00:01:00.000Z",
              },
            ],
          })
        );

        // Seed SQLite pending_executions for both orgs.
        const req = createRequire(import.meta.url);
        const { DatabaseSync } = req("node:sqlite") as {
          DatabaseSync: new (path: string) => {
            exec(sql: string): void;
            prepare(sql: string): {
              run(...args: unknown[]): unknown;
              all(...args: unknown[]): Array<{ execution_id: string; org_id: string }>;
            };
            close(): void;
          };
        };
        const db = new DatabaseSync(join(home, "pending-executions.sqlite"));
        db.exec(
          `CREATE TABLE pending_executions (execution_id TEXT PRIMARY KEY, org_id TEXT NOT NULL, status TEXT NOT NULL)`
        );
        db.prepare(`INSERT INTO pending_executions VALUES (?, ?, ?)`).run(
          "exec_gone",
          "org_gone",
          "pending"
        );
        db.prepare(`INSERT INTO pending_executions VALUES (?, ?, ?)`).run(
          "exec_keep",
          "org_keep",
          "pending"
        );
        db.close();

        // Seed derived local DBs inside surviving org_keep for note replay test.
        await writeFile(join(home, "orgs", "org_keep", "Memory", "secret.md"), "SECRET_NOTE");
        await writeFile(join(home, "orgs", "org_keep", "ontology.db"), "stale-ontology");
        await writeFile(join(home, "orgs", "org_keep", "ontology.db-wal"), "stale-wal");
        await writeFile(join(home, "orgs", "org_keep", "schedule.db"), "stale-schedule");
        await writeFile(join(home, "orgs", "org_keep", "lab", "matters.duckdb"), "stale-duck");

        // Seed CLAWQL_SYNC_BUCKET stub with org_gone & org_keep objects.
        syncStub.objects.set("org_gone/Memory/note.md", Buffer.from("gone-sync"));
        syncStub.objects.set("orgs/org_gone/.clawql/sync/manifest.v1.json", Buffer.from("{}"));
        syncStub.objects.set("org_keep/Memory/keep.md", Buffer.from("keep-sync"));

        const replayEnv: NodeJS.ProcessEnv = {
          CLAWQL_HOME: home,
          CLAWQL_ERASURE_TOMBSTONES_PATH: tombstonesPath,
          CLAWQL_SYNC_BUCKET: "team-sync",
          CLAWQL_SYNC_ENDPOINT: syncStub.endpoint,
          CLAWQL_SYNC_ACCESS_KEY_ID: "test-key",
          CLAWQL_SYNC_SECRET_ACCESS_KEY: "test-secret",
          CLAWQL_SYNC_FORCE_PATH_STYLE: "1",
        };

        await recordErasedOrgTombstone({ orgId: "org_gone", env: replayEnv });
        await recordErasedNoteTombstone({
          orgId: "org_keep",
          notePath: "Memory/secret.md",
          env: replayEnv,
        });

        const report = await applyBackupErasureTombstones({
          tombstonesPath,
          targetHome: home,
          env: replayEnv,
        });

        expect(report.pendingExecutionsDeleted).toBe(1);
        expect(report.syncBucketKeysDeleted).toHaveLength(2);
        expect(syncStub.objects.has("org_gone/Memory/note.md")).toBe(false);
        expect(syncStub.objects.has("orgs/org_gone/.clawql/sync/manifest.v1.json")).toBe(false);
        expect(syncStub.objects.has("org_keep/Memory/keep.md")).toBe(true);

        expect(
          await exists(join(home, "Dashboard", "runner-channel-watch", "rnr_1111111111111111.json"))
        ).toBe(false);
        expect(
          await exists(join(home, "Dashboard", "runner-channel-watch", "rnr_2222222222222222.json"))
        ).toBe(true);
        expect(await exists(join(home, "idp-archive", "org_gone"))).toBe(false);
        expect(await exists(join(home, "idp-archive", "org_keep"))).toBe(true);

        const autoIdx = JSON.parse(
          await readFile(join(home, "Dashboard", "agent-chat-automation-index.json"), "utf8")
        ) as { entries: Array<{ orgId: string }> };
        expect(autoIdx.entries.map((e) => e.orgId)).toEqual(["org_keep"]);

        const invites = JSON.parse(
          await readFile(join(home, "Payments", "org-team-invites.json"), "utf8")
        ) as { invites: Record<string, { email: string }> };
        expect(Object.keys(invites.invites)).toEqual(["inv_keep"]);

        const usage = JSON.parse(await readFile(join(home, "Payments", "usage.json"), "utf8")) as {
          records: Array<{ tenantId: string }>;
          memoryStoredMb: Record<string, number>;
        };
        expect(usage.records.map((r) => r.tenantId)).toEqual(["org_keep"]);
        expect(usage.memoryStoredMb).toEqual({ org_keep: 15 });

        const claims = JSON.parse(
          await readFile(join(home, "Payments", "cancelled-org-reminder-claims.json"), "utf8")
        ) as { claims: Record<string, unknown> };
        expect(Object.keys(claims.claims)).toEqual(["org_keep:1700000000:1"]);

        const delJobs = JSON.parse(
          await readFile(join(home, "Auth", "account-deletion-jobs.json"), "utf8")
        ) as { jobs: Array<Record<string, unknown>> };
        const goneJob = delJobs.jobs.find((j) => j.jobId === "adj_gone")!;
        expect(goneJob.stripeCustomerIds).toEqual([]);
        expect(goneJob.supabaseSubjects).toEqual([]);
        expect("email" in goneJob).toBe(false);
        expect(goneJob.status).toBe("completed");
        const keepJob = delJobs.jobs.find((j) => j.jobId === "adj_keep")!;
        expect(keepJob.stripeCustomerIds).toEqual(["cus_keep"]);

        // SQLite pending_executions kept only org_keep.
        const checkDb = new DatabaseSync(join(home, "pending-executions.sqlite"));
        const remainingPending = checkDb
          .prepare(`SELECT execution_id, org_id FROM pending_executions`)
          .all();
        checkDb.close();
        expect(remainingPending).toEqual([{ execution_id: "exec_keep", org_id: "org_keep" }]);

        // Rebuildable derived index caches on note replay were removed, while live
        // company databases (schedule.db & lab/matters.duckdb) are preserved on single-note replay!
        expect(await exists(join(home, "orgs", "org_keep", "ontology.db"))).toBe(false);
        expect(await exists(join(home, "orgs", "org_keep", "ontology.db-wal"))).toBe(false);
        expect(await exists(join(home, "orgs", "org_keep", "schedule.db"))).toBe(true);
        expect(await exists(join(home, "orgs", "org_keep", "lab", "matters.duckdb"))).toBe(true);
      } finally {
        await syncStub.close();
      }
    });

    it("destroys Vault connection-secrets on post-restore replay (204 & 404 ok, 500 fails closed, skips pre-backup tombstones)", async () => {
      const root = await makeTempDir("clawql-t35-3-vault-restore-");
      const home = join(root, "home");
      const tombstonesPath = join(root, "tombstones.json");
      const destroyedPaths: string[] = [];
      let failNextWith500 = false;

      const vaultServer = createServer((req: IncomingMessage, res: ServerResponse) => {
        if (req.headers["x-vault-token"] === "test-vault-tok") {
          if (req.method === "DELETE") {
            destroyedPaths.push(req.url ?? "");
            if (failNextWith500) {
              res.writeHead(500);
              res.end("vault internal error");
              return;
            }
            if ((req.url ?? "").includes("org_already_gone")) {
              res.writeHead(404);
              res.end();
              return;
            }
            res.writeHead(204);
            res.end();
            return;
          }
          if (req.method === "GET") {
            // Vault KV v2 returns 404 on metadata GET after DELETE confirms the key is gone.
            res.writeHead(404);
            res.end();
            return;
          }
        }
        res.writeHead(403);
        res.end();
      });
      await new Promise<void>((resolve) => vaultServer.listen(0, "127.0.0.1", () => resolve()));
      const addr = vaultServer.address() as { port: number };
      const vaultEnv: NodeJS.ProcessEnv = {
        CLAWQL_HOME: home,
        CLAWQL_ERASURE_TOMBSTONES_PATH: tombstonesPath,
        VAULT_ADDR: `http://127.0.0.1:${addr.port}`,
        VAULT_TOKEN: "test-vault-tok",
      };

      try {
        await recordErasedOrgTombstone({
          orgId: "org_pre_backup",
          erasedAt: "2026-12-01T00:00:00.000Z",
          env: vaultEnv,
        });
        await recordErasedOrgTombstone({
          orgId: "org_post_backup",
          erasedAt: "2026-12-10T00:00:00.000Z",
          env: vaultEnv,
        });
        await recordErasedOrgTombstone({
          orgId: "org_already_gone",
          erasedAt: "2026-12-11T00:00:00.000Z",
          env: vaultEnv,
        });

        const report = await applyBackupErasureTombstones({
          tombstonesPath,
          targetHome: home,
          backupCreatedAt: "2026-12-05T00:00:00.000Z",
          env: vaultEnv,
        });
        expect(report.vaultEnabled).toBe(true);
        expect(report.vaultSecretsDestroyed).toEqual(["org_post_backup", "org_already_gone"]);
        expect(report.vaultAuditKeysDestroyed).toEqual(["org_post_backup", "org_already_gone"]);
        expect(destroyedPaths).toContain(
          "/v1/secret/metadata/clawql/orgs/org_post_backup/connection-secrets"
        );
        expect(destroyedPaths).toContain(
          "/v1/secret/metadata/clawql/orgs/org_already_gone/connection-secrets"
        );
        expect(destroyedPaths).toContain(
          "/v1/secret/metadata/clawql/orgs/org_post_backup/audit-key"
        );
        expect(destroyedPaths).not.toContain(
          "/v1/secret/metadata/clawql/orgs/org_pre_backup/connection-secrets"
        );

        // Real Vault error (HTTP 500) must fail closed.
        failNextWith500 = true;
        await expect(
          applyBackupErasureTombstones({
            tombstonesPath,
            targetHome: home,
            backupCreatedAt: "2026-12-05T00:00:00.000Z",
            env: vaultEnv,
          })
        ).rejects.toThrow(/Vault post-restore destroy failed.*HTTP 500/);

        // Review Fix 5: VAULT_ADDR set with missing token/auth MUST fail closed (never silently skip!).
        failNextWith500 = false;
        await expect(
          applyBackupErasureTombstones({
            tombstonesPath,
            targetHome: home,
            backupCreatedAt: "2026-12-05T00:00:00.000Z",
            env: {
              CLAWQL_HOME: home,
              CLAWQL_ERASURE_TOMBSTONES_PATH: tombstonesPath,
              VAULT_ADDR: `http://127.0.0.1:${addr.port}`,
            },
          })
        ).rejects.toThrow(/VAULT_TOKEN is missing|refusing to skip Vault secret destruction/i);
      } finally {
        await new Promise<void>((resolve) => vaultServer.close(() => resolve()));
      }
    });

    it("prunes erasure tombstones older than 42 days (35d backup + 7d grace) while keeping younger tombstones across PVC and S3/R2 bucket", async () => {
      const root = await makeTempDir("clawql-t35-3-ttl-prune-");
      const tombstonesPath = join(root, "tombstones.enc.json");
      const bucketStub = await startStubS3Server();
      const nowMs = Date.parse("2026-12-27T12:00:00.000Z");
      const oldIso = new Date(nowMs - 45 * 86_400_000).toISOString(); // > 42d -> PRUNED
      const boundaryKeptIso = new Date(nowMs - 41 * 86_400_000).toISOString(); // < 42d -> KEPT
      const recentIso = new Date(nowMs - 5 * 86_400_000).toISOString(); // < 42d -> KEPT

      const env: NodeJS.ProcessEnv = {
        CLAWQL_ERASURE_TOMBSTONES_PATH: tombstonesPath,
        CLAWQL_ERASURE_TOMBSTONES_KEY: "test-ttl-enc-key",
        CLAWQL_BACKUP_BUCKET: "clawql-backups-test",
        CLAWQL_BACKUP_ENDPOINT: bucketStub.endpoint,
        CLAWQL_BACKUP_ACCESS_KEY_ID: "bk-id",
        CLAWQL_BACKUP_SECRET_ACCESS_KEY: "bk-secret",
        CLAWQL_BACKUP_FORCE_PATH_STYLE: "1",
      };

      try {
        await recordErasedOrgTombstone({ orgId: "org_old_45d", erasedAt: oldIso, env });
        await recordErasedOrgTombstone({
          orgId: "org_keep_41d",
          erasedAt: boundaryKeptIso,
          env,
        });
        await recordErasedNoteTombstone({
          orgId: "org_keep_recent",
          notePath: "Memory/recent.md",
          erasedAt: recentIso,
          env,
        });

        expect(bucketStub.objects.size).toBe(3);

        const pruned = await pruneExpiredErasureTombstones({
          tombstonesPath,
          maxBackupRetentionDays: 35,
          graceDays: 7,
          nowMs,
          env,
        });

        expect(pruned.totalRetentionDays).toBe(42);
        expect(pruned.localPruned).toBe(1);
        expect(pruned.localKept).toBe(2);
        expect(pruned.bucketObjectsPruned).toBe(1);
        expect(pruned.bucketObjectsKept).toBe(2);
        expect(bucketStub.objects.size).toBe(2);

        const after = await readBackupErasureTombstones({ tombstonesPath, env });
        expect(after.entries.map((e) => (e.kind === "org" ? e.orgId : e.notePath)).sort()).toEqual([
          "Memory/recent.md",
          "org_keep_41d",
        ]);
      } finally {
        await bucketStub.close();
      }
    });
  });
});
