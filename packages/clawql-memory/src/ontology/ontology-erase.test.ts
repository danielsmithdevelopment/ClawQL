/**
 * Ontology erase must persist DELETEs even when VACUUM fails afterward.
 */
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  deleteOntologyRowsByVaultNotePath,
  setOntologyVacuumHookForTests,
} from "./ontology-erase.js";
import { openOntologyDb, resolveOntologyDatabasePath } from "./ontology-db.js";

describe("deleteOntologyRowsByVaultNotePath", () => {
  const saved: Record<string, string | undefined> = {};

  afterEach(() => {
    setOntologyVacuumHookForTests(null);
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  function stash(key: string): void {
    if (!(key in saved)) saved[key] = process.env[key];
  }

  function countWhere(
    db: {
      prepare: (sql: string) => {
        bind: (v: Array<string | number | null | Uint8Array>) => void;
        step: () => boolean;
        getAsObject: () => Record<string, unknown>;
        free: () => void;
      };
    },
    sql: string,
    values: Array<string | number | null | Uint8Array>
  ): number {
    const stmt = db.prepare(sql);
    stmt.bind(values);
    expect(stmt.step()).toBe(true);
    const n = Number(stmt.getAsObject().n);
    stmt.free();
    return n;
  }

  it("keeps DELETEs on disk when VACUUM throws after persist", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clawql-ontology-vac-"));
    stash("CLAWQL_OBSIDIAN_VAULT_PATH");
    stash("CLAWQL_ONTOLOGY_DB");
    process.env.CLAWQL_OBSIDIAN_VAULT_PATH = dir;
    delete process.env.CLAWQL_ONTOLOGY_DB;

    const notePath = "Memory/eng/alpha-river-brief.md";
    const title = "Alpha River Brief";

    {
      const handle = await openOntologyDb(dir);
      expect(handle).not.toBeNull();
      handle!.db.run(
        `INSERT INTO documents (id, title, document_type, matter_id, status, vault_note_path)
         VALUES (?, ?, ?, NULL, ?, ?)`,
        ["DOC-0001", title, "memo", "open", notePath]
      );
      await handle!.persist();
      handle!.close();
    }

    setOntologyVacuumHookForTests(() => {
      throw new Error("injected VACUUM failure");
    });

    const result = await deleteOntologyRowsByVaultNotePath(dir, notePath);
    expect(result.deleted).toBeGreaterThan(0);
    expect(result.vacuumed).toBe(false);

    // Re-open from disk — DELETE must have been persisted before VACUUM failed.
    const after = await openOntologyDb(dir);
    expect(after).not.toBeNull();
    try {
      expect(
        countWhere(after!.db, `SELECT COUNT(*) AS n FROM documents WHERE vault_note_path = ?`, [
          notePath,
        ])
      ).toBe(0);
      expect(
        countWhere(after!.db, `SELECT COUNT(*) AS n FROM documents WHERE title = ?`, [title])
      ).toBe(0);
      expect(resolveOntologyDatabasePath(dir)).toContain("ontology");
    } finally {
      after!.close();
    }
  }, 60_000);
});
