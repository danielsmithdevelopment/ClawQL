/**
 * Full memory erasure — vault + derived indexes + crypto-shred key destruction.
 *
 * WORM records opaque pathId + contentHash only (never readable path or body).
 * Erased content hashes land on an export deny-list.
 */

import { unlink } from "node:fs/promises";
import { Cause, Effect, Exit } from "effect";
import type { Named, PrincipalId, VaultPath } from "clawql-gdp";
import {
  eraseAuthorizedEffect,
  type EraseAuthorized,
  type EraseAuthorizedEvidence,
} from "../proofs/erase-authorized.js";

export { eraseAuthorizedEffect, type EraseAuthorized, type EraseAuthorizedEvidence };

import { getObsidianVaultPath } from "../vault/config.js";
import {
  readVaultFileRaw,
  readVaultTextFile,
  resolveVaultPath,
  withVaultWriteLock,
} from "../vault/utils.js";
import { deleteDocumentFromMemoryDb } from "../db/memory-db.js";
import { deletePostgresChunkVectorsByPaths } from "../vector/pgvector.js";
import { deleteOntologyRowsByVaultNotePath } from "../ontology/ontology-erase.js";
import {
  appendErasureDenyEffect,
  appendErasureTombstoneEffect,
  deletePathMapEntry,
  destroyNoteKey,
  extractNoteIdFromEnvelope,
  isEncryptedVaultEnvelope,
  lookupPathMapByPath,
  memoryCryptoShredEnabled,
  sha256Hex,
  upsertPathMapEntry,
} from "../crypto/shred.js";
import { emitMemoryWormEventEffect } from "../okf/worm-events.js";
import { memoryGitBackendEnabled } from "../vault/git-backend.js";

export type MemoryEraseInput = {
  /** Vault-relative path, e.g. Memory/eng/note.md */
  path: string;
  correlationId?: string;
};

export type MemoryEraseStores = {
  vault: boolean;
  memoryDb: boolean;
  pgvector: boolean;
  ontology: boolean;
  /** Per-note encryption key destroyed (crypto-shred). */
  cryptoKey: boolean;
  /** Readable path row removed from erasable path-map. */
  pathMap: boolean;
  /** OKF `log.md` lines naming the note redacted. */
  okfLog: boolean;
  /** Provider / OKF `index.md` rebuilt without the note. */
  indexPage: boolean;
};

export type MemoryEraseResult = {
  ok: boolean;
  /**
   * Primary stores erased, but OKF log scrub and/or index rebuild failed (DD5).
   * Callers and WORM must treat catalog privacy as incomplete.
   */
  incomplete?: boolean;
  incompleteReasons?: string[];
  /** Opaque id for WORM / Evidence — never the readable vault path. */
  pathId?: string;
  /** SHA-256 of prior plaintext body. */
  contentHash?: string;
  noteId?: string;
  erased?: MemoryEraseStores;
  /** Deny-list path for export jobs. */
  denyListUpdated?: boolean;
  exportNote?: string;
  error?: string;
};

function normalizeRelPath(path: string): string {
  const cleaned = path.trim().replace(/\\/g, "/").replace(/^\/+/, "");
  if (!cleaned || cleaned.split("/").some((p) => p === "..")) {
    throw new Error(`Invalid vault-relative path: ${path}`);
  }
  return cleaned;
}

type EraseLockState = {
  contentHash?: string;
  noteId?: string;
  vaultErased: boolean;
  cryptoKeyDestroyed: boolean;
  pathMapDeleted: boolean;
  pathId?: string;
  /** True when the on-disk note was a crypto-shred envelope before erase. */
  wasEncryptedEnvelope: boolean;
  /**
   * True when git history for this path contains a non-envelope (plaintext) blob
   * (audit U3 — crypto-shred enabled after a plaintext commit).
   */
  gitHistoryHadPlaintext: boolean;
  memoryDbErased: boolean;
  pgvectorErased: boolean;
  ontologyErased: boolean;
  okfLogRedacted: boolean;
  indexPageRebuilt: boolean;
  okfLogError?: string;
  indexPageError?: string;
};

/** Probe git history for any plaintext (non-envelope) revision of `rel` (audit U3). */
async function gitHistoryHadPlaintextBlob(vault: string, rel: string): Promise<boolean> {
  try {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileAsync = promisify(execFile);
    const { stdout } = await execFileAsync(
      "git",
      ["-C", vault, "log", "--all", "--pretty=format:%H", "--", rel],
      { maxBuffer: 4 * 1024 * 1024 }
    );
    const shas = stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const sha of shas) {
      try {
        const { stdout: blob } = await execFileAsync(
          "git",
          ["-C", vault, "show", `${sha}:${rel}`],
          { maxBuffer: 8 * 1024 * 1024 }
        );
        if (blob && !isEncryptedVaultEnvelope(blob)) return true;
      } catch {
        /* blob missing at this revision */
      }
    }
  } catch {
    /* not a git vault */
  }
  return false;
}

function causeMessage(cause: Cause.Cause<unknown>): string {
  const squashed = Cause.squash(cause);
  if (squashed instanceof Error) return squashed.message;
  return String(squashed);
}

/** Absolute IO inside the vault write lock (Promise only at this host edge). */
async function eraseUnderVaultLock(
  vault: string,
  rel: string,
  state: EraseLockState
): Promise<void> {
  try {
    const body = await readVaultTextFile(vault, rel);
    state.contentHash = sha256Hex(body);
  } catch {
    try {
      const raw = await readVaultFileRaw(vault, rel);
      if (isEncryptedVaultEnvelope(raw)) {
        state.noteId = extractNoteIdFromEnvelope(raw);
        const hashLine = raw.match(/content_hash:\s*sha256:([a-f0-9]{64})/i);
        if (hashLine?.[1]) state.contentHash = hashLine[1];
      }
    } catch {
      /* missing */
    }
  }

  try {
    const raw = await readVaultFileRaw(vault, rel);
    if (isEncryptedVaultEnvelope(raw)) {
      state.wasEncryptedEnvelope = true;
      state.noteId = state.noteId ?? extractNoteIdFromEnvelope(raw);
    }
  } catch {
    /* missing */
  }

  // U3: inspect history before unlink — plaintext commits survive crypto-shred.
  state.gitHistoryHadPlaintext = await gitHistoryHadPlaintextBlob(vault, rel);

  const mapped = await lookupPathMapByPath(vault, rel);
  state.pathId = mapped?.pathId;
  state.noteId = state.noteId ?? mapped?.noteId;
  if (!state.contentHash && mapped?.contentHash) state.contentHash = mapped.contentHash;
  if (!state.pathId) {
    const created = await upsertPathMapEntry(vault, {
      path: rel,
      noteId: state.noteId,
      contentHash: state.contentHash,
    });
    state.pathId = created.pathId;
  }

  const abs = resolveVaultPath(vault, rel);
  try {
    await unlink(abs);
    state.vaultErased = true;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (!/ENOENT|no such file/i.test(msg)) throw e;
  }

  if (state.noteId) {
    state.cryptoKeyDestroyed = await destroyNoteKey(vault, state.noteId);
  } else if (memoryCryptoShredEnabled()) {
    state.cryptoKeyDestroyed = false;
  }

  const removed = await deletePathMapEntry(vault, rel);
  state.pathMapDeleted = Boolean(removed);
  if (removed?.pathId) state.pathId = removed.pathId;

  try {
    await deleteDocumentFromMemoryDb(vault, rel);
    state.memoryDbErased = true;
  } catch {
    state.memoryDbErased = false;
  }
  try {
    await deletePostgresChunkVectorsByPaths([rel]);
    state.pgvectorErased = true;
  } catch {
    state.pgvectorErased = false;
  }
  try {
    await deleteOntologyRowsByVaultNotePath(vault, rel);
    state.ontologyErased = true;
  } catch {
    state.ontologyErased = false;
  }

  // C6 / DD4: scrub + rebuild always when files exist (off flags gate new writes only).
  try {
    const { redactOkfMemoryLogForPath } = await import("../okf/log.js");
    await redactOkfMemoryLogForPath(vault, rel, state.pathId);
    // Scrub completed without throw — catalog log no longer names this path (or never did).
    state.okfLogRedacted = true;
  } catch (e: unknown) {
    state.okfLogRedacted = false;
    state.okfLogError = e instanceof Error ? e.message : String(e);
  }
  try {
    const { updateProviderIndexPage } = await import("../vault/provider-index.js");
    await updateProviderIndexPage(vault, {
      forErase: true,
      // Drop the erased note from the warm lexical snapshot (keep cache warm).
      lexicalDeletes: [rel],
    });
    state.indexPageRebuilt = true;
  } catch (e: unknown) {
    state.indexPageRebuilt = false;
    state.indexPageError = e instanceof Error ? e.message : String(e);
  }
}

/**
 * Erase one vault note and every in-tree derived index copy (Effect primary).
 * Crypto-shred: destroy per-note key so git/R2 history ciphertext is unreadable.
 * WORM: pathId + contentHash only.
 *
 * Prefer {@link executeMemoryEraseAuthorizedEffect} at trust boundaries — this
 * core remains for internal callers that already hold EraseAuthorized.
 */
export function executeMemoryEraseCoreEffect(
  input: MemoryEraseInput
): Effect.Effect<MemoryEraseResult> {
  return Effect.gen(function* () {
    const vault = getObsidianVaultPath();
    if (!vault) {
      return { ok: false, error: "CLAWQL_OBSIDIAN_VAULT_PATH is not set" };
    }

    const pathExit = yield* Effect.exit(
      Effect.try({
        try: () => normalizeRelPath(input.path),
        catch: (e) => (e instanceof Error ? e : new Error(String(e))),
      })
    );
    if (Exit.isFailure(pathExit)) {
      return { ok: false, error: causeMessage(pathExit.cause) };
    }
    const rel = pathExit.value;

    const state: EraseLockState = {
      vaultErased: false,
      cryptoKeyDestroyed: false,
      pathMapDeleted: false,
      wasEncryptedEnvelope: false,
      gitHistoryHadPlaintext: false,
      memoryDbErased: false,
      pgvectorErased: false,
      ontologyErased: false,
      okfLogRedacted: false,
      indexPageRebuilt: false,
    };

    const lockExit = yield* Effect.exit(
      Effect.tryPromise({
        try: () => withVaultWriteLock(vault, () => eraseUnderVaultLock(vault, rel, state)),
        catch: (e) => (e instanceof Error ? e : new Error(String(e))),
      })
    );
    if (Exit.isFailure(lockExit)) {
      return {
        ok: false,
        pathId: state.pathId,
        contentHash: state.contentHash,
        noteId: state.noteId,
        error: causeMessage(lockExit.cause),
      };
    }

    if (state.contentHash && state.pathId) {
      const denyExit = yield* Effect.exit(
        appendErasureDenyEffect(vault, {
          contentHash: state.contentHash!,
          pathId: state.pathId!,
          noteId: state.noteId,
        })
      );
      if (Exit.isFailure(denyExit)) {
        return {
          ok: false,
          pathId: state.pathId,
          contentHash: state.contentHash,
          noteId: state.noteId,
          error: causeMessage(denyExit.cause),
        };
      }
    }

    // Audit 4.07: tombstone so home-sync pull deletes the note instead of restoring it.
    yield* Effect.exit(
      appendErasureTombstoneEffect(vault, {
        path: rel,
        pathId: state.pathId,
        contentHash: state.contentHash,
      })
    );

    // U3: only claim ciphertext-only history when every git blob was an envelope.
    const gitHistoryRetainsCiphertextOnly =
      state.wasEncryptedEnvelope &&
      state.cryptoKeyDestroyed === true &&
      !state.gitHistoryHadPlaintext;

    const wormExit = yield* Effect.exit(
      emitMemoryWormEventEffect({
        kind: "MEMORY_RETRACTED",
        at: new Date().toISOString(),
        pathId: state.pathId,
        correlationId: input.correlationId,
        wormRef: state.contentHash ? `sha256:${state.contentHash}` : null,
        detail: {
          erasedStores: {
            vault: state.vaultErased,
            memoryDb: state.memoryDbErased,
            pgvector: state.pgvectorErased,
            ontology: state.ontologyErased,
            cryptoKey: state.cryptoKeyDestroyed,
            pathMap: state.pathMapDeleted,
            okfLog: state.okfLogRedacted,
            indexPage: state.indexPageRebuilt,
          },
          incompleteCatalog: Boolean(state.okfLogError || state.indexPageError),
          okfLogError: state.okfLogError ?? null,
          indexPageError: state.indexPageError ?? null,
          contentHash: state.contentHash ?? null,
          noteId: state.noteId ?? null,
          cryptoShred: state.cryptoKeyDestroyed,
          gitHistoryRetainsCiphertextOnly,
          /**
           * DD6: crypto-shred covers note bodies only. Prior git/bucket revisions of
           * `log.md` / `index.md` may still hold plaintext titles until rewritten.
           */
          okfCatalogHistoryMayRetainTitles: true,
          gitBackend: memoryGitBackendEnabled(),
          cryptoShredConfigured: memoryCryptoShredEnabled(),
          teamSyncTombstone: true,
        },
      })
    );
    if (Exit.isFailure(wormExit)) {
      return {
        ok: false,
        pathId: state.pathId,
        contentHash: state.contentHash,
        noteId: state.noteId,
        error: causeMessage(wormExit.cause),
      };
    }

    const incompleteReasons: string[] = [];
    if (state.okfLogError) incompleteReasons.push(`okfLog: ${state.okfLogError}`);
    if (state.indexPageError) incompleteReasons.push(`indexPage: ${state.indexPageError}`);
    else if (!state.indexPageRebuilt) incompleteReasons.push("indexPage: rebuild skipped");

    return {
      ok: true,
      incomplete: incompleteReasons.length > 0 ? true : undefined,
      incompleteReasons: incompleteReasons.length > 0 ? incompleteReasons : undefined,
      pathId: state.pathId,
      contentHash: state.contentHash,
      noteId: state.noteId,
      erased: {
        vault: state.vaultErased,
        memoryDb: state.memoryDbErased,
        pgvector: state.pgvectorErased,
        ontology: state.ontologyErased,
        cryptoKey: state.cryptoKeyDestroyed,
        pathMap: state.pathMapDeleted,
        okfLog: state.okfLogRedacted,
        indexPage: state.indexPageRebuilt,
      },
      denyListUpdated: Boolean(state.contentHash && state.pathId),
      exportNote:
        "Historical training export files on operator disk are out of band; content hash was added to .clawql/erasure-deny.json so new export jobs skip matching hashes. An erasure tombstone was written locally and the next home-sync push publishes it to the shared manifest and deletes the bucket object. Lineage records show which past exports and fine-tuned models included this content — regenerate those if an erasure request requires it. Note: prior git/bucket revisions of log.md and index.md may still hold titles (crypto-shred covers note bodies only).",
    };
  });
}

/**
 * Sensitive: erase / crypto-shred a vault path. Demands EraseAuthorized about
 * the exact named principal + path (gdp-ts). `path.value` must equal `input.path`.
 */
export function executeMemoryEraseAuthorizedEffect<P, V>(
  principal: Named<P, PrincipalId>,
  path: Named<V, VaultPath>,
  _proof: EraseAuthorized<P, V>,
  input: MemoryEraseInput
): Effect.Effect<MemoryEraseResult> {
  return Effect.gen(function* () {
    const rel = input.path.trim().replace(/\\/g, "/").replace(/^\/+/, "");
    if (path.value !== rel) {
      return {
        ok: false,
        error: "Named vault path does not match erase input.path",
      };
    }
    if (!principal.value) {
      return { ok: false, error: "Named principal is required for erase" };
    }
    return yield* executeMemoryEraseCoreEffect({ ...input, path: rel });
  });
}

/** Promise façade for callers that still await erase (unproven — tests / legacy). */
export async function executeMemoryEraseCore(input: MemoryEraseInput): Promise<MemoryEraseResult> {
  return Effect.runPromise(executeMemoryEraseCoreEffect(input));
}

/**
 * Effect entry used by MCP / plugin host boundaries that already minted
 * EraseAuthorized.
 */
export function memoryEraseProgram<P, V>(
  principal: Named<P, PrincipalId>,
  path: Named<V, VaultPath>,
  proof: EraseAuthorized<P, V>,
  input: MemoryEraseInput
): Effect.Effect<MemoryEraseResult, never, never> {
  return executeMemoryEraseAuthorizedEffect(principal, path, proof, input);
}

/** @deprecated Prefer proven {@link memoryEraseProgram} / authorized Effect. */
export async function runMemoryErase(input: MemoryEraseInput): Promise<MemoryEraseResult> {
  return Effect.runPromise(executeMemoryEraseCoreEffect(input));
}

export type MemoryRecoverableProbe = {
  vault: boolean;
  memoryDb: boolean;
  ontology: boolean;
  gitHistory: boolean;
  /** Simulated R2 = object reachable without the note key (ciphertext only). */
  r2Mirror: boolean;
  keyDestroyed: boolean;
};

/** Absolute probe IO for tests (Promise only at this host edge). */
async function memoryContentRecoverableFromStoresImpl(opts: {
  vaultRoot: string;
  path: string;
  needle: string;
}): Promise<MemoryRecoverableProbe> {
  const { createRequire } = await import("node:module");
  const { readFile } = await import("node:fs/promises");
  const { join, dirname } = await import("node:path");
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const execFileAsync = promisify(execFile);
  const { resolveMemoryDatabasePath } = await import("../db/memory-db.js");
  const { resolveOntologyDatabasePath } = await import("../ontology/ontology-db.js");
  const { noteKeyExists, extractNoteIdFromEnvelope, isEncryptedVaultEnvelope } =
    await import("../crypto/shred.js");

  let vaultHit = false;
  let rawOnDisk = "";
  try {
    const body = await readVaultTextFile(opts.vaultRoot, opts.path);
    vaultHit = body.includes(opts.needle);
  } catch {
    /* missing or key destroyed */
  }
  try {
    rawOnDisk = await readFile(resolveVaultPath(opts.vaultRoot, opts.path), "utf8");
    if (rawOnDisk.includes(opts.needle)) vaultHit = true;
  } catch {
    /* deleted from working tree */
  }

  let noteId: string | undefined;
  if (rawOnDisk && isEncryptedVaultEnvelope(rawOnDisk)) {
    noteId = extractNoteIdFromEnvelope(rawOnDisk);
  }
  const mapped = await lookupPathMapByPath(opts.vaultRoot, opts.path);
  noteId = noteId ?? mapped?.noteId;
  const keyDestroyed = noteId ? !(await noteKeyExists(opts.vaultRoot, noteId)) : true;

  let memoryDbHit = false;
  try {
    const initSqlJs = (await import("sql.js")).default;
    const require = createRequire(import.meta.url);
    const sqlEntry = require.resolve("sql.js");
    const wasmPath = join(dirname(sqlEntry), "sql-wasm.wasm");
    const SQL = await initSqlJs({ locateFile: () => wasmPath });
    const absDb = resolveMemoryDatabasePath(opts.vaultRoot);
    const buf = await readFile(absDb);
    const db = new SQL.Database(buf);
    try {
      const rows = db.exec(
        `SELECT text FROM vault_chunk WHERE document_path = '${opts.path.replace(/'/g, "''")}'`
      );
      const texts = (rows[0]?.values ?? []).map((v) => String(v[0] ?? ""));
      memoryDbHit = texts.some((t) => t.includes(opts.needle));
      const docs = db.exec(
        `SELECT path FROM vault_document WHERE path = '${opts.path.replace(/'/g, "''")}'`
      );
      if ((docs[0]?.values?.length ?? 0) > 0 && !memoryDbHit) {
        memoryDbHit = true;
      }
    } finally {
      db.close();
    }
  } catch {
    /* no memory.db */
  }

  let ontologyHit = false;
  try {
    const initSqlJs = (await import("sql.js")).default;
    const require = createRequire(import.meta.url);
    const sqlEntry = require.resolve("sql.js");
    const wasmPath = join(dirname(sqlEntry), "sql-wasm.wasm");
    const SQL = await initSqlJs({ locateFile: () => wasmPath });
    const absOnt = resolveOntologyDatabasePath(opts.vaultRoot);
    const buf = await readFile(absOnt);
    const db = new SQL.Database(buf);
    try {
      for (const table of ["matters", "clients", "attorneys", "documents", "dynamic_records"]) {
        try {
          const rows = db.exec(
            `SELECT COUNT(*) FROM ${table} WHERE vault_note_path = '${opts.path.replace(/'/g, "''")}'`
          );
          const n = Number(rows[0]?.values?.[0]?.[0] ?? 0);
          if (n > 0) ontologyHit = true;
        } catch {
          /* table may not exist */
        }
      }
    } finally {
      db.close();
    }
  } catch {
    /* no ontology.db */
  }

  let gitHistoryHit = false;
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", opts.vaultRoot, "log", "-p", "--all", "-S", opts.needle, "--", opts.path],
      { maxBuffer: 8 * 1024 * 1024 }
    );
    gitHistoryHit = stdout.includes(opts.needle);
  } catch {
    /* not a git vault */
  }

  let r2MirrorHit = false;
  try {
    const { stdout: showOut } = await execFileAsync(
      "git",
      ["-C", opts.vaultRoot, "log", "--all", "--pretty=format:", "--name-only", "--", opts.path],
      { maxBuffer: 4 * 1024 * 1024 }
    );
    if (showOut.trim()) {
      const { stdout: blob } = await execFileAsync(
        "git",
        ["-C", opts.vaultRoot, "log", "-p", "--all", "--", opts.path],
        { maxBuffer: 8 * 1024 * 1024 }
      );
      r2MirrorHit = blob.includes(opts.needle);
    }
  } catch {
    /* not a git vault */
  }

  return {
    vault: vaultHit,
    memoryDb: memoryDbHit,
    ontology: ontologyHit,
    gitHistory: gitHistoryHit,
    r2Mirror: r2MirrorHit,
    keyDestroyed,
  };
}

/** Effect primary for residual-plaintext probes (tests). */
export function memoryContentRecoverableFromStoresEffect(opts: {
  vaultRoot: string;
  path: string;
  needle: string;
}): Effect.Effect<MemoryRecoverableProbe> {
  return Effect.promise(() => memoryContentRecoverableFromStoresImpl(opts));
}

/** Promise façade for test probes. */
export async function memoryContentRecoverableFromStores(opts: {
  vaultRoot: string;
  path: string;
  needle: string;
}): Promise<MemoryRecoverableProbe> {
  return Effect.runPromise(memoryContentRecoverableFromStoresEffect(opts));
}

/**
 * CX6 store-enumeration probe: after erase, the note **title** (and readable
 * path in live catalog stores) must be gone. Tombstones may retain path by
 * design; git/bucket history of log/index is DD6 (not in `liveAny`).
 */
export type MemoryTitleRecoverableProbe = {
  vaultNote: boolean;
  memoryDb: boolean;
  ontology: boolean;
  okfLog: boolean;
  indexPage: boolean;
  pathMap: boolean;
  erasureDenyHasPathOrTitle: boolean;
  tombstoneHasTitle: boolean;
  /** OR of live working-tree / DB / catalog stores (excludes DD6 history). */
  liveAny: boolean;
};

async function memoryTitleRecoverableFromStoresImpl(opts: {
  vaultRoot: string;
  path: string;
  title: string;
}): Promise<MemoryTitleRecoverableProbe> {
  const { createRequire } = await import("node:module");
  const { readFile } = await import("node:fs/promises");
  const { join, dirname } = await import("node:path");
  const { resolveMemoryDatabasePath } = await import("../db/memory-db.js");
  const { resolveOntologyDatabasePath } = await import("../ontology/ontology-db.js");
  const { loadErasureDenyFile, loadErasureTombstonePaths, lookupPathMapByPath } =
    await import("../crypto/shred.js");

  const title = opts.title.trim();
  const pathNeedle = opts.path.trim();
  const containsTitleOrPath = (text: string): boolean =>
    (title.length > 0 && text.includes(title)) ||
    (pathNeedle.length > 0 && text.includes(pathNeedle));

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
  try {
    const initSqlJs = (await import("sql.js")).default;
    const require = createRequire(import.meta.url);
    const sqlEntry = require.resolve("sql.js");
    const wasmPath = join(dirname(sqlEntry), "sql-wasm.wasm");
    const SQL = await initSqlJs({ locateFile: () => wasmPath });
    const absDb = resolveMemoryDatabasePath(opts.vaultRoot);
    const buf = await readFile(absDb);
    const db = new SQL.Database(buf);
    try {
      const esc = opts.path.replace(/'/g, "''");
      const docs = db.exec(
        `SELECT path, COALESCE(title,'') FROM vault_document WHERE path = '${esc}'`
      );
      for (const row of docs[0]?.values ?? []) {
        if (
          containsTitleOrPath(String(row[0] ?? "")) ||
          containsTitleOrPath(String(row[1] ?? ""))
        ) {
          memoryDb = true;
        }
      }
      const chunks = db.exec(`SELECT text FROM vault_chunk WHERE document_path = '${esc}'`);
      for (const row of chunks[0]?.values ?? []) {
        if (containsTitleOrPath(String(row[0] ?? ""))) memoryDb = true;
      }
    } finally {
      db.close();
    }
  } catch {
    /* no memory.db */
  }

  let ontology = false;
  try {
    const initSqlJs = (await import("sql.js")).default;
    const require = createRequire(import.meta.url);
    const sqlEntry = require.resolve("sql.js");
    const wasmPath = join(dirname(sqlEntry), "sql-wasm.wasm");
    const SQL = await initSqlJs({ locateFile: () => wasmPath });
    const absOnt = resolveOntologyDatabasePath(opts.vaultRoot);
    const buf = await readFile(absOnt);
    const db = new SQL.Database(buf);
    try {
      for (const table of ["matters", "clients", "attorneys", "documents", "dynamic_records"]) {
        try {
          const rows = db.exec(
            `SELECT COUNT(*) FROM ${table} WHERE vault_note_path = '${opts.path.replace(/'/g, "''")}'`
          );
          if (Number(rows[0]?.values?.[0]?.[0] ?? 0) > 0) ontology = true;
        } catch {
          /* table may not exist */
        }
      }
    } finally {
      db.close();
    }
  } catch {
    /* no ontology.db */
  }

  let okfLog = false;
  try {
    const log = await readFile(join(opts.vaultRoot, "Memory", "log.md"), "utf8");
    okfLog = containsTitleOrPath(log);
  } catch {
    /* no log */
  }

  let indexPage = false;
  try {
    const index = await readFile(join(opts.vaultRoot, "Memory", "index.md"), "utf8");
    indexPage = containsTitleOrPath(index);
  } catch {
    /* no index */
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
    // Path retention is intentional; title must not appear in the tombstone set serialization.
    const blob = JSON.stringify([...paths]);
    tombstoneHasTitle = title.length > 0 && blob.includes(title);
  } catch {
    /* no tombstones */
  }

  const liveAny =
    vaultNote ||
    memoryDb ||
    ontology ||
    okfLog ||
    indexPage ||
    pathMap ||
    erasureDenyHasPathOrTitle;

  return {
    vaultNote,
    memoryDb,
    ontology,
    okfLog,
    indexPage,
    pathMap,
    erasureDenyHasPathOrTitle,
    tombstoneHasTitle,
    liveAny,
  };
}

export function memoryTitleRecoverableFromStoresEffect(opts: {
  vaultRoot: string;
  path: string;
  title: string;
}): Effect.Effect<MemoryTitleRecoverableProbe> {
  return Effect.promise(() => memoryTitleRecoverableFromStoresImpl(opts));
}

export async function memoryTitleRecoverableFromStores(opts: {
  vaultRoot: string;
  path: string;
  title: string;
}): Promise<MemoryTitleRecoverableProbe> {
  return Effect.runPromise(memoryTitleRecoverableFromStoresEffect(opts));
}
