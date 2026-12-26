/**
 * Colocated SQLite `memory.db` — schema + migrations + vault document / chunk / wikilink sync (#27).
 * Optional chunk embeddings for hybrid recall (#26) — float32 BLOBs on `vault_chunk` for every backend
 * (dual-write when postgres is selected; pgvector is additional — see docs/memory/hybrid-memory-backends.md).
 *
 * Uses sql.js (WASM) so installs work with `npm ci --ignore-scripts` and Node 20+ CI.
 */

import { Effect } from "effect";
import { MemoryError } from "../effect/memory-errors.js";
import { memoryFromPromise } from "../effect/memory-effect-utils.js";
import { createRequire } from "node:module";
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import initSqlJs, { type Database } from "sql.js";
import { getObsidianVaultPath, isMemoryMultiTenantMode } from "../vault/config.js";
import { listCatalogMarkdownRelsForErase } from "../vault/recall-scan-root.js";
import { uniqueAtomicTmpPath } from "../fs/unique-atomic-tmp.js";
import { resolveVaultPath, readVaultTextFile } from "../vault/utils.js";
import { slugifyTitle } from "../ingest/slug.js";
import {
  CHUNK_STRATEGY_PARAGRAPH_V1,
  planVaultMarkdownChunks,
  vaultChunkId,
} from "../chunk/memory-chunk.js";
import { extractWikilinkTargets } from "../vault/markdown.js";
import { buildSlugToVaultPath, listVaultMarkdownRelPaths } from "../vault/slug-index.js";
import {
  allowKeywordOnlyMemory,
  blobToFloat32Array,
  embedTexts,
  float32ArrayToBlob,
  resolveEmbeddingConfig,
  effectiveVectorBackend,
  vectorDualWriteToMemoryDb,
  type ChunkWithEmbedding,
} from "../embedding/embedding.js";
import { loadPostgresChunkVectorsByPaths, upsertPostgresChunkVectors } from "../vector/pgvector.js";
import {
  decideDocumentRelease,
  destinationFromAiProvider,
  getMcpRequestContext,
  isDocumentNote,
  loadDocumentDataPolicyEffect,
} from "clawql-core";
import { readIfcLabelsFromMarkdown } from "../edit/ifc-note-labels.js";
import { noteAccessFromMarkdown } from "../visibility/can-read-note.js";
import {
  rebuildSqliteMemoryArtifacts,
  syncMemoryArtifactsToPostgres,
  type MemoryArtifactPayload,
} from "./artifacts.js";
import { CuckooFilter, cuckooMetricsEnabled, recordCuckooLookup, sha256HexUtf8 } from "clawql-core";
import {
  getCachedCuckooFilter,
  getCachedMerkleSnapshot,
  invalidateMemoryDbArtifactCaches,
  setCachedCuckooFilter,
  setCachedMerkleSnapshot,
  type MerkleSnapshotRow,
} from "../cache/artifact-cache.js";

const SCHEMA_VERSION = 3;

let sqlJsPromise: ReturnType<typeof initSqlJs> | null = null;

async function loadSqlJs(): Promise<ReturnType<typeof initSqlJs>> {
  if (sqlJsPromise) return sqlJsPromise;
  const require = createRequire(import.meta.url);
  const sqlEntry = require.resolve("sql.js");
  const wasmPath = join(dirname(sqlEntry), "sql-wasm.wasm");
  sqlJsPromise = initSqlJs({ locateFile: () => wasmPath });
  return sqlJsPromise;
}

/** When unset or relative, DB lives under the vault (default `memory.db`). */
export function resolveMemoryDatabasePath(vaultRoot: string): string {
  const raw = process.env.CLAWQL_MEMORY_DB_PATH?.trim();
  // One shared index path would mix orgs on a hosted gateway.
  if (!isMemoryMultiTenantMode() && raw && isAbsolute(raw)) {
    return raw;
  }
  const source =
    isMemoryMultiTenantMode() && raw && isAbsolute(raw) ? "memory.db" : raw || "memory.db";
  const rel = source.replace(/\\/g, "/").replace(/^\/+/, "");
  return resolveVaultPath(vaultRoot, rel);
}

export function memoryDbSyncEnabled(): boolean {
  if (process.env.CLAWQL_MEMORY_DB === "0") return false;
  return getObsidianVaultPath() !== null;
}

function isoNow(): string {
  return new Date().toISOString();
}

function firstH1Title(markdown: string): string | undefined {
  for (const line of markdown.split("\n")) {
    const t = line.trimStart();
    if (t.startsWith("# ")) {
      const title = t.slice(2).trim();
      if (title) return title;
    }
  }
  return undefined;
}

function extractTitle(markdown: string): string {
  const body = markdown;
  if (body.startsWith("---\n")) {
    const end = body.indexOf("\n---\n", 4);
    if (end !== -1) {
      const rest = body.slice(end + 5);
      const title = firstH1Title(rest);
      if (title) return title;
    }
  }
  const title = firstH1Title(body);
  if (title) return title;
  return slugifyTitle(basename(body, ".md"));
}

function currentSchemaVersion(db: Database): number {
  try {
    const cur = db.exec("SELECT MAX(version) AS v FROM schema_migrations");
    const cell = cur[0]?.values[0]?.[0];
    if (cell === null || cell === undefined) return 0;
    const n = Number(cell);
    return Number.isFinite(n) ? n : 0;
  } catch {
    return 0;
  }
}

function migrate(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);
  const v = currentSchemaVersion(db);
  if (v >= SCHEMA_VERSION) return;

  if (v < 1) {
    db.exec(`
      PRAGMA foreign_keys = ON;

      CREATE TABLE vault_document (
        path TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        body_sha256 TEXT NOT NULL,
        byte_length INTEGER NOT NULL,
        mtime_ms INTEGER,
        index_body_sha256 TEXT,
        chunk_strategy TEXT NOT NULL,
        indexed_at TEXT NOT NULL
      );

      CREATE TABLE vault_chunk (
        chunk_id TEXT PRIMARY KEY,
        document_path TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        char_start INTEGER NOT NULL,
        char_end INTEGER NOT NULL,
        text TEXT NOT NULL,
        content_sha256 TEXT NOT NULL,
        chunk_strategy TEXT NOT NULL,
        embedding_model TEXT,
        embedding BLOB,
        FOREIGN KEY (document_path) REFERENCES vault_document(path) ON DELETE CASCADE
      );

      CREATE INDEX idx_vault_chunk_document ON vault_chunk(document_path);

      CREATE TABLE wikilink_edge (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        from_path TEXT NOT NULL,
        to_target TEXT NOT NULL,
        to_resolved_path TEXT,
        UNIQUE(from_path, to_target)
      );

      CREATE INDEX idx_wikilink_from ON wikilink_edge(from_path);
      CREATE INDEX idx_wikilink_to_resolved ON wikilink_edge(to_resolved_path);
    `);
    db.run("INSERT INTO schema_migrations (version, name, applied_at) VALUES (1, 'initial', ?)", [
      isoNow(),
    ]);
  }

  if (v < 2) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS clawql_cuckoo_chunk_membership (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        filter_blob BLOB NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS vault_merkle_snapshot (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        root_hex TEXT NOT NULL,
        leaf_count INTEGER NOT NULL,
        tree_height INTEGER NOT NULL,
        built_at TEXT NOT NULL
      );
    `);
    db.run(
      "INSERT INTO schema_migrations (version, name, applied_at) VALUES (2, 'cuckoo_merkle_v1', ?)",
      [isoNow()]
    );
  }

  if (v < 3) {
    db.exec(`
      ALTER TABLE vault_document ADD COLUMN owner_user_id TEXT;
      ALTER TABLE vault_document ADD COLUMN visibility TEXT;
    `);
    db.run(
      "INSERT INTO schema_migrations (version, name, applied_at) VALUES (3, 'note_visibility_v1', ?)",
      [isoNow()]
    );
  }
}

export function recallSyncDbEnabled(): boolean {
  return process.env.CLAWQL_MEMORY_DB_SYNC_ON_RECALL === "1";
}

async function openOrCreateDb(absDbPath: string): Promise<Database> {
  const SQL = await loadSqlJs();
  try {
    const buf = await readFile(absDbPath);
    return new SQL.Database(buf);
  } catch {
    return new SQL.Database();
  }
}

async function persistDb(db: Database, absDbPath: string): Promise<void> {
  const data = db.export();
  await mkdir(dirname(absDbPath), { recursive: true });
  const tmp = uniqueAtomicTmpPath(absDbPath);
  await writeFile(tmp, Buffer.from(data));
  await rename(tmp, absDbPath);
  invalidateMemoryDbArtifactCaches(absDbPath);
}

/**
 * Delete one vault document and its chunks / outbound wikilink edges from memory.db.
 * No-op when memory.db sync is disabled or the DB file is missing.
 */
export function deleteDocumentFromMemoryDbEffect(
  vaultRoot: string,
  documentPath: string
): Effect.Effect<{ deleted: boolean }, MemoryError> {
  return memoryFromPromise(async () => {
    if (!memoryDbSyncEnabled()) return { deleted: false };
    const absDb = resolveMemoryDatabasePath(vaultRoot);
    let db: Database;
    try {
      db = await openOrCreateDb(absDb);
    } catch {
      return { deleted: false };
    }
    try {
      db.exec("PRAGMA foreign_keys = ON;");
      // Overwrite deleted page contents so sql.js export() does not retain title/path bytes.
      db.exec("PRAGMA secure_delete = ON;");
      migrate(db);
      const path = documentPath.replace(/\\/g, "/");
      db.run("DELETE FROM wikilink_edge WHERE from_path = ?", [path]);
      db.run("DELETE FROM wikilink_edge WHERE to_resolved_path = ?", [path]);
      db.run("DELETE FROM vault_chunk WHERE document_path = ?", [path]);
      db.run("DELETE FROM vault_document WHERE path = ?", [path]);
      await persistDb(db, absDb);
      return { deleted: true };
    } finally {
      db.close();
    }
  });
}

/** Promise façade. */
export async function deleteDocumentFromMemoryDb(
  vaultRoot: string,
  documentPath: string
): Promise<{ deleted: boolean }> {
  return Effect.runPromise(deleteDocumentFromMemoryDbEffect(vaultRoot, documentPath));
}

/**
 * After erase scrubs `log.md` / rebuilds `index.md` + `_INDEX_*`, re-ingest those
 * catalog files into memory.db and VACUUM so free-page residue of the erased title
 * is not left in `export()` bytes.
 */
export function resyncMemoryCatalogAfterEraseEffect(
  vaultRoot: string
): Effect.Effect<{ synced: number; vacuumed: boolean }, MemoryError> {
  return memoryFromPromise(async () => {
    if (!memoryDbSyncEnabled()) return { synced: 0, vacuumed: false };

    const docs: Array<{ path: string; text: string; mtimeMs: number }> = [];
    // Same paths erase/OKF/index use — honor CLAWQL_MEMORY_RECALL_SCAN_ROOT.
    const candidates = await listCatalogMarkdownRelsForErase(vaultRoot);

    for (const rel of candidates) {
      try {
        const text = await readVaultTextFile(vaultRoot, rel);
        const st = await stat(resolveVaultPath(vaultRoot, rel));
        docs.push({ path: rel.replace(/\\/g, "/"), text, mtimeMs: st.mtimeMs });
      } catch {
        /* missing catalog file */
      }
    }

    if (docs.length > 0) {
      await syncMemoryDbFromDocuments(vaultRoot, docs);
    }

    const absDb = resolveMemoryDatabasePath(vaultRoot);
    let db: Database;
    try {
      db = await openOrCreateDb(absDb);
    } catch {
      return { synced: docs.length, vacuumed: false };
    }
    try {
      db.exec("PRAGMA secure_delete = ON;");
      db.exec("VACUUM;");
      await persistDb(db, absDb);
      return { synced: docs.length, vacuumed: true };
    } finally {
      db.close();
    }
  });
}

export async function resyncMemoryCatalogAfterErase(
  vaultRoot: string
): Promise<{ synced: number; vacuumed: boolean }> {
  return Effect.runPromise(resyncMemoryCatalogAfterEraseEffect(vaultRoot));
}

/**
 * Count rows in `vault_document` for catalog-completeness checks.
 * Returns `undefined` when sync is disabled or the DB cannot be opened.
 */
export function countVaultDocumentsInMemoryDbEffect(
  vaultRoot: string
): Effect.Effect<number | undefined, never> {
  return memoryFromPromise(async () => {
    if (!memoryDbSyncEnabled()) return undefined;
    const absDb = resolveMemoryDatabasePath(vaultRoot);
    let db: Database;
    try {
      db = await openOrCreateDb(absDb);
    } catch {
      return undefined;
    }
    try {
      migrate(db);
      const row = db.exec("SELECT COUNT(*) AS n FROM vault_document");
      const cell = row[0]?.values?.[0]?.[0];
      if (cell === null || cell === undefined) return 0;
      const n = Number(cell);
      return Number.isFinite(n) ? n : undefined;
    } catch {
      return undefined;
    } finally {
      db.close();
    }
  }).pipe(Effect.catch(() => Effect.succeed(undefined)));
}

/** Promise façade for {@link countVaultDocumentsInMemoryDbEffect}. */
export async function countVaultDocumentsInMemoryDb(
  vaultRoot: string
): Promise<number | undefined> {
  return Effect.runPromise(countVaultDocumentsInMemoryDbEffect(vaultRoot));
}

/** `mtimeMs` + `size` — invalidates when `persistDb` rewrites the file. */
async function memoryDbFileSignature(absDbPath: string): Promise<string | null> {
  try {
    const st = await stat(absDbPath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return null;
  }
}

export type { MerkleSnapshotRow };

export type RecallDbArtifacts = {
  chunks: ChunkWithEmbedding[];
  cuckooPred: ((chunkId: string) => boolean) | null;
  merkleSnapshot: MerkleSnapshotRow | null;
};

function loadChunkEmbeddingsFromOpenDb(
  db: Database,
  documentPaths: string[]
): ChunkWithEmbedding[] {
  const out: ChunkWithEmbedding[] = [];
  const batch = 400;
  for (let i = 0; i < documentPaths.length; i += batch) {
    const slice = documentPaths.slice(i, i + batch);
    if (slice.length === 0) continue;
    const placeholders = slice.map(() => "?").join(",");
    const stmt = db.prepare(
      `SELECT document_path, chunk_id, text, embedding FROM vault_chunk WHERE embedding IS NOT NULL AND document_path IN (${placeholders})`
    );
    stmt.bind(slice);
    while (stmt.step()) {
      const row = stmt.getAsObject() as {
        document_path: string;
        chunk_id: string;
        text: string;
        embedding: Uint8Array;
      };
      const emb = blobToFloat32Array(new Uint8Array(row.embedding));
      if (emb.length === 0) continue;
      out.push({
        documentPath: row.document_path,
        chunkId: row.chunk_id,
        text: row.text,
        embedding: emb,
      });
    }
    stmt.free();
  }
  return out;
}

function readCuckooFilterFromOpenDb(db: Database): CuckooFilter | null {
  if (process.env.CLAWQL_CUCKOO_ENABLED !== "1") return null;
  const stmt = db.prepare(
    "SELECT filter_blob FROM clawql_cuckoo_chunk_membership WHERE id = 1 LIMIT 1"
  );
  if (!stmt.step()) {
    stmt.free();
    return null;
  }
  const row = stmt.getAsObject() as { filter_blob?: Uint8Array };
  stmt.free();
  const blob = row.filter_blob;
  if (!blob || blob.byteLength === 0) return null;
  return CuckooFilter.deserialize(new Uint8Array(blob));
}

function loadCuckooPredicateFromOpenDb(db: Database): ((chunkId: string) => boolean) | null {
  const filter = readCuckooFilterFromOpenDb(db);
  if (!filter) return null;
  return (chunkId: string) => filter.maybeContains(chunkId);
}

function loadMerkleSnapshotFromOpenDb(db: Database): MerkleSnapshotRow | null {
  const stmt = db.prepare(
    "SELECT root_hex, leaf_count, tree_height, built_at FROM vault_merkle_snapshot WHERE id = 1 LIMIT 1"
  );
  if (!stmt.step()) {
    stmt.free();
    return null;
  }
  const row = stmt.getAsObject() as {
    root_hex: string;
    leaf_count: number;
    tree_height: number;
    built_at: string;
  };
  stmt.free();
  return {
    rootHex: row.root_hex,
    leafCount: Number(row.leaf_count),
    treeHeight: Number(row.tree_height),
    builtAt: row.built_at,
  };
}

/**
 * Single sql.js session for recall: chunk embeddings, optional Cuckoo predicate, optional Merkle row.
 * Prefer this over separate loaders when multiple are needed (fewer WASM DB opens).
 */
export function loadRecallDbArtifactsEffect(
  vaultRoot: string,
  documentPaths: string[],
  opts: { loadChunks: boolean; loadCuckoo: boolean; loadMerkle: boolean }
): Effect.Effect<RecallDbArtifacts, MemoryError> {
  return memoryFromPromise(async () => {
    const empty: RecallDbArtifacts = {
      chunks: [],
      cuckooPred: null,
      merkleSnapshot: null,
    };
    if (!memoryDbSyncEnabled()) return empty;

    const absDb = resolveMemoryDatabasePath(vaultRoot);
    const db = await openOrCreateDb(absDb);
    try {
      db.exec("PRAGMA foreign_keys = ON;");
      migrate(db);
      const chunks =
        opts.loadChunks && documentPaths.length > 0
          ? loadChunkEmbeddingsFromOpenDb(db, documentPaths)
          : [];
      const cuckooPred = opts.loadCuckoo ? loadCuckooPredicateFromOpenDb(db) : null;
      const merkleSnapshot = opts.loadMerkle ? loadMerkleSnapshotFromOpenDb(db) : null;
      return { chunks, cuckooPred, merkleSnapshot };
    } finally {
      db.close();
    }
  });
}

/** Promise façade. */
export async function loadRecallDbArtifacts(
  vaultRoot: string,
  documentPaths: string[],
  opts: { loadChunks: boolean; loadCuckoo: boolean; loadMerkle: boolean }
): Promise<RecallDbArtifacts> {
  return Effect.runPromise(loadRecallDbArtifactsEffect(vaultRoot, documentPaths, opts));
}

function defaultScanRoot(): string {
  const v = process.env.CLAWQL_MEMORY_RECALL_SCAN_ROOT;
  if (v === undefined) return "Memory";
  const t = v.trim();
  return t === "" ? "" : t;
}

function envInt(key: string, def: number): number {
  const v = process.env[key]?.trim();
  if (!v) return def;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : def;
}

/**
 * Upsert indexed rows for the given vault Markdown snapshots (single transaction + one disk flush).
 * Callers should hold the vault write lock when writes must serialize with `memory_ingest`.
 */
type OldChunkEmb = { blob: Uint8Array; model: string | null };

async function loadExistingChunkEmbeddings(
  db: Database,
  paths: string[]
): Promise<Map<string, Map<string, OldChunkEmb>>> {
  const out = new Map<string, Map<string, OldChunkEmb>>();
  const sel = db.prepare(
    "SELECT chunk_id, embedding, embedding_model FROM vault_chunk WHERE document_path = ?"
  );
  for (const path of paths) {
    const m = new Map<string, OldChunkEmb>();
    sel.bind([path]);
    while (sel.step()) {
      const row = sel.getAsObject() as {
        chunk_id: string;
        embedding: Uint8Array | null;
        embedding_model: string | null;
      };
      if (row.embedding && row.embedding.byteLength > 0) {
        m.set(row.chunk_id, {
          blob: new Uint8Array(row.embedding),
          model: row.embedding_model,
        });
      }
    }
    sel.reset();
    out.set(path, m);
  }
  sel.free();
  return out;
}

/** Load path → body_sha256 for skip-unchanged sync. */
export function loadExistingBodyShaByPath(
  db: Database,
  paths: readonly string[]
): Map<string, string> {
  const out = new Map<string, string>();
  if (paths.length === 0) return out;
  const sel = db.prepare("SELECT path, body_sha256 FROM vault_document WHERE path = ?");
  try {
    for (const path of paths) {
      sel.bind([path]);
      if (sel.step()) {
        const row = sel.getAsObject() as { path: string; body_sha256: string };
        if (row.body_sha256) out.set(path, row.body_sha256);
      }
      sel.reset();
    }
  } finally {
    sel.free();
  }
  return out;
}

/** Existing vault_document titles for wikilink slug resolution on partial sync (S2(b)). */
function loadExistingTitlesByPath(db: Database): Map<string, string> {
  const out = new Map<string, string>();
  try {
    const res = db.exec("SELECT path, title FROM vault_document");
    const table = res[0];
    if (!table) return out;
    for (const row of table.values) {
      const path = String(row[0] ?? "");
      const title = String(row[1] ?? "");
      if (path) out.set(path, title);
    }
  } catch {
    /* empty / missing table */
  }
  return out;
}

function mergeSlugMapWithExistingTitles(
  slugMap: Map<string, string>,
  existingTitles: Map<string, string>,
  batchPaths: ReadonlySet<string>
): void {
  for (const [path, title] of existingTitles) {
    if (batchPaths.has(path)) continue;
    const baseSlug = slugifyTitle(basename(path).replace(/\.(md|cqk)$/i, ""));
    if (!slugMap.has(baseSlug)) slugMap.set(baseSlug, path);
    const t = title.trim();
    if (t) {
      const titleSlug = slugifyTitle(t);
      if (!slugMap.has(titleSlug)) slugMap.set(titleSlug, path);
    }
  }
}

export function syncMemoryDbFromDocumentsEffect(
  vaultRoot: string,
  documents: { path: string; text: string; mtimeMs: number }[],
  options?: { readonly databasePath?: string }
): Effect.Effect<void, MemoryError> {
  return memoryFromPromise(async () => {
    if (!memoryDbSyncEnabled() || documents.length === 0) return;

    const absDb = options?.databasePath ?? resolveMemoryDatabasePath(vaultRoot);
    const db = await openOrCreateDb(absDb);
    try {
      db.exec("PRAGMA foreign_keys = ON;");
      migrate(db);

      const normPaths = documents.map((d) => d.path.replace(/\\/g, "/"));
      const existingBodySha = loadExistingBodyShaByPath(db, normPaths);
      const docsWithSha = documents.map((doc, i) => {
        const path = normPaths[i]!;
        const bodySha = sha256HexUtf8(doc.text);
        return { doc, path, bodySha, unchanged: existingBodySha.get(path) === bodySha };
      });
      const dirty = docsWithSha.filter((d) => !d.unchanged);
      // Nothing changed — skip chunk rewrite, embeddings, and sql.js export.
      if (dirty.length === 0) return;

      const dirtyPaths = dirty.map((d) => d.path);
      const vb = effectiveVectorBackend();
      const oldEmbByPath =
        vb === "sqlite"
          ? await loadExistingChunkEmbeddings(db, dirtyPaths)
          : new Map<string, Map<string, OldChunkEmb>>();
      const pgChunkMap =
        vb === "postgres" ? await loadPostgresChunkVectorsByPaths(dirtyPaths) : new Map();
      const embedConfig = resolveEmbeddingConfig();

      type PlannedChunk = {
        id: string;
        ordinal: number;
        charStart: number;
        charEnd: number;
        text: string;
        contentSha256: string;
        floatVec: Float32Array | null;
        embeddingModel: string | null;
      };

      const planned: {
        doc: (typeof documents)[0];
        path: string;
        plan: ReturnType<typeof planVaultMarkdownChunks>;
        chunks: PlannedChunk[];
        bodySha: string;
      }[] = [];

      const toEmbedTexts: string[] = [];
      const toEmbedRef: { pi: number; ci: number }[] = [];

      const embedPolicy = await Effect.runPromise(
        loadDocumentDataPolicyEffect({
          orgId: getMcpRequestContext()?.orgId ?? getMcpRequestContext()?.tenantId,
        })
      );
      const httpEmbedDestination = destinationFromAiProvider(null);

      for (const { doc, path, bodySha } of dirty) {
        const plan = planVaultMarkdownChunks(doc.text);
        const labels = readIfcLabelsFromMarkdown(doc.text);
        const skipHttpEmbed =
          embedConfig?.provider === "http" &&
          !decideDocumentRelease({
            policy: embedPolicy,
            labels,
            isDocument: isDocumentNote({ path, labels }),
            destination: httpEmbedDestination,
          }).release;
        const oldMap = oldEmbByPath.get(path) ?? new Map<string, OldChunkEmb>();
        const chunks: PlannedChunk[] = [];

        for (const c of plan.chunks) {
          const id = vaultChunkId(path, CHUNK_STRATEGY_PARAGRAPH_V1, c.ordinal, c.contentSha256);

          if (embedConfig && !skipHttpEmbed) {
            if (vb === "sqlite") {
              const prev = oldMap.get(id);
              if (prev && prev.model === embedConfig.model) {
                chunks.push({
                  id,
                  ordinal: c.ordinal,
                  charStart: c.charStart,
                  charEnd: c.charEnd,
                  text: c.text,
                  contentSha256: c.contentSha256,
                  floatVec: blobToFloat32Array(prev.blob),
                  embeddingModel: embedConfig.model,
                });
                continue;
              }
            } else if (vb === "postgres") {
              const prev = pgChunkMap.get(id);
              if (prev && prev.model === embedConfig.model) {
                chunks.push({
                  id,
                  ordinal: c.ordinal,
                  charStart: c.charStart,
                  charEnd: c.charEnd,
                  text: c.text,
                  contentSha256: c.contentSha256,
                  floatVec: prev.vector,
                  embeddingModel: embedConfig.model,
                });
                continue;
              }
            }
            toEmbedTexts.push(c.text);
            toEmbedRef.push({ pi: planned.length, ci: chunks.length });
            chunks.push({
              id,
              ordinal: c.ordinal,
              charStart: c.charStart,
              charEnd: c.charEnd,
              text: c.text,
              contentSha256: c.contentSha256,
              floatVec: null,
              embeddingModel: null,
            });
            continue;
          }

          chunks.push({
            id,
            ordinal: c.ordinal,
            charStart: c.charStart,
            charEnd: c.charEnd,
            text: c.text,
            contentSha256: c.contentSha256,
            floatVec: null,
            embeddingModel: null,
          });
        }

        planned.push({ doc, path, plan, chunks, bodySha });
      }

      if (embedConfig && toEmbedTexts.length > 0) {
        try {
          const { vectors, model } = await embedTexts(toEmbedTexts, embedConfig);
          for (let i = 0; i < toEmbedRef.length; i++) {
            const ref = toEmbedRef[i]!;
            const vec = vectors[i];
            if (!vec) continue;
            const row = planned[ref.pi]!.chunks[ref.ci]!;
            row.floatVec = vec;
            row.embeddingModel = model;
          }
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e);
          console.error(`[clawql-mcp] memory.db embedding sync failed: ${msg}`);
          // Vectors are mandatory for memory — do not silently write NULL embeddings.
          if (!allowKeywordOnlyMemory()) {
            throw new Error(
              `memory.db embedding sync failed (vectors required for memory_recall): ${msg}`,
              { cause: e }
            );
          }
        }
      }

      // Slug map: batch docs first, then existing DB titles (partial sync / S2(b)).
      const slugMap = buildSlugToVaultPath(documents);
      mergeSlugMapWithExistingTitles(slugMap, loadExistingTitlesByPath(db), new Set(normPaths));
      const indexedAt = isoNow();

      const delDoc = db.prepare("DELETE FROM vault_document WHERE path = ?");
      const insDoc = db.prepare(
        `INSERT INTO vault_document (
        path, title, body_sha256, byte_length, mtime_ms, index_body_sha256, chunk_strategy, indexed_at,
        owner_user_id, visibility
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      const insChunk = db.prepare(
        `INSERT INTO vault_chunk (
        chunk_id, document_path, ordinal, char_start, char_end, text, content_sha256, chunk_strategy, embedding_model, embedding
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      const delEdges = db.prepare("DELETE FROM wikilink_edge WHERE from_path = ?");
      const insEdge = db.prepare(
        `INSERT OR REPLACE INTO wikilink_edge (from_path, to_target, to_resolved_path) VALUES (?, ?, ?)`
      );

      let artifactPayload: MemoryArtifactPayload = { cuckooBlob: null, merkle: null };
      db.run("BEGIN");
      try {
        for (const { doc, path, plan, chunks, bodySha } of planned) {
          const byteLen = Buffer.byteLength(doc.text, "utf8");
          const title = extractTitle(doc.text);

          delEdges.run([path]);
          delDoc.run([path]);

          const access = noteAccessFromMarkdown(doc.text);
          insDoc.run([
            path,
            title,
            bodySha,
            byteLen,
            doc.mtimeMs,
            plan.indexBodySha256,
            plan.strategy,
            indexedAt,
            access.ownerUserId ?? null,
            access.visibility === "unreadable" ? "unreadable" : access.visibility,
          ]);

          const dualVecToSqlite = vectorDualWriteToMemoryDb();
          for (const c of chunks) {
            const embBlob = dualVecToSqlite && c.floatVec ? float32ArrayToBlob(c.floatVec) : null;
            const embModel = dualVecToSqlite && c.floatVec ? c.embeddingModel : null;
            insChunk.run([
              c.id,
              path,
              c.ordinal,
              c.charStart,
              c.charEnd,
              c.text,
              c.contentSha256,
              plan.strategy,
              embModel,
              embBlob,
            ]);
          }

          for (const target of extractWikilinkTargets(doc.text)) {
            const slug = slugifyTitle(target);
            const resolved = slugMap.get(slug) ?? null;
            insEdge.run([path, target, resolved]);
          }
        }
        // Refresh edges for unchanged notes so new/renamed titles resolve without
        // rewriting their chunks or embeddings.
        for (const { doc, path, unchanged } of docsWithSha) {
          if (!unchanged) continue;
          delEdges.run([path]);
          for (const target of extractWikilinkTargets(doc.text)) {
            const slug = slugifyTitle(target);
            const resolved = slugMap.get(slug) ?? null;
            insEdge.run([path, target, resolved]);
          }
        }
        artifactPayload = rebuildSqliteMemoryArtifacts(db);
        db.run("COMMIT");
      } catch (e) {
        db.run("ROLLBACK");
        throw e;
      } finally {
        delDoc.free();
        insDoc.free();
        insChunk.free();
        delEdges.free();
        insEdge.free();
      }

      await persistDb(db, absDb);

      await syncMemoryArtifactsToPostgres(artifactPayload.cuckooBlob, artifactPayload.merkle);

      if (vb === "postgres" && embedConfig) {
        try {
          await upsertPostgresChunkVectors(
            planned.map((p) => ({
              path: p.path,
              chunks: p.chunks.map((c) => ({
                id: c.id,
                text: c.text,
                floatVec: c.floatVec,
                embeddingModel: c.embeddingModel,
              })),
            }))
          );
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e);
          console.error(`[clawql-mcp] postgres vector sync failed: ${msg}`);
        }
      }
    } finally {
      db.close();
    }
  });
}

/** Promise façade. */
export async function syncMemoryDbFromDocuments(
  vaultRoot: string,
  documents: { path: string; text: string; mtimeMs: number }[]
): Promise<void> {
  return Effect.runPromise(syncMemoryDbFromDocumentsEffect(vaultRoot, documents));
}

export type VaultScanDocument = { path: string; text: string; mtimeMs: number };

export type VaultScanCollectResult = {
  readonly documents: VaultScanDocument[];
  /** Paths returned by the listing walk (before per-note reads). */
  readonly listed: number;
  /** Notes listed but unreadable (permissions, decrypt, etc.). */
  readonly skipped: readonly string[];
};

/**
 * Walk the recall scan root.
 * Incremental sync (`strict: false`) swallows listing failures as an empty set.
 * Rebuild (`strict: true`) fails the listing and tracks skipped note reads.
 */
async function collectVaultScanRootDocuments(
  vaultRoot: string,
  options?: { readonly strict?: boolean }
): Promise<VaultScanCollectResult> {
  const strict = options?.strict === true;
  // Incremental sync honors CLAWQL_MEMORY_RECALL_MAX_FILES (0 = uncapped / C7).
  // Rebuild always walks the full scan root — a positive cap would drop notes from
  // memory.db on recovery while incremental sync would have left those rows alone.
  const maxFiles = strict ? 0 : envInt("CLAWQL_MEMORY_RECALL_MAX_FILES", 0);
  const scanRoot = defaultScanRoot();
  let rels: string[];
  try {
    rels = await listVaultMarkdownRelPaths(vaultRoot, scanRoot, maxFiles);
  } catch (cause) {
    if (!strict) return { documents: [], listed: 0, skipped: [] };
    const detail = cause instanceof Error ? cause.message : String(cause);
    throw new Error(
      `memory rebuild: failed to list scan root "${scanRoot}" under ${vaultRoot}: ${detail}`,
      { cause }
    );
  }
  const documents: VaultScanDocument[] = [];
  const skipped: string[] = [];
  const now = Date.now();
  for (const rel of rels) {
    try {
      const text = await readVaultTextFile(vaultRoot, rel);
      documents.push({ path: rel, text, mtimeMs: now });
    } catch {
      if (strict) skipped.push(rel);
      /* incremental sync still swallows per-note read errors */
    }
  }
  if (strict && rels.length > 0 && documents.length === 0) {
    throw new Error(
      `memory rebuild: listed ${rels.length} note(s) under "${scanRoot}" but none were readable`
    );
  }
  return { documents, listed: rels.length, skipped };
}

/** Full scan of the configured recall subtree — for `memory_ingest` refresh after writes. */
export function syncMemoryDbForVaultScanRootEffect(
  vaultRoot: string
): Effect.Effect<void, MemoryError> {
  return memoryFromPromise(async () => {
    if (!memoryDbSyncEnabled()) return;
    const { documents } = await collectVaultScanRootDocuments(vaultRoot, { strict: false });
    if (documents.length === 0) return;
    await syncMemoryDbFromDocuments(vaultRoot, documents);
  });
}

/** Promise façade. */
export async function syncMemoryDbForVaultScanRoot(vaultRoot: string): Promise<void> {
  return Effect.runPromise(syncMemoryDbForVaultScanRootEffect(vaultRoot));
}

export type RebuildMemoryDbResult = {
  /** Notes listed but skipped because they could not be read. */
  readonly skipped: number;
  readonly listed: number;
};

/**
 * Operator recovery rebuild: write a fresh `memory.db` (temp → full sync → atomic rename).
 * Does not reuse body_sha256 short-circuit — damaged chunks / stale embeddings still match
 * hashes on incremental sync, so rebuild must start from an empty database.
 * Listing failures abort (no empty overwrite). A truly empty scan root may still write
 * an empty database. Unreadable notes are counted in `skipped` and omitted from the DB.
 */
export function rebuildMemoryDbForVaultScanRootEffect(
  vaultRoot: string
): Effect.Effect<RebuildMemoryDbResult, MemoryError> {
  return Effect.gen(function* () {
    if (!memoryDbSyncEnabled()) return { skipped: 0, listed: 0 };

    const collected = yield* Effect.tryPromise({
      try: () => collectVaultScanRootDocuments(vaultRoot, { strict: true }),
      catch: (cause) =>
        new MemoryError({
          reason: cause instanceof Error ? cause.message : String(cause),
          cause,
        }),
    });

    const absDb = resolveMemoryDatabasePath(vaultRoot);
    const tmp = uniqueAtomicTmpPath(`${absDb}.rebuild`);
    yield* Effect.tryPromise({
      try: async () => {
        try {
          if (collected.documents.length === 0) {
            const SQL = await loadSqlJs();
            const db = new SQL.Database();
            try {
              db.exec("PRAGMA foreign_keys = ON;");
              migrate(db);
              await persistDb(db, tmp);
            } finally {
              db.close();
            }
          } else {
            await Effect.runPromise(
              syncMemoryDbFromDocumentsEffect(vaultRoot, collected.documents, {
                databasePath: tmp,
              })
            );
          }
          await mkdir(dirname(absDb), { recursive: true });
          await rename(tmp, absDb);
          invalidateMemoryDbArtifactCaches(absDb);
        } catch (err) {
          try {
            await unlink(tmp);
          } catch {
            /* ignore missing tmp */
          }
          throw err;
        }
      },
      catch: (cause) =>
        new MemoryError({
          reason: cause instanceof Error ? cause.message : String(cause),
          cause,
        }),
    });

    return { skipped: collected.skipped.length, listed: collected.listed };
  });
}

/** Promise façade. */
export async function rebuildMemoryDbForVaultScanRoot(
  vaultRoot: string
): Promise<RebuildMemoryDbResult> {
  return Effect.runPromise(rebuildMemoryDbForVaultScanRootEffect(vaultRoot));
}

/** Load chunk rows with non-null embeddings for `memory_recall` vector KNN. */
export function loadChunkEmbeddingsForDocumentsEffect(
  vaultRoot: string,
  documentPaths: string[]
): Effect.Effect<ChunkWithEmbedding[], MemoryError> {
  return memoryFromPromise(async () => {
    if (!memoryDbSyncEnabled() || documentPaths.length === 0) return [];
    const absDb = resolveMemoryDatabasePath(vaultRoot);
    const db = await openOrCreateDb(absDb);
    try {
      db.exec("PRAGMA foreign_keys = ON;");
      migrate(db);
      return loadChunkEmbeddingsFromOpenDb(db, documentPaths);
    } finally {
      db.close();
    }
  });
}

/** Promise façade. */
export async function loadChunkEmbeddingsForDocuments(
  vaultRoot: string,
  documentPaths: string[]
): Promise<ChunkWithEmbedding[]> {
  return Effect.runPromise(loadChunkEmbeddingsForDocumentsEffect(vaultRoot, documentPaths));
}

/** Load stored wikilink rows for graph merge (paths normalized with `/`). */
export function loadWikilinkEdgesFromDatabaseEffect(
  vaultRoot: string,
  fromPaths: string[]
): Effect.Effect<{ fromPath: string; toPath: string }[], MemoryError> {
  return memoryFromPromise(async () => {
    if (!memoryDbSyncEnabled() || fromPaths.length === 0) return [];
    const absDb = resolveMemoryDatabasePath(vaultRoot);
    const db = await openOrCreateDb(absDb);
    try {
      db.exec("PRAGMA foreign_keys = ON;");
      migrate(db);
      const out: { fromPath: string; toPath: string }[] = [];
      const chunk = 400;
      for (let i = 0; i < fromPaths.length; i += chunk) {
        const slice = fromPaths.slice(i, i + chunk);
        if (slice.length === 0) continue;
        const placeholders = slice.map(() => "?").join(",");
        const stmt = db.prepare(
          `SELECT from_path, to_resolved_path FROM wikilink_edge WHERE from_path IN (${placeholders}) AND to_resolved_path IS NOT NULL`
        );
        stmt.bind(slice);
        while (stmt.step()) {
          const row = stmt.getAsObject() as { from_path: string; to_resolved_path: string };
          out.push({ fromPath: row.from_path, toPath: row.to_resolved_path });
        }
        stmt.free();
      }
      return out;
    } finally {
      db.close();
    }
  });
}

/** Promise façade. */
export async function loadWikilinkEdgesFromDatabase(
  vaultRoot: string,
  fromPaths: string[]
): Promise<{ fromPath: string; toPath: string }[]> {
  return Effect.runPromise(loadWikilinkEdgesFromDatabaseEffect(vaultRoot, fromPaths));
}

/**
 * When **`CLAWQL_CUCKOO_ENABLED=1`**, returns whether `chunk_id` might be in the indexed set
 * (no false negatives for indexed ids; false positives possible). Otherwise **`null`**.
 */
export function chunkIdMaybeInMemoryIndexEffect(
  vaultRoot: string,
  chunkId: string
): Effect.Effect<boolean | null, MemoryError> {
  return memoryFromPromise(async () => {
    if (process.env.CLAWQL_CUCKOO_ENABLED !== "1") return null;
    if (!memoryDbSyncEnabled()) return null;
    const absDb = resolveMemoryDatabasePath(vaultRoot);
    const sig = await memoryDbFileSignature(absDb);
    const metrics = cuckooMetricsEnabled();
    if (!metrics && sig) {
      const hit = getCachedCuckooFilter(absDb, sig);
      if (hit !== undefined) {
        return hit.maybeContains(chunkId);
      }
    }
    const db = await openOrCreateDb(absDb);
    try {
      db.exec("PRAGMA foreign_keys = ON;");
      migrate(db);
      const filter = readCuckooFilterFromOpenDb(db);
      if (!filter) return null;
      if (sig) setCachedCuckooFilter(absDb, sig, filter);
      const maybe = filter.maybeContains(chunkId);
      if (metrics) {
        const stmt = db.prepare("SELECT 1 FROM vault_chunk WHERE chunk_id = ? LIMIT 1");
        stmt.bind([chunkId]);
        const presentInDb = stmt.step();
        stmt.free();
        recordCuckooLookup({ filterSaysMaybe: maybe, presentInDb });
      }
      return maybe;
    } finally {
      db.close();
    }
  });
}

/** Promise façade. */
export async function chunkIdMaybeInMemoryIndex(
  vaultRoot: string,
  chunkId: string
): Promise<boolean | null> {
  return Effect.runPromise(chunkIdMaybeInMemoryIndexEffect(vaultRoot, chunkId));
}

/** Last persisted Cuckoo row timestamp (cross-process), for health checks. */
export function loadCuckooArtifactUpdatedAtEffect(
  vaultRoot: string
): Effect.Effect<string | null, MemoryError> {
  return memoryFromPromise(async () => {
    if (process.env.CLAWQL_CUCKOO_ENABLED !== "1") return null;
    if (!memoryDbSyncEnabled()) return null;
    const absDb = resolveMemoryDatabasePath(vaultRoot);
    const db = await openOrCreateDb(absDb);
    try {
      db.exec("PRAGMA foreign_keys = ON;");
      migrate(db);
      const stmt = db.prepare(
        "SELECT updated_at FROM clawql_cuckoo_chunk_membership WHERE id = 1 LIMIT 1"
      );
      if (!stmt.step()) {
        stmt.free();
        return null;
      }
      const row = stmt.getAsObject() as { updated_at: string };
      stmt.free();
      return row.updated_at ?? null;
    } finally {
      db.close();
    }
  });
}

/** Promise façade. */
export async function loadCuckooArtifactUpdatedAt(vaultRoot: string): Promise<string | null> {
  return Effect.runPromise(loadCuckooArtifactUpdatedAtEffect(vaultRoot));
}

/**
 * Loads the Cuckoo filter once for **`memory_recall`** vector consistency checks.
 * Returns **`null`** when disabled, no blob, or DB off — otherwise **`(chunkId) => maybeContains`**.
 */
export function loadCuckooMembershipPredicateEffect(
  vaultRoot: string
): Effect.Effect<((chunkId: string) => boolean) | null, MemoryError> {
  return memoryFromPromise(async () => {
    if (process.env.CLAWQL_CUCKOO_ENABLED !== "1") return null;
    if (!memoryDbSyncEnabled()) return null;
    const absDb = resolveMemoryDatabasePath(vaultRoot);
    const sig = await memoryDbFileSignature(absDb);
    if (sig) {
      const hit = getCachedCuckooFilter(absDb, sig);
      if (hit !== undefined) {
        return (chunkId: string) => hit.maybeContains(chunkId);
      }
    }
    const db = await openOrCreateDb(absDb);
    try {
      db.exec("PRAGMA foreign_keys = ON;");
      migrate(db);
      const filter = readCuckooFilterFromOpenDb(db);
      if (!filter) return null;
      if (sig) setCachedCuckooFilter(absDb, sig, filter);
      return (chunkId: string) => filter.maybeContains(chunkId);
    } finally {
      db.close();
    }
  });
}

/** Promise façade. */
export async function loadCuckooMembershipPredicate(
  vaultRoot: string
): Promise<((chunkId: string) => boolean) | null> {
  return Effect.runPromise(loadCuckooMembershipPredicateEffect(vaultRoot));
}

/** Latest Merkle snapshot row from `memory.db`, if present. */
export function loadVaultMerkleSnapshotFromDbEffect(
  vaultRoot: string
): Effect.Effect<MerkleSnapshotRow | null, MemoryError> {
  return memoryFromPromise(async () => {
    if (!memoryDbSyncEnabled()) return null;
    const absDb = resolveMemoryDatabasePath(vaultRoot);
    const sig = await memoryDbFileSignature(absDb);
    if (sig) {
      const hit = getCachedMerkleSnapshot(absDb, sig);
      if (hit !== undefined) return hit;
    }
    const db = await openOrCreateDb(absDb);
    try {
      db.exec("PRAGMA foreign_keys = ON;");
      migrate(db);
      const row = loadMerkleSnapshotFromOpenDb(db);
      if (sig) setCachedMerkleSnapshot(absDb, sig, row);
      return row;
    } finally {
      db.close();
    }
  });
}

/** Promise façade. */
export async function loadVaultMerkleSnapshotFromDb(
  vaultRoot: string
): Promise<MerkleSnapshotRow | null> {
  return Effect.runPromise(loadVaultMerkleSnapshotFromDbEffect(vaultRoot));
}
