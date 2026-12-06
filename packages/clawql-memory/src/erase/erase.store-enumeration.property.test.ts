/**
 * CX6 — after erase, the note title is absent from every live store.
 * Carve-outs: DD6 git/bucket history of log/index; tombstone path retention.
 *
 * All MEMORY_* WORM seals are in scope after emit sanitize: no title, vault
 * path, recall query, or edit fragment plaintext.
 */
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { runMemoryIngest } from "../ingest/ingest.js";
import { runMemoryEdit } from "../edit/memory-edit.js";
import { openOntologyDb } from "../ontology/ontology-db.js";
import {
  memoryTitleRecoverableFromStores,
  sealedMemoryWormMetadataJson,
} from "../testing/memory-title-recoverable.js";
import {
  emitMemoryWormEvent,
  memoryWormEventFromStatus,
  registerMemoryWormSink,
  type MemoryWormEvent,
} from "../okf/worm-events.js";
import { runMemoryRecall } from "../recall/recall.js";
import { runMemoryErase } from "./erase.js";

describe("CX6 erase store enumeration", () => {
  const saved: Record<string, string | undefined> = {};

  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  function stash(key: string): void {
    if (!(key in saved)) saved[key] = process.env[key];
  }

  async function applyVaultEnv(dir: string, opts: { scanRoot?: string } = {}): Promise<void> {
    for (const key of [
      "CLAWQL_OBSIDIAN_VAULT_PATH",
      "CLAWQL_VECTOR_BACKEND",
      "CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY",
      "CLAWQL_MEMORY_DB",
      "CLAWQL_ONTOLOGY_DB",
      "CLAWQL_MEMORY_BACKEND",
      "CLAWQL_MEMORY_CRYPTO_SHRED",
      "CLAWQL_MEMORY_INDEX_PAGE",
      "CLAWQL_MEMORY_INDEX_PROVIDER",
      "CLAWQL_MEMORY_RECALL_SCAN_ROOT",
    ]) {
      stash(key);
    }
    process.env.CLAWQL_OBSIDIAN_VAULT_PATH = dir;
    process.env.CLAWQL_VECTOR_BACKEND = "none";
    process.env.CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY = "1";
    process.env.CLAWQL_MEMORY_BACKEND = "fs";
    process.env.CLAWQL_MEMORY_CRYPTO_SHRED = "0";
    delete process.env.CLAWQL_MEMORY_DB;
    // Cover ontology in the probe (secure_delete + VACUUM on erase).
    delete process.env.CLAWQL_ONTOLOGY_DB;
    delete process.env.CLAWQL_MEMORY_INDEX_PAGE;
    process.env.CLAWQL_MEMORY_INDEX_PROVIDER = "ClawQL";
    if (opts.scanRoot !== undefined) {
      process.env.CLAWQL_MEMORY_RECALL_SCAN_ROOT = opts.scanRoot;
      if (opts.scanRoot) {
        await mkdir(join(dir, opts.scanRoot), { recursive: true });
      }
    } else {
      delete process.env.CLAWQL_MEMORY_RECALL_SCAN_ROOT;
    }
  }

  async function seedOntologyRow(vaultRoot: string, path: string, title: string): Promise<void> {
    const handle = await openOntologyDb(vaultRoot);
    expect(handle).not.toBeNull();
    const id = `DOC-${Math.abs(hashCode(path)).toString().padStart(4, "0").slice(0, 4)}`;
    handle!.db.run(
      `INSERT OR REPLACE INTO documents (id, title, document_type, matter_id, status, vault_note_path)
       VALUES (?, ?, ?, NULL, ?, ?)`,
      [id, title, "memo", "open", path]
    );
    await handle!.persist();
    handle!.close();
  }

  function hashCode(s: string): number {
    let h = 0;
    for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
    return h;
  }

  const titleArb = fc
    .tuple(
      fc.constantFrom("Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot"),
      fc.constantFrom("River", "Harbor", "Summit", "Canyon", "Meadow", "Cascade"),
      fc.constantFrom("Brief", "Memo", "Note", "Log", "Report")
    )
    .map(([a, b, c]) => `${a} ${b} ${c}`);

  async function runEnumerationCase(
    title: string,
    body: string,
    opts: { scanRoot?: string; requireIndexCatalog?: boolean } = {}
  ): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), "clawql-erase-enum-"));
    await applyVaultEnv(dir, { scanRoot: opts.scanRoot });

    const ingest = await runMemoryIngest({
      title,
      folder: "eng",
      insights: body,
      type: "context",
    });
    expect(ingest.ok).toBe(true);
    expect(ingest.path).toBeTruthy();

    await seedOntologyRow(dir, ingest.path!, title);

    const before = await memoryTitleRecoverableFromStores({
      vaultRoot: dir,
      path: ingest.path!,
      title,
    });
    expect(before.vaultNote).toBe(true);
    expect(before.memoryDb).toBe(true);
    expect(before.ontology).toBe(true);
    expect(before.okfLog).toBe(true);
    // Ingest always writes under Memory/; a non-default scan root catalogs only
    // that subtree, so index pages may not list the note — still require them
    // when scan root is the default Memory/.
    if (opts.requireIndexCatalog !== false) {
      expect(before.indexPage).toBe(true);
      expect(before.indexHubPages).toBe(true);
    }
    expect(before.liveAny).toBe(true);

    const erased = await runMemoryErase({ path: ingest.path! });
    expect(erased.ok).toBe(true);
    expect(erased.incomplete).toBeUndefined();

    const after = await memoryTitleRecoverableFromStores({
      vaultRoot: dir,
      path: ingest.path!,
      title,
    });
    expect(after.vaultNote).toBe(false);
    expect(after.memoryDb).toBe(false);
    expect(after.memoryDbRawBytes).toBe(false);
    expect(after.ontology).toBe(false);
    expect(after.ontologyRawBytes).toBe(false);
    expect(after.okfLog).toBe(false);
    expect(after.indexPage).toBe(false);
    expect(after.indexHubPages).toBe(false);
    expect(after.pathMap).toBe(false);
    expect(after.erasureDenyHasPathOrTitle).toBe(false);
    expect(after.tombstoneHasTitle).toBe(false);
    expect(after.wormSealedHasErasable).toBe(false);
    expect(after.liveAny).toBe(false);
  }

  /**
   * Ingest → recall → status → edit → erase.
   * Prove **every** MEMORY_* WORM seal (after emit sanitize) holds no title,
   * vault path, recall query, or edit fragment plaintext.
   */
  async function runLifecycleWormCase(
    title: string,
    bodyToken: string,
    oldFrag: string,
    newFrag: string
  ): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), "clawql-erase-worm-"));
    await applyVaultEnv(dir);

    // Keep the replaceable span unique to the body section — ingest also
    // copies insights into frontmatter `description`, so a bare fragment
    // matches twice and memory_edit fails closed.
    const body = `Marker ${bodyToken}.\n\nReplaceable span: ${oldFrag} stays unique.`;

    const wormEvents: MemoryWormEvent[] = [];
    const unreg = registerMemoryWormSink((e) => {
      wormEvents.push(e);
    });

    const ingest = await runMemoryIngest({
      title,
      folder: "eng",
      insights: body,
      type: "context",
    });
    expect(ingest.ok).toBe(true);
    expect(ingest.path).toBeTruthy();
    await seedOntologyRow(dir, ingest.path!, title);

    const recallQuery = `find ${title} and ${bodyToken}`;
    const recall = await runMemoryRecall({ query: recallQuery, limit: 5 });
    expect(recall.ok).toBe(true);

    const stale = memoryWormEventFromStatus({
      path: ingest.path!,
      status: "stale",
      previousStatus: "current",
    });
    expect(stale).not.toBeNull();
    await emitMemoryWormEvent(stale!, { vaultRoot: dir });

    const oldExact = `Replaceable span: ${oldFrag} stays unique.`;
    const newExact = `Replaceable span: ${newFrag} stays unique.`;
    const edited = await runMemoryEdit({
      path: ingest.path!,
      old_string: oldExact,
      new_string: newExact,
    });
    expect(edited.ok).toBe(true);

    const erased = await runMemoryErase({ path: ingest.path! });
    expect(erased.ok).toBe(true);

    // Post-erase recall must not resurrect the path-map row (lookup-only sanitize).
    const postEraseRecall = await runMemoryRecall({ query: recallQuery, limit: 5 });
    expect(postEraseRecall.ok).toBe(true);
    await emitMemoryWormEvent(
      {
        kind: "MEMORY_RECALL",
        at: new Date().toISOString(),
        detail: { query: recallQuery, paths: [ingest.path!], hitCount: 0 },
      },
      { vaultRoot: dir }
    );
    unreg();

    const kinds = new Set(wormEvents.map((e) => e.kind));
    expect(kinds.has("MEMORY_INGESTED")).toBe(true);
    expect(kinds.has("MEMORY_RECALL")).toBe(true);
    expect(kinds.has("MEMORY_STALE")).toBe(true);
    expect(kinds.has("MEMORY_EDITED")).toBe(true);
    expect(kinds.has("MEMORY_RETRACTED")).toBe(true);

    for (const ev of wormEvents) {
      expect(ev.path).toBeUndefined();
    }

    const sealedBlobs = wormEvents.map((e) => sealedMemoryWormMetadataJson(e));
    const erasableNeedles = [
      oldFrag,
      newFrag,
      oldExact,
      newExact,
      bodyToken,
      recallQuery,
      title,
      ingest.path!,
    ];

    for (const blob of sealedBlobs) {
      for (const needle of erasableNeedles) {
        expect(blob).not.toContain(needle);
      }
    }

    const after = await memoryTitleRecoverableFromStores({
      vaultRoot: dir,
      path: ingest.path!,
      title,
      wormSealedBlobs: sealedBlobs,
      erasableNeedles,
    });
    expect(after.vaultNote).toBe(false);
    expect(after.memoryDb).toBe(false);
    expect(after.ontology).toBe(false);
    expect(after.okfLog).toBe(false);
    expect(after.indexPage).toBe(false);
    expect(after.pathMap).toBe(false);
    expect(after.wormSealedHasErasable).toBe(false);
    expect(after.liveAny).toBe(false);
  }

  it("after erase, title is absent from every live store (default scan root)", async () => {
    await fc.assert(
      fc.asyncProperty(
        titleArb,
        fc.stringMatching(/^body-[a-z0-9]{8,14}$/),
        async (title, body) => {
          await runEnumerationCase(title, body);
        }
      ),
      { numRuns: 8 }
    );
  }, 180_000);

  it("after erase, scrubbed non-default scan-root log is resynced into memory.db", async () => {
    await fc.assert(
      fc.asyncProperty(
        titleArb,
        fc.stringMatching(/^body-[a-z0-9]{8,14}$/),
        async (title, body) => {
          // Log/index under Notes/; note still under Memory/. Proves resync uses
          // CLAWQL_MEMORY_RECALL_SCAN_ROOT helpers (not hardcoded Memory/log.md).
          await runEnumerationCase(title, body, {
            scanRoot: "Notes",
            requireIndexCatalog: false,
          });
        }
      ),
      { numRuns: 6 }
    );
  }, 180_000);

  it("after ingest+recall+status+edit+erase, no MEMORY_* WORM seal holds erasable text", async () => {
    await fc.assert(
      fc.asyncProperty(
        titleArb,
        fc.stringMatching(/^tok-[a-z0-9]{8,12}$/),
        fc.stringMatching(/^OLD-[A-Z0-9]{6,10}$/),
        fc.stringMatching(/^NEW-[A-Z0-9]{6,10}$/),
        async (title, bodyToken, oldFrag, newFrag) => {
          await runLifecycleWormCase(title, bodyToken, oldFrag, newFrag);
        }
      ),
      { numRuns: 6 }
    );
  }, 180_000);
});
