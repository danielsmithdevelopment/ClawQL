import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  applyBackupErasureTombstones,
  readBackupErasureTombstones,
  recordErasedNoteTombstone,
  recordErasedOrgTombstone,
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
});
