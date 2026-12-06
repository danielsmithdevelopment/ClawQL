/**
 * Delete ontology.db rows that point at a vault note path (erasure).
 * Domain API is Effect-primary; Promise façade for erase orchestration.
 */

import { Effect } from "effect";
import type { Database } from "sql.js";
import { withOntologyWriteLock, openOntologyDb } from "./ontology-db.js";

const TABLES_WITH_VAULT_PATH = [
  "matters",
  "clients",
  "attorneys",
  "documents",
  "dynamic_records",
] as const;

export type DeleteOntologyRowsResult = {
  deleted: number;
  /**
   * False when DELETEs were persisted but VACUUM failed — free-page residue may
   * remain; callers should mark erase incomplete while keeping the deletes.
   */
  vacuumed: boolean;
};

type VacuumHook = (db: Database) => void;
let ontologyVacuumHookForTests: VacuumHook | null = null;

/** @internal Inject VACUUM failure (or custom behavior) after deletes persist. */
export function setOntologyVacuumHookForTests(hook: VacuumHook | null): void {
  ontologyVacuumHookForTests = hook;
}

function runOntologyVacuum(db: Database): void {
  if (ontologyVacuumHookForTests) {
    ontologyVacuumHookForTests(db);
    return;
  }
  db.exec("VACUUM;");
}

/**
 * Remove typed / dynamic ontology rows keyed by `vault_note_path`.
 * Best-effort when ontology.db is disabled or missing.
 *
 * Persist order (sql.js is in-memory until `persist()`):
 * 1. `secure_delete` + DELETE + persist — rows gone on disk (overwritten).
 * 2. VACUUM + persist — reclaim free pages; failure does not roll back step 1.
 */
export function deleteOntologyRowsByVaultNotePathEffect(
  vaultRoot: string,
  vaultNotePath: string
): Effect.Effect<DeleteOntologyRowsResult, Error> {
  return Effect.tryPromise({
    try: () =>
      withOntologyWriteLock(vaultRoot, async () => {
        const handle = await openOntologyDb(vaultRoot);
        if (!handle) return { deleted: 0, vacuumed: true };
        try {
          // Overwrite free pages as rows are deleted (before first persist).
          handle.db.exec("PRAGMA secure_delete = ON;");
          let deleted = 0;
          for (const table of TABLES_WITH_VAULT_PATH) {
            try {
              handle.db.run(`DELETE FROM ${table} WHERE vault_note_path = ?`, [vaultNotePath]);
              deleted += 1;
            } catch {
              /* table may be absent on older DBs */
            }
          }
          try {
            handle.db.run(
              `DELETE FROM field_confidence WHERE entity_id NOT IN (SELECT id FROM matters)
               AND entity_id NOT IN (SELECT id FROM clients)
               AND entity_id NOT IN (SELECT id FROM attorneys)
               AND entity_id NOT IN (SELECT id FROM documents)`
            );
          } catch {
            /* ignore */
          }

          // Persist deletes first — a later VACUUM failure must not discard them.
          await handle.persist();

          try {
            runOntologyVacuum(handle.db);
            await handle.persist();
            return { deleted, vacuumed: true };
          } catch {
            // Deletes already on disk; report incomplete vacuum to the caller.
            return { deleted, vacuumed: false };
          }
        } finally {
          handle.close();
        }
      }),
    catch: (e) => (e instanceof Error ? e : new Error(String(e))),
  });
}

/** Promise façade. */
export async function deleteOntologyRowsByVaultNotePath(
  vaultRoot: string,
  vaultNotePath: string
): Promise<DeleteOntologyRowsResult> {
  return Effect.runPromise(deleteOntologyRowsByVaultNotePathEffect(vaultRoot, vaultNotePath));
}
