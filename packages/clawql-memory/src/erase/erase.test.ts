/**
 * Full erase: vault + derived stores + crypto-shred; git/R2 history unreadable;
 * WORM pathId only; export deny-list updated.
 */

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { runMemoryIngest } from "../ingest/ingest.js";
import { memoryContentRecoverableFromStores, runMemoryErase } from "./erase.js";
import { openOntologyDb, withOntologyWriteLock } from "../ontology/ontology-db.js";
import { registerMemoryWormSink, type MemoryWormEvent } from "../okf/worm-events.js";
import { loadErasureDenyFile, loadErasureDenyHashes, sha256Hex } from "../crypto/shred.js";
import { readVaultFileRaw } from "../vault/utils.js";

const execFileAsync = promisify(execFile);

async function gitInit(vault: string): Promise<void> {
  await execFileAsync("git", ["-C", vault, "init"]);
  await execFileAsync("git", ["-C", vault, "config", "user.email", "erase-test@clawql.local"]);
  await execFileAsync("git", ["-C", vault, "config", "user.name", "Erase Test"]);
}

describe("runMemoryErase", () => {
  const saved: Record<string, string | undefined> = {};

  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  function stash(key: string): void {
    saved[key] = process.env[key];
  }

  it("crypto-shreds so git/R2 history cannot recover needle; WORM uses pathId; deny-list updated", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clawql-erase-"));
    await gitInit(dir);

    stash("CLAWQL_OBSIDIAN_VAULT_PATH");
    stash("CLAWQL_VECTOR_BACKEND");
    stash("CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY");
    stash("CLAWQL_MEMORY_DB");
    stash("CLAWQL_ONTOLOGY_DB");
    stash("CLAWQL_MEMORY_BACKEND");
    stash("CLAWQL_MEMORY_CRYPTO_SHRED");
    stash("CLAWQL_MEMORY_GIT_COMMIT_ON");
    stash("CLAWQL_MEMORY_GIT_PUSH_MODE");
    process.env.CLAWQL_OBSIDIAN_VAULT_PATH = dir;
    process.env.CLAWQL_VECTOR_BACKEND = "none";
    process.env.CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY = "1";
    process.env.CLAWQL_MEMORY_BACKEND = "git";
    process.env.CLAWQL_MEMORY_CRYPTO_SHRED = "1";
    process.env.CLAWQL_MEMORY_GIT_COMMIT_ON = "ingest";
    process.env.CLAWQL_MEMORY_GIT_PUSH_MODE = "off";
    delete process.env.CLAWQL_MEMORY_DB;
    delete process.env.CLAWQL_ONTOLOGY_DB;

    const needle = `SECRET_ERASURE_TOKEN_${Date.now()}`;
    const ingest = await runMemoryIngest({
      title: "Jane Doe Medical Leave",
      folder: "team",
      insights: `body with ${needle}`,
      type: "context",
    });
    expect(ingest.ok).toBe(true);
    const path = ingest.path!;
    expect(path).toBe("Memory/team/jane-doe-medical-leave.md");

    // Ciphertext on disk — needle must not appear in the working tree file bytes.
    const rawBefore = await readVaultFileRaw(dir, path);
    expect(rawBefore).toContain("CLAWQL_ENCRYPTED_V1:");
    expect(rawBefore).not.toContain(needle);

    // Seed an ontology row pointing at the note.
    await withOntologyWriteLock(dir, async () => {
      const handle = await openOntologyDb(dir);
      expect(handle).not.toBeNull();
      handle!.db.run(
        `INSERT INTO clients (id, name, short_name, industry, tier, vault_note_path)
         VALUES (?, ?, ?, ?, ?, ?)`,
        ["c-erase", "Erase Client", null, null, null, path]
      );
      await handle!.persist();
      handle!.close();
    });

    const before = await memoryContentRecoverableFromStores({
      vaultRoot: dir,
      path,
      needle,
    });
    expect(before.vault).toBe(true);
    expect(before.memoryDb).toBe(true);
    expect(before.ontology).toBe(true);
    // Crypto-shred: plaintext never entered git / R2 mirrors.
    expect(before.gitHistory).toBe(false);
    expect(before.r2Mirror).toBe(false);
    expect(before.keyDestroyed).toBe(false);

    const wormEvents: MemoryWormEvent[] = [];
    const unreg = registerMemoryWormSink((e) => {
      wormEvents.push(e);
    });

    const erased = await runMemoryErase({ path, correlationId: "erase-test" });
    unreg();
    expect(erased.ok).toBe(true);
    expect(erased.contentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(erased.pathId).toMatch(/^[a-f0-9]{32}$/);
    expect(erased.erased?.cryptoKey).toBe(true);
    expect(erased.erased?.pathMap).toBe(true);
    expect(erased.erased?.okfLog).toBe(true);
    expect(erased.erased?.indexPage).toBe(true);
    expect(erased.denyListUpdated).toBe(true);

    // C6: titles/paths must not remain in plaintext OKF catalog files.
    const logAfter = await readFile(join(dir, "Memory", "log.md"), "utf8");
    expect(logAfter).not.toContain("Jane Doe Medical Leave");
    expect(logAfter).not.toContain(path);
    expect(logAfter).toMatch(/\(erased\)/);
    const indexAfter = await readFile(join(dir, "Memory", "index.md"), "utf8");
    expect(indexAfter).not.toContain("Jane Doe Medical Leave");
    expect(indexAfter).not.toContain(path);
    expect(erased.exportNote).toMatch(/out of band/i);
    expect(erased.exportNote).toMatch(/erasure-deny/i);

    const after = await memoryContentRecoverableFromStores({
      vaultRoot: dir,
      path,
      needle,
    });
    expect(after.vault).toBe(false);
    expect(after.memoryDb).toBe(false);
    expect(after.ontology).toBe(false);
    expect(after.gitHistory).toBe(false);
    expect(after.r2Mirror).toBe(false);
    expect(after.keyDestroyed).toBe(true);

    // git log -S / show must not surface the needle (R2 mirror = history objects).
    const { stdout: pickaxe } = await execFileAsync(
      "git",
      ["-C", dir, "log", "-p", "--all", "-S", needle],
      { maxBuffer: 8 * 1024 * 1024 }
    );
    expect(pickaxe).not.toContain(needle);
    const { stdout: fullPatch } = await execFileAsync("git", ["-C", dir, "log", "-p", "--all"], {
      maxBuffer: 8 * 1024 * 1024,
    });
    expect(fullPatch).not.toContain(needle);
    expect(fullPatch).toContain("CLAWQL_ENCRYPTED_V1:");

    const retracted = wormEvents.find((e) => e.kind === "MEMORY_RETRACTED");
    expect(retracted).toBeTruthy();
    // Opaque pathId only — never the readable slug path (PII).
    expect(retracted!.path).toBeUndefined();
    expect(retracted!.pathId).toBe(erased.pathId);
    expect(retracted!.wormRef).toBe(`sha256:${erased.contentHash}`);
    const detail = retracted!.detail as { gitHistoryRetainsCiphertextOnly?: boolean };
    expect(detail.gitHistoryRetainsCiphertextOnly).toBe(true);
    const wormJson = JSON.stringify(retracted);
    expect(wormJson).not.toContain(needle);
    expect(wormJson).not.toContain(path);
    expect(wormJson).not.toContain("jane-doe");

    const denied = await loadErasureDenyHashes(dir);
    expect(denied.has(erased.contentHash!)).toBe(true);
    const denyFile = await loadErasureDenyFile(dir);
    expect(denyFile.entries.some((e) => e.pathId === erased.pathId)).toBe(true);
    // Readable path must not live on the permanent deny-list either.
    expect(JSON.stringify(denyFile)).not.toContain(path);

    await expect(readFile(join(dir, path), "utf8")).rejects.toThrow();
    expect(erased.incomplete).toBeUndefined();
  });

  it("scrubs log.md even when CLAWQL_MEMORY_OKF_LOG=0 at erase time (DD4)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clawql-erase-dd4-"));
    stash("CLAWQL_OBSIDIAN_VAULT_PATH");
    stash("CLAWQL_VECTOR_BACKEND");
    stash("CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY");
    stash("CLAWQL_MEMORY_CRYPTO_SHRED");
    stash("CLAWQL_MEMORY_OKF_LOG");
    stash("CLAWQL_MEMORY_INDEX_PAGE");
    process.env.CLAWQL_OBSIDIAN_VAULT_PATH = dir;
    process.env.CLAWQL_VECTOR_BACKEND = "none";
    process.env.CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY = "1";
    process.env.CLAWQL_MEMORY_CRYPTO_SHRED = "0";
    delete process.env.CLAWQL_MEMORY_OKF_LOG;
    delete process.env.CLAWQL_MEMORY_INDEX_PAGE;

    const ingest = await runMemoryIngest({
      title: "DD4 Secret Title",
      folder: "eng",
      insights: "body",
      type: "context",
    });
    expect(ingest.ok).toBe(true);
    const path = ingest.path!;
    const logBefore = await readFile(join(dir, "Memory", "log.md"), "utf8");
    expect(logBefore).toContain("DD4 Secret Title");

    process.env.CLAWQL_MEMORY_OKF_LOG = "0";
    process.env.CLAWQL_MEMORY_INDEX_PAGE = "0";
    const erased = await runMemoryErase({ path });
    expect(erased.ok).toBe(true);
    expect(erased.erased?.okfLog).toBe(true);
    expect(erased.erased?.indexPage).toBe(true);
    const logAfter = await readFile(join(dir, "Memory", "log.md"), "utf8");
    expect(logAfter).not.toContain("DD4 Secret Title");
    expect(logAfter).not.toContain(path);
    const indexAfter = await readFile(join(dir, "Memory", "index.md"), "utf8");
    expect(indexAfter).not.toContain("DD4 Secret Title");
  });

  it("concurrent erase vs ingest does not restore redacted log title (DD3)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clawql-erase-dd3-"));
    stash("CLAWQL_OBSIDIAN_VAULT_PATH");
    stash("CLAWQL_VECTOR_BACKEND");
    stash("CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY");
    stash("CLAWQL_MEMORY_CRYPTO_SHRED");
    process.env.CLAWQL_OBSIDIAN_VAULT_PATH = dir;
    process.env.CLAWQL_VECTOR_BACKEND = "none";
    process.env.CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY = "1";
    process.env.CLAWQL_MEMORY_CRYPTO_SHRED = "0";

    const target = await runMemoryIngest({
      title: "Race Erase Target",
      folder: "eng",
      insights: "target body",
      type: "context",
    });
    expect(target.ok).toBe(true);
    const path = target.path!;

    const races: Promise<unknown>[] = [];
    for (let i = 0; i < 8; i++) {
      races.push(
        runMemoryIngest({
          title: `Race Other ${i}`,
          folder: "eng",
          insights: `other ${i}`,
          type: "context",
        })
      );
      if (i === 3) races.push(runMemoryErase({ path }));
    }
    await Promise.all(races);

    const logAfter = await readFile(join(dir, "Memory", "log.md"), "utf8");
    expect(logAfter).not.toContain("Race Erase Target");
    expect(logAfter).not.toContain(`\`${path}\``);
    expect(logAfter).toMatch(/\(erased\)/);
  });

  it("concurrent erase vs post-sync index rebuild does not restore title (DD7)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clawql-erase-dd7-"));
    stash("CLAWQL_OBSIDIAN_VAULT_PATH");
    stash("CLAWQL_VECTOR_BACKEND");
    stash("CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY");
    stash("CLAWQL_MEMORY_CRYPTO_SHRED");
    stash("CLAWQL_MEMORY_INDEX_PAGE");
    process.env.CLAWQL_OBSIDIAN_VAULT_PATH = dir;
    process.env.CLAWQL_VECTOR_BACKEND = "none";
    process.env.CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY = "1";
    process.env.CLAWQL_MEMORY_CRYPTO_SHRED = "0";
    delete process.env.CLAWQL_MEMORY_INDEX_PAGE;

    const target = await runMemoryIngest({
      title: "DD7 Index Race Title",
      folder: "eng",
      insights: "index race body",
      type: "context",
    });
    expect(target.ok).toBe(true);
    const path = target.path!;
    const indexBefore = await readFile(join(dir, "Memory", "index.md"), "utf8");
    expect(indexBefore).toContain("DD7 Index Race Title");

    const { Effect } = await import("effect");
    const { vaultProviderIndexEffect } = await import("../effect/memory-vault-post-sync-effect.js");

    const races: Promise<unknown>[] = [];
    for (let i = 0; i < 12; i++) {
      races.push(Effect.runPromise(vaultProviderIndexEffect(dir)));
      if (i === 4) races.push(runMemoryErase({ path }));
    }
    await Promise.all(races);

    const indexAfter = await readFile(join(dir, "Memory", "index.md"), "utf8");
    expect(indexAfter).not.toContain("DD7 Index Race Title");
    expect(indexAfter).not.toContain(path);
  });

  it("removes content from vault, memory.db, and ontology without git when crypto-shred off", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clawql-erase-plain-"));
    stash("CLAWQL_OBSIDIAN_VAULT_PATH");
    stash("CLAWQL_VECTOR_BACKEND");
    stash("CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY");
    stash("CLAWQL_MEMORY_DB");
    stash("CLAWQL_ONTOLOGY_DB");
    stash("CLAWQL_MEMORY_BACKEND");
    stash("CLAWQL_MEMORY_CRYPTO_SHRED");
    process.env.CLAWQL_OBSIDIAN_VAULT_PATH = dir;
    process.env.CLAWQL_VECTOR_BACKEND = "none";
    process.env.CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY = "1";
    process.env.CLAWQL_MEMORY_CRYPTO_SHRED = "0";
    delete process.env.CLAWQL_MEMORY_BACKEND;
    delete process.env.CLAWQL_MEMORY_DB;
    delete process.env.CLAWQL_ONTOLOGY_DB;

    const needle = `PLAIN_ERASE_${Date.now()}`;
    const ingest = await runMemoryIngest({
      title: "Erase Me",
      folder: "eng",
      insights: `body with ${needle}`,
      type: "context",
    });
    expect(ingest.ok).toBe(true);
    const path = ingest.path!;

    await withOntologyWriteLock(dir, async () => {
      const handle = await openOntologyDb(dir);
      handle!.db.run(
        `INSERT INTO clients (id, name, short_name, industry, tier, vault_note_path)
         VALUES (?, ?, ?, ?, ?, ?)`,
        ["c-plain", "Plain", null, null, null, path]
      );
      await handle!.persist();
      handle!.close();
    });

    const wormEvents: MemoryWormEvent[] = [];
    const unreg = registerMemoryWormSink((e) => {
      wormEvents.push(e);
    });
    const erased = await runMemoryErase({ path });
    unreg();
    expect(erased.ok).toBe(true);
    expect(erased.pathId).toBeTruthy();

    const after = await memoryContentRecoverableFromStores({
      vaultRoot: dir,
      path,
      needle,
    });
    expect(after.vault).toBe(false);
    expect(after.memoryDb).toBe(false);
    expect(after.ontology).toBe(false);

    const retracted = wormEvents.find((e) => e.kind === "MEMORY_RETRACTED");
    expect(retracted?.path).toBeUndefined();
    expect(retracted?.pathId).toBe(erased.pathId);
    expect(JSON.stringify(retracted)).not.toContain(path);
  });

  it("U3: plaintext git history clears gitHistoryRetainsCiphertextOnly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clawql-erase-u3-"));
    await gitInit(dir);

    stash("CLAWQL_OBSIDIAN_VAULT_PATH");
    stash("CLAWQL_VECTOR_BACKEND");
    stash("CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY");
    stash("CLAWQL_MEMORY_DB");
    stash("CLAWQL_ONTOLOGY_DB");
    stash("CLAWQL_MEMORY_BACKEND");
    stash("CLAWQL_MEMORY_CRYPTO_SHRED");
    stash("CLAWQL_MEMORY_GIT_COMMIT_ON");
    stash("CLAWQL_MEMORY_GIT_PUSH_MODE");
    process.env.CLAWQL_OBSIDIAN_VAULT_PATH = dir;
    process.env.CLAWQL_VECTOR_BACKEND = "none";
    process.env.CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY = "1";
    process.env.CLAWQL_MEMORY_BACKEND = "fs";
    process.env.CLAWQL_MEMORY_CRYPTO_SHRED = "0";
    process.env.CLAWQL_MEMORY_GIT_COMMIT_ON = "off";
    process.env.CLAWQL_MEMORY_GIT_PUSH_MODE = "off";
    delete process.env.CLAWQL_MEMORY_DB;
    delete process.env.CLAWQL_ONTOLOGY_DB;

    const needle = `U3_PLAINTEXT_${Date.now()}`;
    const path = "Memory/team/u3-plain-then-shred.md";
    await mkdir(join(dir, "Memory", "team"), { recursive: true });
    await writeFile(join(dir, path), `# U3\n\n${needle}\n`, "utf8");
    await execFileAsync("git", ["-C", dir, "add", "-A"]);
    await execFileAsync("git", ["-C", dir, "commit", "-m", "plaintext before shred"]);

    // Switch on crypto-shred and re-ingest so the working tree becomes an envelope.
    process.env.CLAWQL_MEMORY_CRYPTO_SHRED = "1";
    process.env.CLAWQL_MEMORY_BACKEND = "git";
    process.env.CLAWQL_MEMORY_GIT_COMMIT_ON = "ingest";
    const ingest = await runMemoryIngest({
      title: "U3 Plain Then Shred",
      folder: "team",
      insights: `rotated body without ${needle}`,
      type: "context",
      append: false,
    });
    expect(ingest.ok).toBe(true);
    expect(ingest.path).toBe(path);
    const raw = await readVaultFileRaw(dir, path);
    expect(raw).toContain("CLAWQL_ENCRYPTED_V1:");

    const wormEvents: MemoryWormEvent[] = [];
    const unreg = registerMemoryWormSink((e) => {
      wormEvents.push(e);
    });
    const erased = await runMemoryErase({ path, correlationId: "u3-test" });
    unreg();
    expect(erased.ok).toBe(true);
    expect(erased.registryVersion).toBeTruthy();
    expect(erased.executedRegistryStoreIds).toContain("fs.memory_notes");
    expect(erased.executedRegistryStoreIds).toContain("fs.crypto_shred_keys_and_path_map");
    expect(erased.executedRegistryStoreIds).toContain("pg.clawql_erasure_tombstones");
    expect(erased.executedRegistryStoreIds).toContain("state.org.vault_erasure_and_sync_plumbing");

    const retracted = wormEvents.find((e) => e.kind === "MEMORY_RETRACTED");
    expect(retracted).toBeTruthy();
    const detail = retracted!.detail as { gitHistoryRetainsCiphertextOnly?: boolean };
    // Plaintext commit remains in git history → must not claim ciphertext-only.
    expect(detail.gitHistoryRetainsCiphertextOnly).toBe(false);
  });
});

describe("export deny-list hash helper", () => {
  it("sha256 of erased body matches deny entry", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clawql-deny-"));
    const body = "training sample that must not reappear";
    const hash = sha256Hex(body);
    await writeFile(
      join(dir, "erasure-deny.json"),
      JSON.stringify({
        version: 1,
        entries: [{ contentHash: hash, pathId: "abc", erasedAt: new Date().toISOString() }],
      }),
      "utf8"
    );
    // loadErasureDenyHashes expects vault/.clawql/erasure-deny.json — use append API path
    const { appendErasureDeny, loadErasureDenyHashes: load } = await import("../crypto/shred.js");
    await appendErasureDeny(dir, { contentHash: hash, pathId: "abc" });
    const set = await load(dir);
    expect(set.has(hash)).toBe(true);
    expect(set.has(sha256Hex("other"))).toBe(false);
  });
});

describe("T32 fail-closed pre-erase backup tombstone", () => {
  it("aborts erase and leaves the note intact when recording the backup tombstone fails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clawql-erase-tomb-fail-"));
    const prevVault = process.env.CLAWQL_OBSIDIAN_VAULT_PATH;
    const prevTomb = process.env.CLAWQL_ERASURE_TOMBSTONES_PATH;
    const noteRel = "Memory/team/must-stay-intact.md";
    const noteAbs = join(dir, noteRel);
    const originalBody =
      "# Must Stay Intact\n\nTombstone write failure must abort before delete.\n";
    // Point CLAWQL_ERASURE_TOMBSTONES_PATH at an existing directory so reading/writing fails closed.
    const unwritableTombstoneDir = join(dir, "bad-tombstone-dir");
    await mkdir(join(dir, "Memory", "team"), { recursive: true });
    await mkdir(unwritableTombstoneDir, { recursive: true });
    await writeFile(noteAbs, originalBody, "utf8");

    process.env.CLAWQL_OBSIDIAN_VAULT_PATH = dir;
    process.env.CLAWQL_ERASURE_TOMBSTONES_PATH = unwritableTombstoneDir;
    try {
      const res = await runMemoryErase({ path: noteRel, correlationId: "t32-fail-closed" });
      expect(res.ok).toBe(false);
      expect(res.error).toBeTruthy();
      const stillOnDisk = await readFile(noteAbs, "utf8");
      expect(stillOnDisk).toBe(originalBody);
    } finally {
      if (prevVault === undefined) delete process.env.CLAWQL_OBSIDIAN_VAULT_PATH;
      else process.env.CLAWQL_OBSIDIAN_VAULT_PATH = prevVault;
      if (prevTomb === undefined) delete process.env.CLAWQL_ERASURE_TOMBSTONES_PATH;
      else process.env.CLAWQL_ERASURE_TOMBSTONES_PATH = prevTomb;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("T35-3: live note erase cleans rebuildable caches (catalog.sqlite*, ontology.db-wal) while preserving live schedule.db schedules and lab/matters.duckdb matters", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clawql-erase-derived-dbs-"));
    const prevVault = process.env.CLAWQL_OBSIDIAN_VAULT_PATH;
    const prevTomb = process.env.CLAWQL_ERASURE_TOMBSTONES_PATH;
    const noteRel = "Memory/eng/derived-db-note.md";
    await mkdir(join(dir, "Memory", "eng"), { recursive: true });
    await mkdir(join(dir, "lab"), { recursive: true });
    await writeFile(join(dir, noteRel), "# Derived\n\nErase me.\n", "utf8");

    // Seed a real schedule row in schedule.db and a matter record in lab/matters.duckdb.
    const { createRequire } = await import("node:module");
    const req = createRequire(import.meta.url);
    const { DatabaseSync } = req("node:sqlite") as {
      DatabaseSync: new (path: string) => {
        exec(sql: string): void;
        prepare(sql: string): {
          run(...args: unknown[]): unknown;
          all(...args: unknown[]): Array<Record<string, unknown>>;
        };
        close(): void;
      };
    };
    const schedDb = new DatabaseSync(join(dir, "schedule.db"));
    schedDb.exec(
      `CREATE TABLE schedules (id TEXT PRIMARY KEY, cron TEXT NOT NULL, title TEXT NOT NULL)`
    );
    schedDb
      .prepare(`INSERT INTO schedules (id, cron, title) VALUES (?, ?, ?)`)
      .run("sched_keep_1", "0 9 * * 1", "Weekly Legal Digest");
    schedDb.close();

    const matterContent = "MATTER_RECORD_KEEP_42";
    await writeFile(join(dir, "lab", "matters.duckdb"), matterContent, "utf8");
    await writeFile(join(dir, "catalog.sqlite"), "stale-catalog", "utf8");
    await writeFile(join(dir, "ontology.db-wal"), "stale-ont-wal", "utf8");

    process.env.CLAWQL_OBSIDIAN_VAULT_PATH = dir;
    delete process.env.CLAWQL_ERASURE_TOMBSTONES_PATH;
    try {
      const res = await runMemoryErase({ path: noteRel, correlationId: "t35-3-derived" });
      expect(res.ok).toBe(true);

      // Rebuildable caches are removed.
      await expect(readFile(join(dir, "catalog.sqlite"))).rejects.toThrow();
      await expect(readFile(join(dir, "ontology.db-wal"))).rejects.toThrow();

      // Live company schedules (schedule.db) and matters (lab/matters.duckdb) MUST remain intact!
      const verifyDb = new DatabaseSync(join(dir, "schedule.db"));
      const rows = verifyDb.prepare(`SELECT id, title FROM schedules`).all();
      verifyDb.close();
      expect(rows).toEqual([{ id: "sched_keep_1", title: "Weekly Legal Digest" }]);
      expect(await readFile(join(dir, "lab", "matters.duckdb"), "utf8")).toBe(matterContent);
    } finally {
      if (prevVault === undefined) delete process.env.CLAWQL_OBSIDIAN_VAULT_PATH;
      else process.env.CLAWQL_OBSIDIAN_VAULT_PATH = prevVault;
      if (prevTomb === undefined) delete process.env.CLAWQL_ERASURE_TOMBSTONES_PATH;
      else process.env.CLAWQL_ERASURE_TOMBSTONES_PATH = prevTomb;
      await rm(dir, { recursive: true, force: true });
    }
  });
});
