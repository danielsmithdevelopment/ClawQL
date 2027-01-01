/**
 * CX6 test-only store-enumeration probe for note titles after erase.
 * Kept out of production `erase.ts` (sql.js + SQL-from-string helpers).
 */
import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { Effect } from "effect";

import { resolveMemoryDatabasePath } from "../db/memory-db.js";
import { resolveOntologyDatabasePath } from "../ontology/ontology-db.js";
import {
  loadErasureDenyFile,
  loadErasureTombstonePaths,
  lookupPathMapByPath,
} from "../crypto/shred.js";
import {
  memoryRecallScanRoot,
  okfIndexFileRel,
  okfLogFileRel,
  recallScanRootAbs,
} from "../vault/recall-scan-root.js";
import { readVaultTextFile, resolveVaultPath } from "../vault/utils.js";

/**
 * CX6 store-enumeration probe: after erase, the note **title** (and readable
 * path in live catalog stores) must be gone. Tombstones may retain path by
 * design; git/bucket history of log/index is DD6 (not in `liveAny`).
 *
 * WORM: pass sealed MEMORY_* event JSON (after emit sanitize /
 * `wormInputFromMemoryEvent`). Must not contain title, path, or query text.
 */
export type MemoryTitleRecoverableProbe = {
  vaultNote: boolean;
  memoryDb: boolean;
  /** Title/path found in raw memory.db or memory.db-wal bytes (free-page residue). */
  memoryDbRawBytes: boolean;
  ontology: boolean;
  ontologyRawBytes: boolean;
  okfLog: boolean;
  indexPage: boolean;
  /** `_INDEX_*.md` hub pages under Memory/ (in addition to OKF index.md). */
  indexHubPages: boolean;
  pathMap: boolean;
  erasureDenyHasPathOrTitle: boolean;
  tombstoneHasTitle: boolean;
  /**
   * Title, vault path, or any extra erasable needles found in sealed WORM
   * compliance blobs (edit / retract). False when no blobs were supplied.
   */
  wormSealedHasErasable: boolean;
  /** OR of live working-tree / DB / catalog stores (excludes DD6 history). */
  liveAny: boolean;
};

async function utf8FileContains(absPath: string, needle: string): Promise<boolean> {
  if (!needle) return false;
  try {
    const buf = await readFile(absPath);
    return buf.includes(Buffer.from(needle, "utf8"));
  } catch {
    return false;
  }
}

async function sqliteRawOrWalContains(absDb: string, needles: string[]): Promise<boolean> {
  for (const needle of needles) {
    if (!needle) continue;
    if (await utf8FileContains(absDb, needle)) return true;
    if (await utf8FileContains(`${absDb}-wal`, needle)) return true;
  }
  return false;
}

async function openSqlJsDatabase(absDb: string): Promise<{
  db: { exec(sql: string): Array<{ values: unknown[][] }>; close(): void };
  close: () => void;
}> {
  const initSqlJs = (await import("sql.js")).default;
  const require = createRequire(import.meta.url);
  const sqlEntry = require.resolve("sql.js");
  const wasmPath = join(dirname(sqlEntry), "sql-wasm.wasm");
  const SQL = await initSqlJs({ locateFile: () => wasmPath });
  const buf = await readFile(absDb);
  const db = new SQL.Database(buf);
  return {
    db,
    close: () => {
      try {
        db.close();
      } catch {
        /* ignore */
      }
    },
  };
}

function sqlQuote(s: string): string {
  return s.replace(/'/g, "''");
}

async function memoryTitleRecoverableFromStoresImpl(opts: {
  vaultRoot: string;
  path: string;
  title: string;
  /**
   * Sealed WORM JSON for MEMORY_EDITED / MEMORY_RETRACTED (and any other
   * compliance events that must not hold erasable text). Checked for title,
   * path, and optional `erasableNeedles` (old/new edit fragments, previews).
   */
  wormSealedBlobs?: readonly string[];
  /** Extra erasable plaintext that must not appear in WORM (edit fragments). */
  erasableNeedles?: readonly string[];
}): Promise<MemoryTitleRecoverableProbe> {
  const title = opts.title.trim();
  const pathNeedle = opts.path.trim();
  const containsTitleOrPath = (text: string): boolean =>
    (title.length > 0 && text.includes(title)) ||
    (pathNeedle.length > 0 && text.includes(pathNeedle));
  const containsErasable = (text: string): boolean => {
    if (containsTitleOrPath(text)) return true;
    for (const n of opts.erasableNeedles ?? []) {
      if (n.length > 0 && text.includes(n)) return true;
    }
    return false;
  };

  let vaultNote = false;
  try {
    const body = await readVaultTextFile(opts.vaultRoot, opts.path);
    vaultNote = containsTitleOrPath(body);
  } catch {
    /* missing */
  }
  try {
    const raw = await readFile(resolveVaultPath(opts.vaultRoot, opts.path), "utf8");
    if (containsTitleOrPath(raw)) vaultNote = true;
  } catch {
    /* deleted */
  }

  let memoryDb = false;
  let memoryDbRawBytes = false;
  try {
    const absDb = resolveMemoryDatabasePath(opts.vaultRoot);
    memoryDbRawBytes = await sqliteRawOrWalContains(absDb, [title, pathNeedle]);
    const { db, close } = await openSqlJsDatabase(absDb);
    try {
      const escPath = sqlQuote(opts.path);
      const escTitle = sqlQuote(title);
      // Path-keyed rows plus any residual title anywhere in document/chunk tables.
      const docs = db.exec(
        `SELECT path, COALESCE(title,'') FROM vault_document
         WHERE path = '${escPath}'
            OR (length('${escTitle}') > 0 AND (title LIKE '%' || '${escTitle}' || '%' OR path LIKE '%' || '${escTitle}' || '%'))`
      );
      for (const row of docs[0]?.values ?? []) {
        if (
          containsTitleOrPath(String(row[0] ?? "")) ||
          containsTitleOrPath(String(row[1] ?? ""))
        ) {
          memoryDb = true;
        }
      }
      const chunks = db.exec(
        `SELECT text FROM vault_chunk
         WHERE document_path = '${escPath}'
            OR (length('${escTitle}') > 0 AND text LIKE '%' || '${escTitle}' || '%')`
      );
      for (const row of chunks[0]?.values ?? []) {
        if (containsTitleOrPath(String(row[0] ?? ""))) memoryDb = true;
      }
    } finally {
      close();
    }
  } catch {
    /* no memory.db */
  }

  let ontology = false;
  let ontologyRawBytes = false;
  try {
    const absOnt = resolveOntologyDatabasePath(opts.vaultRoot);
    ontologyRawBytes = await sqliteRawOrWalContains(absOnt, [title, pathNeedle]);
    const { db, close } = await openSqlJsDatabase(absOnt);
    try {
      const escPath = sqlQuote(opts.path);
      const escTitle = sqlQuote(title);
      for (const table of ["matters", "clients", "attorneys", "documents", "dynamic_records"]) {
        try {
          const byPath = db.exec(
            `SELECT COUNT(*) FROM ${table} WHERE vault_note_path = '${escPath}'`
          );
          if (Number(byPath[0]?.values?.[0]?.[0] ?? 0) > 0) ontology = true;
        } catch {
          /* table may not exist */
        }
        if (title.length > 0) {
          try {
            // Broad residual scan: any text-ish column mentioning the title.
            const cols = db.exec(`PRAGMA table_info(${table})`);
            const names = (cols[0]?.values ?? [])
              .map((r) => String(r[1] ?? ""))
              .filter((n) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(n));
            for (const col of names) {
              try {
                const hit = db.exec(
                  `SELECT COUNT(*) FROM ${table} WHERE CAST(${col} AS TEXT) LIKE '%' || '${escTitle}' || '%'`
                );
                if (Number(hit[0]?.values?.[0]?.[0] ?? 0) > 0) ontology = true;
              } catch {
                /* non-text / missing */
              }
            }
          } catch {
            /* table may not exist */
          }
        }
      }
    } finally {
      close();
    }
  } catch {
    /* no ontology.db */
  }

  const scan = memoryRecallScanRoot();

  let okfLog = false;
  try {
    const log = await readFile(resolveVaultPath(opts.vaultRoot, okfLogFileRel(scan)), "utf8");
    okfLog = containsTitleOrPath(log);
  } catch {
    /* no log */
  }

  let indexPage = false;
  let indexHubPages = false;
  try {
    const indexRel = okfIndexFileRel(scan);
    const index = await readFile(resolveVaultPath(opts.vaultRoot, indexRel), "utf8");
    if (containsTitleOrPath(index)) indexPage = true;
  } catch {
    /* no index */
  }
  try {
    const scanDir = recallScanRootAbs(opts.vaultRoot);
    const entries = await readdir(scanDir);
    for (const name of entries) {
      if (name.startsWith("_INDEX_") && name.toLowerCase().endsWith(".md")) {
        const hub = await readFile(join(scanDir, name), "utf8");
        if (containsTitleOrPath(hub)) indexHubPages = true;
      }
    }
  } catch {
    /* no scan root */
  }

  let pathMap = false;
  try {
    const mapped = await lookupPathMapByPath(opts.vaultRoot, opts.path);
    pathMap = mapped != null;
  } catch {
    /* no path-map */
  }

  let erasureDenyHasPathOrTitle = false;
  try {
    const deny = await loadErasureDenyFile(opts.vaultRoot);
    const blob = JSON.stringify(deny);
    erasureDenyHasPathOrTitle = containsTitleOrPath(blob);
  } catch {
    /* no deny file */
  }

  let tombstoneHasTitle = false;
  try {
    const paths = await loadErasureTombstonePaths(opts.vaultRoot);
    const blob = JSON.stringify([...paths]);
    tombstoneHasTitle = title.length > 0 && blob.includes(title);
  } catch {
    /* no tombstones */
  }

  let wormSealedHasErasable = false;
  for (const blob of opts.wormSealedBlobs ?? []) {
    if (containsErasable(blob)) {
      wormSealedHasErasable = true;
      break;
    }
  }

  const liveAny =
    vaultNote ||
    memoryDb ||
    memoryDbRawBytes ||
    ontology ||
    ontologyRawBytes ||
    okfLog ||
    indexPage ||
    indexHubPages ||
    pathMap ||
    erasureDenyHasPathOrTitle ||
    wormSealedHasErasable;

  return {
    vaultNote,
    memoryDb,
    memoryDbRawBytes,
    ontology,
    ontologyRawBytes,
    okfLog,
    indexPage,
    indexHubPages,
    pathMap,
    erasureDenyHasPathOrTitle,
    tombstoneHasTitle,
    wormSealedHasErasable,
    liveAny,
  };
}

export function memoryTitleRecoverableFromStoresEffect(opts: {
  vaultRoot: string;
  path: string;
  title: string;
  wormSealedBlobs?: readonly string[];
  erasableNeedles?: readonly string[];
}): Effect.Effect<MemoryTitleRecoverableProbe> {
  return Effect.promise(() => memoryTitleRecoverableFromStoresImpl(opts));
}

export async function memoryTitleRecoverableFromStores(opts: {
  vaultRoot: string;
  path: string;
  title: string;
  wormSealedBlobs?: readonly string[];
  erasableNeedles?: readonly string[];
}): Promise<MemoryTitleRecoverableProbe> {
  return Effect.runPromise(memoryTitleRecoverableFromStoresEffect(opts));
}

/**
 * Mirror of `wormInputFromMemoryEvent` metadata shape (clawql-audit) so
 * erase-enumeration properties can prove the sealed WORM payload without a
 * hard dependency on clawql-audit. Keep in sync with sinks.ts.
 */
export function sealedMemoryWormMetadataJson(event: {
  kind: string;
  at: string;
  path?: string;
  pathId?: string;
  correlationId?: string;
  wormRef?: string | null;
  detail?: Record<string, unknown>;
  orgId?: string;
  actor?: string;
}): string {
  if (event.path && !event.pathId) {
    throw new Error("sealedMemoryWormMetadataJson: path without pathId");
  }
  const metadata = {
    source: "memory",
    ...(event.pathId ? { pathId: event.pathId } : {}),
    correlationId: event.correlationId,
    wormRef: event.wormRef ?? undefined,
    detail: event.detail,
    ...(event.orgId ? { orgId: event.orgId } : {}),
    ...(event.actor ? { actor: event.actor } : {}),
  };
  return JSON.stringify({
    type: event.kind,
    timestamp: event.at,
    sessionId: "",
    metadata,
  });
}
