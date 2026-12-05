/**
 * CX6 — after erase, the note title is absent from every live store.
 * Carve-outs: DD6 git/bucket history of log/index; tombstone path retention.
 */
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { runMemoryIngest } from "../ingest/ingest.js";
import { memoryTitleRecoverableFromStores } from "../testing/memory-title-recoverable.js";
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

  function applyVaultEnv(dir: string): void {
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
    ]) {
      stash(key);
    }
    process.env.CLAWQL_OBSIDIAN_VAULT_PATH = dir;
    process.env.CLAWQL_VECTOR_BACKEND = "none";
    process.env.CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY = "1";
    process.env.CLAWQL_MEMORY_BACKEND = "fs";
    process.env.CLAWQL_MEMORY_CRYPTO_SHRED = "0";
    // Force the stores this property claims to cover (do not leave defaults off).
    delete process.env.CLAWQL_MEMORY_DB;
    // Ontology rows are not guaranteed for a plain context ingest; disable so
    // before/after false is not a vacuous pass.
    process.env.CLAWQL_ONTOLOGY_DB = "0";
    delete process.env.CLAWQL_MEMORY_INDEX_PAGE;
    process.env.CLAWQL_MEMORY_INDEX_PROVIDER = "ClawQL";
  }

  const titleArb = fc
    .tuple(
      fc.constantFrom("Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot"),
      fc.constantFrom("River", "Harbor", "Summit", "Canyon", "Meadow", "Cascade"),
      fc.constantFrom("Brief", "Memo", "Note", "Log", "Report")
    )
    .map(([a, b, c]) => `${a} ${b} ${c}`);

  it("after erase, title is absent from every live store (a458655ec-style seed logged on fail)", async () => {
    await fc.assert(
      fc.asyncProperty(
        titleArb,
        fc.stringMatching(/^body-[a-z0-9]{8,14}$/),
        async (title, body) => {
          const dir = await mkdtemp(join(tmpdir(), "clawql-erase-enum-"));
          applyVaultEnv(dir);

          const ingest = await runMemoryIngest({
            title,
            folder: "eng",
            insights: body,
            type: "context",
          });
          expect(ingest.ok).toBe(true);
          expect(ingest.path).toBeTruthy();

          const before = await memoryTitleRecoverableFromStores({
            vaultRoot: dir,
            path: ingest.path!,
            title,
          });
          // Each covered store must be live before erase (not just liveAny).
          expect(before.vaultNote).toBe(true);
          expect(before.memoryDb).toBe(true);
          expect(before.okfLog).toBe(true);
          expect(before.indexPage).toBe(true);
          expect(before.indexHubPages).toBe(true);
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
          expect(after.liveAny).toBe(false);
        }
      ),
      { numRuns: 12 }
    );
  }, 180_000);
});
